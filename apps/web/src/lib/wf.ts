/** Typed client and formatting helpers for Workforce Intelligence. */
import { createContext, useContext } from 'react';
import { request } from './api';

export type WfPermission =
  | 'config.manage' | 'employees.read' | 'employees.manage' | 'biometrics.manage' | 'attendance.read' | 'attendance.correct'
  | 'shifts.manage' | 'attendance.record' | 'visitors.read' | 'visitors.manage' | 'visitors.approve' | 'occupancy.read'
  | 'occupancy.people' | 'occupancy.correct' | 'events.review' | 'reports.read' | 'health.read';

export interface WfOrg {
  id: string;
  name: string;
  timezone: string;
  role: string;
  branchIds: string[] | null;
  employeeId: string | null;
  permissions: WfPermission[];
}
export interface WfMe {
  platformAdmin: boolean;
  faceRecognitionAvailable: boolean;
  emailEnabled: boolean;
  orgs: WfOrg[];
}

export type FaceModel = 'sface-2021dec' | 'auraface-v1';

/** Progress of recomputing stored camera fingerprints after the organisation switched face model. */
export interface FaceModelStatus {
  model: FaceModel;
  edges: { name: string; online: boolean; loadedModel: string | null; reason: string | null }[];
  reembed: { skipped: number; status: 'pending' | 'running' | 'waiting' | 'done'; done: number; total: number; error: string | null } | null;
}

export interface WfSettings {
  faceRecognition: boolean;
  faceModel: FaceModel;
  auraReviewThreshold: number;
  auraMargin: number;
  auraMinVotes: number;
  captureUnknownFaces: boolean;
  unknownFaceShots: number;
  appearanceLinking: boolean;
  appearanceThreshold: number;
  consentVersion: string;
  consentText: string;
  acceptThreshold: number;
  reviewThreshold: number;
  matchMargin: number;
  minVotes: number;
  minFacePx: number;
  minSharpness: number;
  duplicateWindowSec: number;
  maxPresenceHours: number;
  requireCleanEvidence: boolean;
  occupancyResetTime: string;
  occupancyLimit: number | null;
  businessHours: { start: string; end: string };
  visitorApprovalRequired: boolean;
  summaryTime: string | null;
  summaryEmails: string[];
  alerts: Record<string, boolean>;
  retention: { eventsDays: number; unidentifiedDays: number; facesDays: number; visitorDays: number; reportsDays: number; notificationsDays: number };
}

export interface Shift {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  graceInMin: number;
  graceOutMin: number;
  breakMin: number;
  expectedMin: number;
  halfDayMin: number;
  workingDays: number[];
  archived: boolean;
}
export interface CameraConfig {
  enabled: boolean;
  mode: 'entry' | 'exit' | 'bidirectional' | 'monitoring' | 'inner';
  line: { a: [number, number]; b: [number, number]; inDirection: 'a_to_b' | 'b_to_a' } | null;
  boundary: 'premises' | 'internal';
  locationId: string | null;
  fromLocationId: string | null;
  fps: number;
  frameWidth: number;
  cooldownSec: number;
  minPersonScore: number;
}
export interface Location {
  id: string;
  siteId: string;
  parentId: string | null;
  kind: 'building' | 'floor' | 'zone';
  name: string;
  capacity: number | null;
  restricted: boolean;
}
export interface Structure {
  organisation: { id: string; name: string; timezone: string; settings?: WfSettings };
  branches: { id: string; name: string; timezone: string; overrides?: Partial<WfSettings> }[];
  sites: { id: string; name: string; mode: 'local' | 'edge'; branchId: string }[];
  unassignedSites: { id: string; name: string; mode: string }[];
  locations: Location[];
  departments: { id: string; name: string }[];
  shifts: Shift[];
  holidays: { id: string; branchId: string | null; date: string; name: string }[];
  cameras: { id: string; name: string; channel: number; enabled: boolean; siteId: string; deviceName: string; config: CameraConfig | null }[];
}

