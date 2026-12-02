import type { AlertRule, EngineEvent, Schedule } from './types.js';

/**
 * Pure rule matching: (event, rules, now) -> matched rules. No I/O, no clock, so every
 * edge case (overnight windows, time zones, filters) is unit-testable.
 * Cooldown/dedupe is stateful and lives in AlertService.
 */
export function matchRules(event: EngineEvent, rules: readonly AlertRule[], now: Date, defaultTimezone: string): AlertRule[] {
  // A 'stop' closes a condition; it never raises an alert.
  if (event.action === 'stop') return [];
  return rules.filter((r) => ruleMatches(event, r, now, defaultTimezone));
}

export function ruleMatches(event: EngineEvent, rule: AlertRule, now: Date, defaultTimezone: string): boolean {
  if (!rule.enabled || rule.siteId !== event.siteId) return false;
  if (rule.source !== event.source) return false;
  if (event.ruleId !== undefined && event.ruleId !== rule.id) return false;
  if (!rule.eventKinds.includes(event.kind)) return false;
  if (rule.cameraIds !== null) {
    if (event.cameraId === null || !rule.cameraIds.includes(event.cameraId)) return false;
  }
  if (rule.objectTypes.length) {
    const t = event.objectType?.toLowerCase();
    if (!t || !rule.objectTypes.some((o) => o.toLowerCase() === t)) return false;
  }
  return inSchedule(rule.schedule, now, defaultTimezone);
}

/** Local weekday (0 = Sunday) and minutes since midnight in an IANA time zone. */
export function localTime(now: Date, timeZone: string): { day: number; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { day, minutes: (Number(get('hour')) % 24) * 60 + Number(get('minute')) };
}

const toMinutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** No windows = always. A window crossing midnight (start > end) belongs to the day it starts on. */
export function inSchedule(schedule: Schedule, now: Date, defaultTimezone: string): boolean {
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
