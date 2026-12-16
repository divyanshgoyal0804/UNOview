/** Workforce Intelligence shell: organisation and branch pickers, section tabs and notifications. */
import { useState, type FormEvent } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router';
import { Button, CountBadge, Empty, ErrorNote, Field, Input, Loading, PageHeader, toolbarSelectCls, useData, usePoll } from '../../components/ui';
import { Dialog, useAction } from '../../components/wfui';
import { request } from '../../lib/api';
import { tabsFor, WfContext, wfClient, type Structure, type WfMe, type WfNotification, type WfOrg } from '../../lib/wf';
import { AttendancePage } from './Attendance';
import { FacesPage } from './Faces';
import { EmployeeDetailPage, EmployeesPage, MyAttendancePage } from './Employees';
import { OccupancyPage } from './Occupancy';
import { OverviewPage } from './Overview';
import { ReportsPage } from './Reports';
import { WorkforceSettingsPage } from './Settings';
import { DepartmentsPage, ShiftsPage } from './Setup';
import { VisitorsPage } from './Visitors';

const ORG_KEY = 'uv.wf.org';
const ZONE = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function WorkforceLayout() {
  const me = useData(() => request<WfMe>('GET', '/api/wf/me'), []);
  const [orgId, setOrgId] = useState(() => localStorage.getItem(ORG_KEY) ?? '');

  if (me.error) return <div className="p-4 sm:p-6"><ErrorNote error={me.error} /></div>;
  if (!me.data) return <Loading />;
  const org = me.data.orgs.find((o) => o.id === orgId) ?? me.data.orgs[0];
  if (!org) {
    return (
      <div>
        <PageHeader title="Workforce Intelligence" />
        {me.data.platformAdmin ? <CreateOrganisation onCreated={me.reload} /> : <Empty icon="devices" title="No organisation yet">Ask your administrator to add you to an organisation.</Empty>}
      </div>
    );
  }
  const select = (id: string) => {
    localStorage.setItem(ORG_KEY, id);
    setOrgId(id);
  };
  return <OrgView key={org.id} me={me.data} org={org} onSelect={select} onOrgsChanged={me.reload} />;
}

function CreateOrganisation({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState('');
  const action = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      await request('POST', '/api/wf/orgs', { name, timezone: ZONE() });
      onCreated();
    });
  };
  return (
    <form onSubmit={submit} className="mx-auto max-w-md space-y-4 p-4 sm:p-6">
      <p className="text-muted">Create the first organisation, then add branches, assign sites to them and set up attendance cameras under Settings.</p>
      <Field label="Organisation name">
        <Input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
      </Field>
      <ErrorNote error={action.error} />
      <Button type="submit" variant="primary" busy={action.busy}>Create organisation</Button>
    </form>
  );
}

function OrgView({ me, org, onSelect, onOrgsChanged }: { me: WfMe; org: WfOrg; onSelect: (id: string) => void; onOrgsChanged: () => void }) {
  const api = wfClient(org.id);
  const structure = useData(() => api.get<Structure>('/structure'), [org.id]);
  const notifications = useData(() => api.get<{ notifications: WfNotification[] }>('/notifications'), [org.id]);
  usePoll(() => notifications.refresh(), 60_000);
  const [branchId, setBranchId] = useState('');
  const [showNotifications, setShowNotifications] = useState(false);
  const [adding, setAdding] = useState(false);

  if (structure.error) return <div className="p-4 sm:p-6"><ErrorNote error={structure.error} /></div>;
  if (!structure.data) return <Loading />;
  const tabs = tabsFor(org);
  const unread = notifications.data?.notifications.filter((n) => !n.read).length ?? 0;
  const state = {
    me,
    org,
    api,
    branchId,
    structure: structure.data,
    reloadStructure: structure.refresh,
    can: (p: WfOrg['permissions'][number]) => org.permissions.includes(p),
  };

  return (
    <WfContext.Provider value={state}>
      <PageHeader
        title="Workforce Intelligence"
        description={org.name}
        actions={
          <>
            {me.orgs.length > 1 && (
              <select aria-label="Organisation" className={toolbarSelectCls} value={org.id} onChange={(e) => onSelect(e.target.value)}>
                {me.orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
            )}
            {structure.data.branches.length > 1 && (
              <select aria-label="Branch" className={toolbarSelectCls} value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                <option value="">All branches</option>
                {structure.data.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            )}
            {me.platformAdmin && <Button variant="ghost" onClick={() => setAdding(true)}>New organisation</Button>}
            <Button onClick={() => setShowNotifications(true)}>
              Notifications
              <CountBadge count={unread} />
            </Button>
          </>
        }
      />
      <nav aria-label="Workforce sections" className="overflow-x-auto border-b border-line px-4 sm:px-6">
        <ul className="flex gap-1">
          {tabs.map((t) => (
            <li key={t.path}>
              <NavLink
                to={t.path ? `/workforce/${t.path}` : '/workforce'}
                end={!t.path}
                className={({ isActive }) => `flex h-11 items-center whitespace-nowrap border-b-2 px-3 text-sm font-medium ${isActive ? 'border-accent text-ink' : 'border-transparent text-muted hover:text-ink'}`}
              >
                {t.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <div className="space-y-5 p-4 sm:p-6" key={branchId}>
        {!tabs.length ? (
          <Empty icon="settings" title="Nothing to show">Your account has no workforce access and no employee record yet.</Empty>
        ) : (
          <Routes>
            <Route index element={org.permissions.includes('reports.read') ? <OverviewPage /> : <Navigate to={`/workforce/${tabs[0]!.path}`} replace />} />
            <Route path="employees" element={<EmployeesPage />} />
            <Route path="employees/:id" element={<EmployeeDetailPage />} />
            <Route path="attendance" element={<AttendancePage />} />
            <Route path="faces" element={<FacesPage />} />
            <Route path="visitors" element={<VisitorsPage />} />
            <Route path="occupancy" element={<OccupancyPage />} />
            <Route path="departments" element={<DepartmentsPage />} />
            <Route path="shifts" element={<ShiftsPage />} />
            <Route path="reports" element={<ReportsPage />} />
            <Route path="settings" element={<WorkforceSettingsPage />} />
            <Route path="me" element={<MyAttendancePage />} />
            <Route path="*" element={<Navigate to="/workforce" replace />} />
          </Routes>
        )}
      </div>

      {showNotifications && (
        <Dialog
          title="Workforce notifications"
          onClose={() => {
            setShowNotifications(false);
            if (unread) void api.post('/notifications/read').then(notifications.refresh).catch(() => undefined);
          }}
        >
          {!notifications.data?.notifications.length ? (
            <p className="text-muted">Nothing has needed your attention.</p>
          ) : (
            <ul className="divide-y divide-line">
              {notifications.data.notifications.map((n) => (
                <li key={n.id} className="py-3">
                  <div className="flex justify-between gap-3">
                    <span className={n.read ? 'font-medium' : 'font-semibold text-accent'}>{n.title}</span>
                    <span className="shrink-0 text-xs text-faint tabular">{new Date(n.createdAt).toLocaleString()}</span>
                  </div>
                  <p className="mt-1 whitespace-pre-line text-sm text-muted">{n.body}</p>
                </li>
              ))}
            </ul>
          )}
        </Dialog>
      )}
      {adding && (
        <Dialog title="New organisation" onClose={() => setAdding(false)}>
          <CreateOrganisation
            onCreated={() => {
              setAdding(false);
              onOrgsChanged();
            }}
          />
        </Dialog>
      )}
    </WfContext.Provider>
  );
}
