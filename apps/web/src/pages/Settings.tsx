import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, type Role } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Avatar, Button, Dot, ErrorNote, Field, formatTime, Input, linkCls, Notice, PageHeader, Panel, Section, Select, Skeleton, Tag, toolbarSelectCls, useData } from '../components/ui';

const ROLE_HELP: Record<Role, string> = {
  admin: 'Everything, including devices, users and settings',
  operator: 'Live and playback for all cameras',
  viewer: 'Only cameras granted below',
};

export function SettingsPage() {
  return (
    <div>
      <PageHeader title="Settings" description="Users, sites and system status." />
      <div className="space-y-10 px-4 pb-8 sm:px-8">
        <SystemPanel />
        <UsersPanel />
        <SitesPanel />
      </div>
    </div>
  );
}

function SystemPanel() {
  const { data, error } = useData(() => api.systemInfo(), []);
  return (
    <Section layout="split" title="System" description="Health of the media gateway and the networks this server may reach.">
    <Panel>
      <ErrorNote error={error} />
      {!data && !error && (
        <div className="space-y-3" aria-hidden>
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      )}
      {data && (
        <dl className="grid grid-cols-[9rem_1fr] gap-x-6 gap-y-3 text-sm xl:grid-cols-[10rem_1fr_10rem_1fr]">
          <dt className="text-muted">Media gateway</dt>
          <dd className="flex items-center gap-2">
            <Dot tone={data.mediaGateway?.ok ? 'live' : 'off'} />
            {data.mediaGateway?.ok ? 'Connected' : `Unreachable: ${data.mediaGateway?.error ?? ''}`}
          </dd>
          <dt className="text-muted">Active live paths</dt>
          <dd className="tabular">{data.livePaths}</dd>
          <dt className="text-muted">RTSP proxy</dt>
          <dd className="tabular">port {data.rtspProxy?.port}, {data.rtspProxy?.sessions} sessions</dd>
          <dt className="text-muted">Playback sessions</dt>
          <dd className="tabular">{data.playbackSessions}</dd>
          <dt className="text-muted">Devices online</dt>
          <dd className="tabular">{data.counts?.online} of {data.counts?.devices}</dd>
          <dt className="text-muted">Uptime</dt>
          <dd className="tabular">{Math.round((data.uptimeSec ?? 0) / 60)} min</dd>
          <dt className="text-muted">Allowed device networks</dt>
          <dd className="tabular xl:col-span-3">{(data.networkPolicy?.allowedCidrs ?? []).join(', ')}</dd>
          {data.discoveryUnauthenticated && (
            <dd className="col-span-2 xl:col-span-4"><Notice>Discovery is open without sign-in (development setting).</Notice></dd>
          )}
        </dl>
      )}
    </Panel>
    </Section>
  );
}