export interface Employee {
  id: string;
  employeeCode: string;
  fullName: string;
  branchId: string;
  branchName: string;
  siteId: string | null;
  locationId: string | null;
  departmentId: string | null;
  departmentName: string | null;
  designation: string | null;
  email: string | null;
  phone: string | null;
  managerId: string | null;
  managerName: string | null;
  username: string | null;
  status: 'active' | 'inactive' | 'archived';
  attendanceMethod: 'face' | 'manual';
  workingDays: number[] | null;
  expectedMin: number | null;
  graceInMin: number | null;
  joinedOn: string | null;
  hasPhoto: boolean;
  enrolled: boolean;
  consent: 'none' | 'granted' | 'withdrawn';
  shiftId: string | null;
  shiftName: string | null;
}
export interface Biometric {
  consent: 'none' | 'granted' | 'withdrawn';
  consentVersion: string | null;
  currentVersion: string;
  consentText: string;
  history: { version: string; method: string; reference: string | null; grantedAt: string; withdrawnAt: string | null }[];
  enrolled: boolean;
  enrolledAt: string | null;
  samples: number;
  cameraSamples: number;
  /** Model of the photo template, and the organisation's current one: a template of another model is not used. */
  templateModel: FaceModel | null;
  currentModel: FaceModel;
  needsReenrolment: boolean;
}

export interface AttendanceRow {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  date: string;
  branchName: string;
  departmentName: string | null;
  shiftName: string | null;
  method: string;
  status: string;
  late: boolean;
  early: boolean;
  inside: boolean;
  firstIn: string | null;
  lastOut: string | null;
  premisesSec: number;
  outsideSec: number | null;
  workSec: number;
  lateSec: number;
  earlySec: number;
  overtimeSec: number;
  flags: string[];
  verification: string;
}
export interface AttendanceHistory {
  employee: { id: string; fullName: string; employeeCode: string };
  from: string;
  to: string;
  days: AttendanceRow[];
  events: { id: string; at: string; direction: string; source: string; identity: string; score: number | null; review: string; cameraName: string | null }[];
  adjustments: { id: string; date: string; firstIn: string | null; lastOut: string | null; status: string | null; reason: string; state: string; requestedAt: string; decidedBy: string | null }[];
}
export interface EntryEvent {
  id: string;
  at: string;
  direction: 'in' | 'out' | 'seen';
  boundary: string;
  source: string;
  personType: string;
  identity: string;
  score: number | null;
  review: string;
  suppressed: boolean;
  cameraName: string | null;
  siteName: string;
  /** Stored face crops of this unidentified person (opt-in capture). */
  faces: number;
  employeeId: string | null;
  employeeName: string | null;
  visitId: string | null;
  visitorName: string | null;
}
export interface Correction {
  id: string;
  employeeId: string;
  fullName: string;
  employeeCode: string;
  date: string;
  firstIn: string | null;
  lastOut: string | null;
  status: string | null;
  reason: string;
}

export interface Visit {
  id: string;
  branchName: string;
  siteId: string | null;
  siteName: string | null;
  locationName: string | null;
  fullName: string;
  phone: string | null;
  company: string | null;
  purpose: string | null;
  category: string;
  hostName: string | null;
  status: string;
  passCode: string;
  expectedAt: string | null;
  expectedMin: number;
  checkedInAt: string | null;
  checkedOutAt: string | null;
  createdAt: string;
  overdue: boolean;
}

export type Freshness = 'live' | 'degraded' | 'stale' | 'manual';
export interface OccupancyTotals {
  total: number;
  employees: number;
  visitors: number;
  contractors: number;
  unknown: number;
  unattributedExits: number;
  entries: number;
  exits: number;
  peak: number;
  freshness: Freshness;
  lastUpdated: string | null;
  /** People in view of inside cameras. An estimate: two cameras can see the same person. */
  inView?: { people: number; cameras?: number; estimate: true } | null;
}
export interface SiteOccupancy extends OccupancyTotals {
  siteId: string;
  siteName: string;
  branchId: string;
  byLocation: Record<string, number>;
  people: { key: string; type: string; name: string; locationId: string | null; since: string }[];
  series: { at: string; total: number }[];
}
export interface CameraHealth {
  cameraId: string;
  name: string;
  siteId: string;
  mode: string;
  online: boolean;
  lastFrameAt: string | null;
  avgInferenceMs: number | null;
  errors: number;
  lastError: string | null;
  peopleInView?: number | null;
}
export interface Occupancy {
  asOf: string;
  totals: OccupancyTotals;
  sites: SiteOccupancy[];
  cameras: CameraHealth[];
}

