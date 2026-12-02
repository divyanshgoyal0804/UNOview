import type { AlertStatus, EventKind } from './api';

export const EVENT_KIND_LABEL: Record<EventKind, string> = {
  person: 'Person',
  vehicle: 'Vehicle',
  motion: 'Motion',
  line_crossing: 'Line crossing',
  intrusion: 'Intrusion',
  loitering: 'Loitering',
  object_left: 'Object left behind',
  object_removed: 'Object removed',
  face: 'Face',
  tamper: 'Camera tampered',
  video_loss: 'Video lost',
  storage: 'Storage problem',
  login_failure: 'Failed sign-in',
  other: 'Other',
};

/** Kinds a recorder reports itself vs. kinds the on-edge analytics produce. */
export const DEVICE_KINDS: EventKind[] = ['person', 'vehicle', 'motion', 'line_crossing', 'intrusion', 'loitering', 'object_left', 'object_removed', 'face', 'tamper', 'video_loss', 'storage', 'login_failure', 'other'];
export const ANALYTICS_KINDS: EventKind[] = ['person', 'vehicle', 'intrusion', 'line_crossing', 'loitering'];

export const STATUS_LABEL: Record<AlertStatus, string> = { new: 'New', acknowledged: 'Acknowledged', resolved: 'Resolved' };

export const kindLabel = (k: string) => EVENT_KIND_LABEL[k as EventKind] ?? k.replace(/_/g, ' ');

/** Weekday chips in display order (Monday first); values follow the API (0 = Sunday). */
export const WEEKDAYS: { value: number; label: string }[] = [
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
  { value: 0, label: 'Sun' },
];

/** Where "View recording" lands: the camera's playback page 10 s before the alert began. */
export function recordingLink(cameraId: string, startedAt: string): string {
  const t = new Date(Date.parse(startedAt) - 10_000).toISOString();
  return `/playback?camera=${cameraId}&t=${encodeURIComponent(t)}`;
}