function UsersPanel() {
  const { user: me } = useAuth();
  const users = useData(() => api.users(), []);
  const cams = useData(() => api.cameras(), []);
  const [form, setForm] = useState({ username: '', password: '', role: 'viewer' as Role });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.createUser(form);
      setForm({ username: '', password: '', role: 'viewer' });
      users.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const update = async (id: string, patch: { role?: Role; disabled?: boolean }) => {
    setError(null);
    try {
      await api.updateUser(id, patch);
      users.reload();
    } catch (err) {
      setError(err);
    }
  };

  return (
    <Section layout="split" title="Users" description="Who can sign in, and what each role can see. Viewers only see cameras you grant them.">
    <Panel flush>
      <ErrorNote error={error ?? users.error} className="m-4" />
      <div className="scroll-thin overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-muted">
            <tr className="border-b border-line">
              <th className="px-4 py-2.5 font-medium">User</th>
              <th className="px-4 py-2.5 font-medium">Role</th>
              <th className="whitespace-nowrap px-4 py-2.5 font-medium">Last sign-in</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {users.data?.users.map((u) => (
              <tr key={u.id} className={u.disabled ? 'text-faint' : ''}>
                <td className="whitespace-nowrap px-4 py-2">
                  <span className="flex items-center gap-2.5">
                    <Avatar name={u.username} size="sm" />
                    {u.username}
                    {u.id === me?.id && <Tag tone="accent">You</Tag>}
                    {u.disabled && <Tag>Disabled</Tag>}
                  </span>
                </td>
                <td className="px-4 py-2">
                  <select
                    value={u.role}
                    disabled={u.id === me?.id}
                    onChange={(e) => void update(u.id, { role: e.target.value as Role })}
                    className={toolbarSelectCls}
                    title={ROLE_HELP[u.role]}
                  >
                    <option value="admin">Administrator</option>
                    <option value="operator">Operator</option>
                    <option value="viewer">Viewer</option>
                  </select>
                </td>
                <td className="whitespace-nowrap px-4 py-2 text-muted">{formatTime(u.lastLoginAt)}</td>
                <td className="space-x-1 whitespace-nowrap px-4 py-2 text-right">
                  {u.role !== 'admin' && (
                    <Button variant="ghost" onClick={() => setEditing(editing === u.id ? null : u.id)}>
                      Camera access
                    </Button>
                  )}
                  {u.id !== me?.id && (
                    <Button variant="ghost" onClick={() => void update(u.id, { disabled: !u.disabled })}>
                      {u.disabled ? 'Enable' : 'Disable'}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && <div className="px-4 pb-4"><PermissionsEditor userId={editing} cameras={cams.data?.cameras ?? []} onDone={() => setEditing(null)} /></div>}

      <form onSubmit={create} className="grid items-start gap-3 border-t border-line p-4 sm:grid-cols-[1fr_1fr_12rem_auto]">
        <Field label="New username"><Input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} required /></Field>
        <Field label="Password" hint="At least 10 characters"><Input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" required /></Field>
        <Field label="Role" hint={ROLE_HELP[form.role]}>
          <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
            <option value="viewer">Viewer</option>
            <option value="operator">Operator</option>
            <option value="admin">Administrator</option>
          </Select>
        </Field>
        <Button type="submit" variant="primary" busy={busy} className="sm:mt-[1.625rem]">Create user</Button>
      </form>
    </Panel>
    </Section>
  );
}

function PermissionsEditor({ userId, cameras, onDone }: { userId: string; cameras: { id: string; name: string }[]; onDone: () => void }) {
  const perms = useData(() => api.permissions(userId), [userId]);
  const [draft, setDraft] = useState<Record<string, { canLive: boolean; canPlayback: boolean; canPtz: boolean }> | null>(null);
  const [error, setError] = useState<unknown>(null);
  const current = draft ?? Object.fromEntries((perms.data?.permissions ?? []).map((p) => [p.cameraId, { canLive: p.canLive, canPlayback: p.canPlayback, canPtz: p.canPtz }]));
  const toggle = (id: string, key: 'canLive' | 'canPlayback' | 'canPtz') => {
    const cur = current[id] ?? { canLive: false, canPlayback: false, canPtz: false };
    setDraft({ ...current, [id]: { ...cur, [key]: !cur[key] } });
  };
  const save = async () => {
    try {
      await api.setPermissions(
        userId,
        Object.entries(current)
          .filter(([, v]) => v.canLive || v.canPlayback || v.canPtz)
          .map(([cameraId, v]) => ({ cameraId, ...v })),
      );
      onDone();
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="mt-4 rounded-lg border border-line bg-black/25 p-4">
      <h3 className="mb-3 text-sm font-semibold">Camera access</h3>
      <ul className="scroll-thin max-h-80 divide-y divide-line overflow-auto text-sm">
        {cameras.map((c) => (
          <li key={c.id} className="grid min-h-11 grid-cols-[1fr_auto_auto_auto] items-center gap-x-4 py-1">
            <span className="truncate">{c.name}</span>
            <label className="flex min-h-11 items-center gap-2 sm:min-h-0"><input type="checkbox" checked={current[c.id]?.canLive ?? false} onChange={() => toggle(c.id, 'canLive')} className="size-4" /> Live</label>
            <label className="flex min-h-11 items-center gap-2 sm:min-h-0"><input type="checkbox" checked={current[c.id]?.canPlayback ?? false} onChange={() => toggle(c.id, 'canPlayback')} className="size-4" /> Playback</label>
            <label className="flex min-h-11 items-center gap-2 sm:min-h-0"><input type="checkbox" checked={current[c.id]?.canPtz ?? false} onChange={() => toggle(c.id, 'canPtz')} className="size-4" /> PTZ</label>
          </li>
        ))}
      </ul>
      <ErrorNote error={error} className="mt-2" />
      <div className="mt-3 flex gap-2">
        <Button variant="primary" onClick={() => void save()}>Save access</Button>
        <Button variant="ghost" onClick={onDone}>Cancel</Button>
      </div>
    </div>
  );
}

function SitesPanel() {
  const sites = useData(() => api.sites(), []);
  const [name, setName] = useState('');
  const [token, setToken] = useState<{ site: string; token: string } | null>(null);
  const [error, setError] = useState<unknown>(null);

  const createEdgeSite = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const { site } = await api.createSite(name, 'edge');
      const cred = await api.provisionAgent(site.id);
      setToken({ site: name, token: cred.token });
      setName('');
      sites.reload();
    } catch (err) {
      setError(err);
    }
  };

  const rotate = async (id: string, siteName: string) => {
    if (!window.confirm(`Issue a new agent token for ${siteName}? The current agent disconnects until it is updated.`)) return;
    const cred = await api.provisionAgent(id);
    setToken({ site: siteName, token: cred.token });
    sites.reload();
  };

  return (
    <Section layout="split" title="Sites and edge agents" description="A remote site runs the UNOview edge agent inside its own network. The agent talks to cameras locally and connects out to this server, so no camera ports are opened to the internet.">
    <Panel>
      <ErrorNote error={error ?? sites.error} className="mb-4" />
      <ul className="divide-y divide-line rounded-lg border border-line bg-black/20">
        {sites.data?.sites.map((s) => (
          <li key={s.id} className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
            <span className="min-w-40 flex-1">{s.name}</span>
            <span className="text-muted">{s.mode === 'local' ? 'This server’s network' : 'Edge agent'}</span>
            {s.mode === 'edge' && (
              <span className="inline-flex items-center gap-2">
                <Dot tone={s.agent?.online ? 'live' : s.agent?.revoked ? 'idle' : 'off'} />
                {s.agent?.online ? `Online${s.agent.hostname ? ` (${s.agent.hostname})` : ''}` : s.agent?.revoked ? 'Revoked' : `Offline, last seen ${formatTime(s.agent?.lastSeenAt)}`}
              </span>
            )}
            <span className="w-20 text-right text-muted tabular">{s.deviceCount} devices</span>
            {s.mode === 'edge' && <Link to={`/logs/${s.id}`} className={linkCls}>Logs</Link>}
            {s.mode === 'edge' && <Button variant="ghost" onClick={() => void rotate(s.id, s.name)}>New token</Button>}
          </li>
        ))}
      </ul>
      {token && (
        <div className="mt-4 rounded-lg border border-accent/40 bg-accent/10 p-3.5 text-sm">
          <p>Agent token for {token.site}. Copy it into the agent’s EDGE_TOKEN setting now; it is not shown again.</p>
          <code className="mt-2 block select-all break-all rounded-sm bg-black/40 px-2.5 py-2 font-mono text-xs">{token.token}</code>
        </div>
      )}
      <form onSubmit={createEdgeSite} className="mt-5 flex flex-wrap items-end gap-3 border-t border-line pt-5">
        <div className="min-w-64">
          <Field label="New remote site"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Warehouse, Gurugram" required /></Field>
        </div>
        <Button type="submit" variant="primary">Create site and token</Button>
      </form>
    </Panel>
    </Section>
  );
}
