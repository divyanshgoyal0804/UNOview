import { Link } from 'react-router';
import { useAlerts, type Toast } from '../lib/alerts';
import { api } from '../lib/api';
import { Icon } from './icons';
import { formatWhen, SeverityLabel } from './ui';

/** Brand-new alerts, pushed over the live stream. Critical ones stay until dismissed. */
export function Toasts() {
  const { toasts, dismissToast } = useAlerts();
  if (!toasts.length) return null;
  return (
    <div className="pointer-events-none fixed inset-x-3 top-16 z-50 flex flex-col gap-2 sm:inset-x-auto sm:right-4 sm:top-[4.5rem] sm:w-[24rem]" aria-label="New alerts">
      {toasts.map((t) => (
        <ToastCard key={t.id} toast={t} onDismiss={() => dismissToast(t.id)} />
      ))}
    </div>
  );
}

function ToastCard({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const a = toast.alert;
  const critical = a.severity === 'critical';
  return (
    <div
      role={critical ? 'alert' : 'status'}
      className={`sheet-in glass-strong pointer-events-auto flex overflow-hidden rounded-2xl ${critical ? 'shadow-[inset_0_0_0_1px_var(--color-alert),0_0_30px_-8px_var(--color-alert)]' : ''}`}
    >
      <Link to={`/alerts/${a.id}`} onClick={onDismiss} className="flex min-w-0 flex-1 gap-3 p-3 hover:bg-white/[0.05]">
        {a.hasSnapshot ? (
          <img src={api.alertSnapshotUrl(a.id)} alt="" className="size-16 shrink-0 rounded-md bg-black object-cover" />
        ) : (
          <span className="flex size-16 shrink-0 items-center justify-center rounded-md bg-black text-faint">
            <Icon name="image" className="size-6" />
          </span>
        )}
        <span className="min-w-0 flex-1">
          <SeverityLabel severity={a.severity} className="text-xs" />
          <span className="mt-0.5 block truncate font-medium">{a.title}</span>
          <span className="block truncate text-xs text-muted">
            {a.cameraName ?? 'Recorder'} · {formatWhen(a.startedAt)}
          </span>
        </span>
      </Link>
      <button type="button" onClick={onDismiss} aria-label="Dismiss alert" className="flex w-11 shrink-0 items-center justify-center text-muted hover:bg-white/[0.08] hover:text-ink">
        <Icon name="x" className="size-4" />
      </button>
    </div>
  );
}
