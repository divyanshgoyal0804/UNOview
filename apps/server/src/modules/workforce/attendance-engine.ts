/**
 * Pure attendance rules: one employee, one work date. Premises presence is derived only from verified line
 * crossings; it is never presented as proof of work, and absence is only declared when the evidence is complete.
 */
import { addDays, localDate, minutesOf, weekday, zonedToUtc } from './time.js';

export interface ShiftRules {
  start: string;
  end: string;
  graceInMin: number;
  graceOutMin: number;
  breakMin: number;
  expectedMin: number;
  halfDayMin: number;
  workingDays: number[];
}

export interface AttendanceInputEvent {
  id: string;
  at: Date;
  /** `seen` = a recognised sighting by an inside camera: evidence that the person is on the premises at that time. */
  direction: 'in' | 'out' | 'seen';
  /** false = uncertain recognition awaiting a human decision. */
  verified: boolean;
}

export interface Adjustment {
  firstIn: Date | null;
  lastOut: Date | null;
  status: 'present' | 'absent' | 'half_day' | 'on_leave' | null;
}

export type DayStatus = 'present' | 'late' | 'absent' | 'half_day' | 'on_leave' | 'holiday' | 'weekly_off' | 'pending_verification' | 'incomplete' | 'expected';

export interface DayInput {
  date: string;
  timezone: string;
  shift: ShiftRules | null;
  events: AttendanceInputEvent[];
  holiday: boolean;
  leave: boolean;
  adjustment: Adjustment | null;
  now: Date;
  method: 'face' | 'manual';
  enrolled: boolean;
  evidence: { coverageGap: boolean; unidentifiedEntries: boolean };
  requireCleanEvidence: boolean;
  maxPresenceHours: number;
  /** Overrides used when there is no shift. */
  defaults?: { workingDays?: number[] | undefined; expectedMin?: number | undefined };
}

export interface Session {
  in: Date;
  out: Date | null;
}

export interface DayResult {
  status: DayStatus;
  scheduled: boolean;
  closed: boolean;
  inside: boolean;
  late: boolean;
  early: boolean;
  firstIn: Date | null;
  lastOut: Date | null;
  premisesSec: number;
  /** null = not reliably known (an entry or exit was missed). */
  outsideSec: number | null;
  workSec: number;
  expectedSec: number;
  lateSec: number;
  earlySec: number;
  overtimeSec: number;
  sessions: Session[];
  flags: string[];
  verification: 'verified' | 'pending' | 'manual' | 'none';
}

/** Events from this long before the shift start belong to that shift's date. */
export const DEFAULT_LEAD_MIN = 240;
/** The day is final this long after the shift ends. */
const CLOSE_AFTER_MIN = 240;
const OVERTIME_MIN_SEC = 15 * 60;

function shiftBounds(date: string, timezone: string, shift: ShiftRules): { start: Date; end: Date } {
  const overnight = minutesOf(shift.end) <= minutesOf(shift.start);
  return { start: zonedToUtc(date, shift.start, timezone), end: zonedToUtc(overnight ? addDays(date, 1) : date, shift.end, timezone) };
}

/** The 24 h of events that count towards `date`: from `leadMin` before the shift, or the local calendar day. */
export function dayWindow(date: string, timezone: string, shift: ShiftRules | null, leadMin = DEFAULT_LEAD_MIN): { from: Date; to: Date } {
  if (!shift) return { from: zonedToUtc(date, '00:00', timezone), to: zonedToUtc(addDays(date, 1), '00:00', timezone) };
  const from = new Date(zonedToUtc(date, shift.start, timezone).getTime() - leadMin * 60_000);
  return { from, to: new Date(from.getTime() + 86_400_000) };
}

export function workDateFor(at: Date, timezone: string, shift: ShiftRules | null, leadMin = DEFAULT_LEAD_MIN): string {
  const today = localDate(at, timezone);
  for (const date of [today, addDays(today, -1), addDays(today, 1)]) {
    const w = dayWindow(date, timezone, shift, leadMin);
    if (at >= w.from && at < w.to) return date;
  }
  return today;
}

const secs = (a: Date, b: Date) => Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000));