export interface Overview {
  date: string;
  totalEmployees: number;
  attendance: { scheduled: number; present: number; absent: number; late: number; early: number; expected: number; on_leave: number; pending: number; inside: number; departed: number; incomplete: number };
  visitors: { registered: number; arrived: number; inside: number; pending_approval: number; overdue: number };
  pendingReviews: number;
  occupancy: OccupancyTotals;
}
export interface GroupRow {
  name: string;
  scheduled: number;
  present: number;
  absent: number;
  late: number;
  pending: number;
  percentage: number | null;
}
export interface Analytics {
  from: string;
  to: string;
  daily: (Omit<GroupRow, 'name'> & { date: string })[];
  departments: GroupRow[];
  branches: GroupRow[];
  arrivalsByHour: { hour: number; count: number }[];
  exitsByHour: { hour: number; count: number }[];
  visitorsByDay: { date: string; count: number }[];
  occupancy: { at: string; total: number }[];
}
export interface Report {
  id: string;
  branchName: string | null;
  date: string;
  summary: string;
  generatedAt: string;
}
export interface Health {
  edges: { siteId: string; siteName: string; mode: string; online: boolean; reportedAt: string | null; models: Record<string, string> | null; queued: number; dropped: number; status: { enabled?: boolean; reason?: string; faceReason?: string | null; templates?: number; cameras?: number } | null }[];
  cameras: CameraHealth[];
}
export interface WfNotification {
  id: string;
  type: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  body: string;
  createdAt: string;
  read: boolean;
}

export interface WfFaceSuggestion {
  employeeId: string;
  name: string;
  score: number | null;
}
export interface WfFaceGroup {
  id: string;
  size: number;
  coverSampleId: string | null;
  cameras: string[];
  label: string | null;
  labelKind: WfFaceLabelKind | null;
  firstSeen: string;
  lastSeen: string;
  suggestion: WfFaceSuggestion | null;
}
export type WfFaceLabelKind = 'visitor' | 'contractor' | 'other';
export interface WfFaceGroupDetail {
  id: string;
  size: number;
  label: string | null;
  labelKind: WfFaceLabelKind | null;
  suggestion: WfFaceSuggestion | null;
  samples: { id: string; capturedAt: string; cameraName: string | null; quality: number }[];
}
export interface WfFaceSample {
  id: string;
  capturedAt: string;
  cameraName: string | null;
  status: 'pending' | 'confirmed' | 'rejected';
  matchScore: number | null;
}

