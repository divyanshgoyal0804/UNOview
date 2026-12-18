import { useEffect, useState } from 'react';
import { request } from './api';
import { useAuth } from './auth';
import type { WfMe, WfOrg, WfPermission } from './wf';

/** Same key the workforce layout uses to remember the chosen organisation. */
const ORG_KEY = 'uv.wf.org';

let cache: { uid: string; promise: Promise<WfMe> } | null = null;

function loadMe(uid: string): Promise<WfMe> {
  if (!cache || cache.uid !== uid) {
    const promise = request<WfMe>('GET', '/api/wf/me');
    cache = { uid, promise };
    // A failed request must not stick: the next caller retries.
    promise.catch(() => {
      if (cache?.promise === promise) cache = null;
    });
  }
  return cache.promise;
}

export interface WfAccess {
  /** Null until /api/wf/me answered (or when it failed). */
  me: WfMe | null;
  /** The organisation the person is working in (remembered choice, else the first). */
  org: WfOrg | null;
  /** True when the Workforce section should be shown. */
  workforce: boolean;
  can: (p: WfPermission) => boolean;
}

/** One shared /api/wf/me lookup for the shell, the command palette and the activity rail. */
export function useWfAccess(): WfAccess {
  const { user } = useAuth();
  const uid = user?.id ?? '';
  const [me, setMe] = useState<WfMe | null>(null);
  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    loadMe(uid)
      .then((m) => !cancelled && setMe(m))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [uid]);
  const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(ORG_KEY) : null;
  const org = me ? (me.orgs.find((o) => o.id === stored) ?? me.orgs[0] ?? null) : null;
  return {
    me,
    org,
    workforce: me ? me.platformAdmin || me.orgs.length > 0 : user?.role === 'admin',
    can: (p) => Boolean(org?.permissions.includes(p)),
  };
}
