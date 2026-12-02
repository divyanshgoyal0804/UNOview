import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { api, type Alert, type AlertSummary } from './api';
import { registerServiceWorker } from './push';

export interface StreamEvent {
  type: 'created' | 'updated';
  reason: 'new' | 'repeat' | 'ack' | 'resolve';
  alert: Alert;
}

export interface Toast {
  id: string;
  alert: Alert;
}

interface AlertsState {
  summary: AlertSummary | null;
  /** Alerts nobody has acknowledged yet (last 24 h). */
  unread: number;
  /** SSE connection state, for tests and diagnostics. */
  connected: boolean;
  toasts: Toast[];
  dismissToast: (id: string) => void;
  refreshSummary: () => void;
  /** Listen to the live alert stream (list and detail pages keep themselves current with it). */
  subscribe: (fn: (e: StreamEvent) => void) => () => void;
}

const Ctx = createContext<AlertsState | null>(null);
const MAX_TOASTS = 4;
const TOAST_MS = 9000;

/**
 * Lives for the whole signed-in session: one EventSource to /api/alerts/stream (reconnects on its own and after
 * the browser gives up), the unread count, toasts for brand-new alerts, and the service worker registration.
 */
export function AlertsProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [summary, setSummary] = useState<AlertSummary | null>(null);
  const [connected, setConnected] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const listeners = useRef(new Set<(e: StreamEvent) => void>());
  const timers = useRef(new Map<string, number>());
  const summaryTimer = useRef<number | undefined>(undefined);

  const refreshSummary = useCallback(() => {
    window.clearTimeout(summaryTimer.current);
    summaryTimer.current = window.setTimeout(() => {
      api
        .alertSummary()
        .then(setSummary)
        .catch(() => undefined);
    }, 250);
  }, []);

  const dismissToast = useCallback((id: string) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const subscribe = useCallback((fn: (e: StreamEvent) => void) => {
    listeners.current.add(fn);
    return () => void listeners.current.delete(fn);
  }, []);

  useEffect(() => {
    let es: EventSource | null = null;
    let retry: number | undefined;
    let stopped = false;

    const onEvent = (type: StreamEvent['type']) => (m: MessageEvent<string>) => {
      let data: { reason: StreamEvent['reason']; alert: Alert };
      try {
        data = JSON.parse(m.data);
      } catch {
        return;
      }
      const event: StreamEvent = { type, reason: data.reason, alert: data.alert };
      listeners.current.forEach((fn) => fn(event));
      refreshSummary();
      if (type === 'created' && data.reason === 'new') {
        const toast: Toast = { id: data.alert.id, alert: data.alert };
        setToasts((t) => [toast, ...t.filter((x) => x.id !== toast.id)].slice(0, MAX_TOASTS));
        window.clearTimeout(timers.current.get(toast.id));
        // Critical alerts stay until someone looks at them.
        if (data.alert.severity !== 'critical') timers.current.set(toast.id, window.setTimeout(() => dismissToast(toast.id), TOAST_MS));
      }
    };

    const open = () => {
      if (stopped) return;
      es = new EventSource('/api/alerts/stream');
      es.onopen = () => {
        setConnected(true);
        refreshSummary(); // anything that happened while we were disconnected
      };
      es.addEventListener('alert.created', onEvent('created') as EventListener);
      es.addEventListener('alert.updated', onEvent('updated') as EventListener);
      es.onerror = () => {
        setConnected(false);
        // EventSource retries by itself unless the server answered with an error status; then it is CLOSED and we start over.
        if (es && es.readyState === EventSource.CLOSED) {
          es.close();
          retry = window.setTimeout(open, 5000);
        }
      };
    };
    open();
    refreshSummary();
    const onVisible = () => document.visibilityState === 'visible' && refreshSummary();
    document.addEventListener('visibilitychange', onVisible);
    const timerMap = timers.current;
    return () => {
      stopped = true;
      es?.close();
      window.clearTimeout(retry);
      window.clearTimeout(summaryTimer.current);
      document.removeEventListener('visibilitychange', onVisible);
      timerMap.forEach((t) => window.clearTimeout(t));
      timerMap.clear();
    };
  }, [refreshSummary, dismissToast]);

  // Service worker: register after sign-in, and follow notification clicks while the app is open.
  useEffect(() => {
    void registerServiceWorker();
    if (!('serviceWorker' in navigator)) return;
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; path?: string } | null;
      if (d?.type === 'navigate' && typeof d.path === 'string' && d.path.startsWith('/')) navigate(d.path);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [navigate]);

  const value = useMemo<AlertsState>(
    () => ({
      summary,
      unread: summary?.byStatus.new ?? 0,
      connected,
      toasts,
      dismissToast,
      refreshSummary,
      subscribe,
    }),
    [summary, connected, toasts, dismissToast, refreshSummary, subscribe],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAlerts(): AlertsState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAlerts outside AlertsProvider');
  return v;
}
