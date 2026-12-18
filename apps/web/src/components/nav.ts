/** One definition of where people can go, shared by the dock, the command palette and the top bar. */
export interface NavItem {
  to: string;
  label: string;
  icon: string;
  end?: boolean;
  /** Extra words the command palette matches on. */
  keywords?: string;
}

const LIVE: NavItem = { to: '/live', label: 'Live', icon: 'live', keywords: 'cameras wall video' };
const PLAYBACK: NavItem = { to: '/playback', label: 'Playback', icon: 'playback', keywords: 'recordings history timeline' };
const PEOPLE: NavItem = { to: '/workforce', label: 'People', icon: 'workforce', keywords: 'workforce intelligence attendance employees visitors faces' };
const ALERTS: NavItem = { to: '/alerts', label: 'Alerts', icon: 'bell', keywords: 'events incidents' };
const DEVICES: NavItem = { to: '/devices', label: 'Devices', icon: 'devices', keywords: 'nvr dvr recorders cameras edge' };
const OVERVIEW: NavItem = { to: '/', label: 'Overview', icon: 'overview', end: true, keywords: 'home dashboard' };
const DISCOVERY: NavItem = { to: '/discovery', label: 'Discovery', icon: 'discovery', keywords: 'scan find network add' };
const RULES: NavItem = { to: '/rules', label: 'Alert rules', icon: 'rules', keywords: 'analytics' };
const LOGS: NavItem = { to: '/logs', label: 'Edge logs', icon: 'logs', keywords: 'diagnostics' };
const SETTINGS: NavItem = { to: '/settings', label: 'Settings', icon: 'settings', keywords: 'users admin' };
const NOTIFICATIONS: NavItem = { to: '/notifications', label: 'Notifications', icon: 'phone', keywords: 'push phone' };

/** Visibility mirrors the routes in App.tsx: admin-only pages need the admin role; People needs a workforce role. */
export function buildNav({ admin, workforce }: { admin: boolean; workforce: boolean }) {
  const dock: NavItem[] = [LIVE, PLAYBACK, ...(workforce ? [PEOPLE] : []), ALERTS, ...(admin ? [DEVICES] : [])];
  const more: NavItem[] = [OVERVIEW, ...(admin ? [DISCOVERY, RULES, LOGS, SETTINGS] : []), NOTIFICATIONS];
  return { dock, more, all: [...dock, ...more] };
}

/** Title (and optional parent) for the top bar, from the current path. */
export function titleFor(pathname: string): { title: string; parent?: string } {
  const seg = pathname.split('/').filter(Boolean);
  const first = seg[0] ?? '';
  const names: Record<string, string> = {
    '': 'Overview',
    live: 'Live',
    playback: 'Playback',
    alerts: 'Alerts',
    notifications: 'Notifications',
    cameras: 'Camera',
    workforce: 'People',
    devices: 'Devices',
    discovery: 'Discovery',
    rules: 'Alert rules',
    logs: 'Edge logs',
    settings: 'Settings',
  };
  const title = names[first] ?? 'UNOview';
  if (first === 'workforce' && seg[1]) {
    const sub: Record<string, string> = { employees: 'Employees', attendance: 'Attendance', faces: 'Faces', visitors: 'Visitors', occupancy: 'Live occupancy', departments: 'Departments', shifts: 'Shifts', reports: 'Reports', settings: 'Settings', me: 'My attendance' };
    return { title: sub[seg[1]] ?? seg[1], parent: 'People' };
  }
  if (first === 'alerts' && seg[1]) return { title: 'Alert', parent: 'Alerts' };
  if (first === 'devices' && seg[1]) return { title: 'Device', parent: 'Devices' };
  if (first === 'rules' && seg[1]) return { title: 'Rule', parent: 'Alert rules' };
  if (first === 'logs' && seg[1]) return { title: 'Site logs', parent: 'Edge logs' };
  if (first === 'cameras') return { title: 'Camera', parent: 'Live' };
  return { title };
}
