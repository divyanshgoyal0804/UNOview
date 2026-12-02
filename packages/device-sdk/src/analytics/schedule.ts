/**
 * Rule schedule evaluation shared by central (device events) and the edge (analytics). Pure: no clock, no I/O.
 * A window may cross midnight (start > end): it then belongs to the day it starts on. start == end means all day.
 * No windows = always.
 */
export interface ScheduleWindow {
  /** 0 = Sunday. */
  days: number[];
  /** HH:MM, 24 h. */
  start: string;
  end: string;
}
export interface ScheduleLike {
  /** IANA time zone; the caller's default applies when absent. */
  timezone?: string | undefined;
  windows: ScheduleWindow[];
}

/** Local weekday (0 = Sunday) and minutes since midnight in an IANA time zone. */
export function localTime(now: Date, timeZone: string): { day: number; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { day, minutes: (Number(get('hour')) % 24) * 60 + Number(get('minute')) };
}

const toMinutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export function inSchedule(schedule: ScheduleLike, now: Date, defaultTimezone: string): boolean {
  if (!schedule.windows.length) return true;
  const { day, minutes } = localTime(now, schedule.timezone ?? defaultTimezone);
  const yesterday = (day + 6) % 7;
  return schedule.windows.some((w) => {
    const start = toMinutes(w.start);
    const end = toMinutes(w.end);
    if (start === end) return w.days.includes(day); // all day
    if (start < end) return w.days.includes(day) && minutes >= start && minutes < end;
    return (w.days.includes(day) && minutes >= start) || (w.days.includes(yesterday) && minutes < end);
  });
}