export function computeDay(input: DayInput): DayResult {
  const { shift, now, adjustment } = input;
  const flags: string[] = [];
  const window = dayWindow(input.date, input.timezone, shift);
  const bounds = shift ? shiftBounds(input.date, input.timezone, shift) : null;
  const closed = bounds ? now.getTime() >= bounds.end.getTime() + CLOSE_AFTER_MIN * 60_000 : now >= window.to;

  const workingDays = shift?.workingDays ?? input.defaults?.workingDays ?? [1, 2, 3, 4, 5];
  const workingDay = workingDays.includes(weekday(input.date)) && !input.holiday && !input.leave;
  const expectedSec = workingDay ? (shift?.expectedMin ?? input.defaults?.expectedMin ?? 480) * 60 : 0;
  if (!shift) flags.push('no_shift');

  const sorted = [...input.events].sort((a, b) => a.at.getTime() - b.at.getTime());
  const verified = sorted.filter((e) => e.verified);
  const unverified = sorted.length - verified.length;
  if (unverified) flags.push('unverified_events');

  // Pair entries with exits.
  const sessions: Session[] = [];
  let open: Date | null = null;
  /** Latest sighting inside the open session, and whether a sighting (not a door entry) opened it. */
  let lastSeen: Date | null = null;
  let openedBySighting = false;
  let lastOut: Date | null = null;
  let broken = false;
  for (const e of verified) {
    if (e.direction === 'seen') {
      if (!open) {
        open = e.at;
        openedBySighting = true;
      }
      lastSeen = e.at;
    } else if (e.direction === 'in') {
      if (open) {
        if (!openedBySighting && !flags.includes('multiple_entry')) flags.push('multiple_entry');
      } else {
        open = e.at;
        lastSeen = null;
        openedBySighting = false;
      }
    } else {
      if (open) {
        sessions.push({ in: open, out: e.at });
        open = null;
        lastSeen = null;
      } else {
        // An exit without an entry: something was missed. Record the departure, invent no presence.
        broken = true;
        const flag = sessions.length ? 'missed_entry' : 'missing_checkin';
        if (!flags.includes(flag)) flags.push(flag);
      }
      lastOut = e.at;
    }
  }
  // Still open but the latest evidence is a sighting: the person was last known to be there at that time.
  if (open && lastSeen) {
    sessions.push({ in: open, out: lastSeen });
    lastOut = lastSeen;
    open = null;
  }
  if (open) sessions.push({ in: open, out: null });
  let firstIn: Date | null = verified.find((e) => e.direction !== 'out')?.at ?? null;

  let stillOpen = open !== null;
  const expired = open !== null && secs(open, now) > input.maxPresenceHours * 3600;
  if (stillOpen && (closed || expired)) flags.push('missing_checkout');
  if (stillOpen) lastOut = null;

  const corrected = Boolean(adjustment && (adjustment.firstIn || adjustment.lastOut || adjustment.status));
  if (adjustment && (adjustment.firstIn || adjustment.lastOut)) {
    const inAt = adjustment.firstIn ?? firstIn;
    const outAt = adjustment.lastOut ?? lastOut;
    firstIn = inAt;
    lastOut = outAt;
    sessions.length = 0;
    if (inAt) sessions.push({ in: inAt, out: outAt && outAt > inAt ? outAt : null });
    stillOpen = Boolean(inAt && !outAt);
    broken = false;
    for (const f of ['missing_checkout', 'missing_checkin', 'missed_entry']) {
      const i = flags.indexOf(f);
      if (i >= 0) flags.splice(i, 1);
    }
    if (stillOpen && closed) flags.push('missing_checkout');
  }
  if (corrected) flags.push('corrected');

  const missingCheckout = flags.includes('missing_checkout');
  const inside = stillOpen && !closed && !expired;
  let premisesSec = 0;
  let outside = 0;
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i]!;
    if (s.out) premisesSec += secs(s.in, s.out);
    else if (inside) premisesSec += secs(s.in, now);
    const prev = sessions[i - 1];
    if (prev?.out) outside += secs(prev.out, s.in);
  }
  const outsideSec = broken || missingCheckout ? null : outside;
  const breakSec = workingDay ? (shift?.breakMin ?? 0) * 60 : 0;
  const workSec = premisesSec > breakSec ? premisesSec - Math.max(0, breakSec - outside) : premisesSec;

  const hasEvidence = firstIn !== null || lastOut !== null;
  const lateSec = shift && bounds && workingDay && firstIn && secs(bounds.start, firstIn) > shift.graceInMin * 60 ? secs(bounds.start, firstIn) : 0;
  const earlySec = shift && bounds && workingDay && closed && !stillOpen && lastOut && secs(lastOut, bounds.end) > shift.graceOutMin * 60 ? secs(lastOut, bounds.end) : 0;
  const extra = workSec - expectedSec;
  const overtimeSec = !hasEvidence || extra < OVERTIME_MIN_SEC ? 0 : extra;
  const late = lateSec > 0;

  let status: DayStatus;
  if (adjustment?.status) status = adjustment.status;
  else if (!hasEvidence) {
    if (unverified) status = 'pending_verification';
    else if (input.leave) status = 'on_leave';
    else if (input.holiday) status = 'holiday';
    else if (!workingDays.includes(weekday(input.date))) status = 'weekly_off';
    else if (!closed) status = 'expected';
    else {
      const reasons = [
        input.evidence.coverageGap && 'camera_coverage_gap',
        input.evidence.unidentifiedEntries && 'unidentified_entries',
        input.method === 'face' && !input.enrolled && 'not_enrolled',
      ].filter((r): r is string => Boolean(r));
      if (input.requireCleanEvidence && reasons.length) {
        status = 'pending_verification';
        flags.push(...reasons);
      } else status = 'absent';
    }
  } else if (missingCheckout || (closed && broken)) status = 'incomplete';
  else if (closed && workingDay && shift && workSec < shift.halfDayMin * 60) status = 'half_day';
  else status = late ? 'late' : 'present';
  if (hasEvidence && !workingDay) flags.push('worked_off_day');

  const verification: DayResult['verification'] = corrected ? 'manual' : unverified || missingCheckout || broken || status === 'pending_verification' ? 'pending' : hasEvidence ? 'verified' : 'none';

  return {
    status,
    scheduled: workingDay,
    closed,
    inside,
    late,
    early: earlySec > 0,
    firstIn,
    lastOut,
    premisesSec,
    outsideSec,
    workSec,
    expectedSec,
    lateSec,
    earlySec,
    overtimeSec,
    sessions,
    flags,
    verification,
  };
}