export type Query = Record<string, string | number | boolean | null | undefined>;
export function qs(query: Query = {}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export function wfClient(orgId: string) {
  const base = `/api/wf/orgs/${orgId}`;
  const get = <T,>(path: string, query?: Query) => request<T>('GET', `${base}${path}${qs(query)}`);
  const post = <T = { ok: true },>(path: string, body: unknown = {}) => request<T>('POST', `${base}${path}`, body);
  const put = <T = { ok: true },>(path: string, body: unknown) => request<T>('PUT', `${base}${path}`, body);
  const patch = <T = { ok: true },>(path: string, body: unknown) => request<T>('PATCH', `${base}${path}`, body);
  const del = (path: string) => request<{ ok: true }>('DELETE', `${base}${path}`);
  return { base, get, post, put, patch, del, url: (path: string, query?: Query) => `${base}${path}${qs(query)}` };
}
export type WfClient = ReturnType<typeof wfClient>;

export interface WfState {
  me: WfMe;
  org: WfOrg;
  api: WfClient;
  /** '' = every branch the member may see. */
  branchId: string;
  structure: Structure;
  reloadStructure: () => void;
  can: (p: WfPermission) => boolean;
}
export const WfContext = createContext<WfState | null>(null);
export function useWf(): WfState {
  const v = useContext(WfContext);
  if (!v) throw new Error('useWf outside the workforce layout');
  return v;
}

export interface WfTab {
  path: string;
  label: string;
}
/** Which sections a member sees. The server enforces the same rules; this only hides dead ends. */
export function tabsFor(org: Pick<WfOrg, 'permissions' | 'employeeId'>): WfTab[] {
  const can = (p: WfPermission) => org.permissions.includes(p);
  const all: (WfTab & { show: boolean })[] = [
    { path: '', label: 'Overview', show: can('reports.read') },
    { path: 'employees', label: 'Employees', show: can('employees.read') },
    { path: 'attendance', label: 'Attendance', show: can('attendance.read') || can('events.review') || can('attendance.record') },
    { path: 'faces', label: 'Faces', show: can('events.review') },
    { path: 'visitors', label: 'Visitors', show: can('visitors.read') },
    { path: 'occupancy', label: 'Live occupancy', show: can('occupancy.read') },
    { path: 'departments', label: 'Departments', show: can('employees.read') },
    { path: 'shifts', label: 'Shifts', show: can('shifts.manage') },
    { path: 'reports', label: 'Reports', show: can('reports.read') },
    { path: 'settings', label: 'Settings', show: can('config.manage') },
    { path: 'me', label: 'My attendance', show: Boolean(org.employeeId) },
  ];
  return all.filter((t) => t.show).map(({ path, label }) => ({ path, label }));
}

export const STATUS_LABEL: Record<string, { tone: 'live' | 'rec' | 'off' | 'warn' | 'idle' | 'accent'; label: string }> = {
  present: { tone: 'live', label: 'Present' },
  late: { tone: 'warn', label: 'Late' },
  half_day: { tone: 'warn', label: 'Half day' },
  absent: { tone: 'off', label: 'No record' },
  incomplete: { tone: 'warn', label: 'Incomplete' },
  pending_verification: { tone: 'accent', label: 'Pending verification' },
  on_leave: { tone: 'idle', label: 'On leave' },
  holiday: { tone: 'idle', label: 'Holiday' },
  weekly_off: { tone: 'idle', label: 'Weekly off' },
  expected: { tone: 'idle', label: 'Not yet arrived' },
  pending_approval: { tone: 'accent', label: 'Waiting for approval' },
  approved: { tone: 'idle', label: 'Expected' },
  rejected: { tone: 'off', label: 'Rejected' },
  checked_in: { tone: 'live', label: 'Inside' },
  checked_out: { tone: 'idle', label: 'Left' },
  cancelled: { tone: 'idle', label: 'Cancelled' },
};

export const FRESHNESS: Record<Freshness, { tone: 'live' | 'warn' | 'off' | 'idle'; label: string }> = {
  live: { tone: 'live', label: 'Live' },
  degraded: { tone: 'warn', label: 'Partly live: some cameras are down' },
  stale: { tone: 'off', label: 'Not live: cameras are not reporting' },
  manual: { tone: 'idle', label: 'Manual records only' },
};

export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function duration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return '—';
  const m = Math.round(sec / 60);
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** Clock time in the organisation's time zone, so every viewer reads the same hours. */
export function clock(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false, ...(timeZone && { timeZone }) });
}

/** "18 Dec 09:12" in the organisation's timezone (24-hour, day and month always shown). */
const dayOf = (iso: string, timeZone?: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(timeZone && { timeZone }) });
export function dayTime(iso: string, timeZone?: string): string {
  return `${dayOf(iso, timeZone)} ${clock(iso, timeZone)}`;
}

/** "Seen 18 Dec 09:12 → 14:32" on one day, "Seen 16 Dec 10:05 → 18 Dec 14:32" across days. */
export function seenRange(first: string, last: string, timeZone?: string): string {
  const sameDay = dayOf(first, timeZone) === dayOf(last, timeZone);
  return `Seen ${dayTime(first, timeZone)} → ${sameDay ? clock(last, timeZone) : dayTime(last, timeZone)}`;
}

export function todayIn(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Instant for a wall-clock date and time in `timeZone`. */
export function zonedIso(date: string, hm: string, timeZone: string): string {
  const wall = Date.parse(`${date}T${hm}:00Z`);
  const offset = (at: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(at)).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!) - Math.floor(at / 60_000) * 60_000;
  };
  return new Date(wall - offset(wall - offset(wall))).toISOString();
}

export const words = (s: string) => (s === 'appearance' ? 'matched by clothing' : s.replace(/_/g, ' '));

export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(new Error('could not read the file'));
    r.readAsDataURL(file);
  });
}

/** Re-encode a chosen picture as a JPEG no larger than the server accepts. */
export async function toJpegBase64(file: File, maxSide = 1280): Promise<string> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.92, 0.8, 0.65, 0.5]) {
    const out = canvas.toDataURL('image/jpeg', quality).split(',')[1]!;
    if (out.length <= 700_000) return out;
  }
  throw new Error('the picture is too large');
}
