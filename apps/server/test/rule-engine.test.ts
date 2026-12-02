import { describe, expect, it } from 'vitest';
import { inSchedule, localTime, matchRules } from '../src/modules/alerts/rule-engine.js';
import type { AlertRule, EngineEvent } from '../src/modules/alerts/types.js';

const SITE = '00000000-0000-0000-0000-000000000001';
const CAM_A = 'a0000000-0000-0000-0000-00000000000a';
const CAM_B = 'b0000000-0000-0000-0000-00000000000b';
const TZ = 'Asia/Kolkata';

const rule = (over: Partial<AlertRule> = {}): AlertRule => ({
  id: 'r0000000-0000-0000-0000-000000000001',
  siteId: SITE,
  name: 'r',
  enabled: true,
  source: 'device',
  cameraIds: null,
  eventKinds: ['tamper'],
  objectTypes: [],
  geometry: null,
  minDwellSec: 0,
  schedule: { windows: [] },
  severity: 'critical',
  cooldownSec: 120,
  notify: true,
  ...over,
});
const ev = (over: Partial<EngineEvent> = {}): EngineEvent => ({ siteId: SITE, cameraId: CAM_A, source: 'device', kind: 'tamper', action: 'start', ...over });
const now = new Date('2026-12-02T10:00:00Z');

describe('rule engine: filters', () => {
  it('matches kind, site, enabled, source and ignores stop actions', () => {
    expect(matchRules(ev(), [rule()], now, TZ)).toHaveLength(1);
    expect(matchRules(ev({ action: 'pulse' }), [rule()], now, TZ)).toHaveLength(1);
    expect(matchRules(ev({ action: 'stop' }), [rule()], now, TZ)).toHaveLength(0);
    expect(matchRules(ev({ kind: 'motion' }), [rule()], now, TZ)).toHaveLength(0);
    expect(matchRules(ev(), [rule({ enabled: false })], now, TZ)).toHaveLength(0);
    expect(matchRules(ev(), [rule({ siteId: 'x' })], now, TZ)).toHaveLength(0);
    expect(matchRules(ev(), [rule({ source: 'analytics' })], now, TZ)).toHaveLength(0);
  });

  it('applies the camera filter (null = all; device-level events only match all-camera rules)', () => {
    expect(matchRules(ev(), [rule({ cameraIds: [CAM_A] })], now, TZ)).toHaveLength(1);
    expect(matchRules(ev(), [rule({ cameraIds: [CAM_B] })], now, TZ)).toHaveLength(0);
    expect(matchRules(ev({ cameraId: null }), [rule({ cameraIds: [CAM_A] })], now, TZ)).toHaveLength(0);
    expect(matchRules(ev({ cameraId: null }), [rule()], now, TZ)).toHaveLength(1);
  });

  it('applies object types case-insensitively; events without a type do not match a typed rule', () => {
    const r = rule({ eventKinds: ['intrusion'], objectTypes: ['Human'] });
    expect(matchRules(ev({ kind: 'intrusion', objectType: 'human' }), [r], now, TZ)).toHaveLength(1);
    expect(matchRules(ev({ kind: 'intrusion', objectType: 'Vehicle' }), [r], now, TZ)).toHaveLength(0);
    expect(matchRules(ev({ kind: 'intrusion' }), [r], now, TZ)).toHaveLength(0);
  });

  it('analytics events carrying a rule id only match that rule', () => {
    const a = rule({ id: 'r1', source: 'analytics' });
    const b = rule({ id: 'r2', source: 'analytics' });
    expect(matchRules(ev({ source: 'analytics', ruleId: 'r2' }), [a, b], now, TZ).map((r) => r.id)).toEqual(['r2']);
    expect(matchRules(ev({ source: 'analytics' }), [a, b], now, TZ)).toHaveLength(2);
  });
});

describe('rule engine: schedules', () => {
  const night = { windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '06:00' }] };
  // 2026-12-02 is a Wednesday. IST = UTC+5:30.
  const ist = (isoLocal: string) => new Date(`${isoLocal}+05:30`);

  it('resolves local weekday/time in the given zone', () => {
    expect(localTime(new Date('2026-12-02T18:30:00Z'), 'Asia/Kolkata')).toEqual({ day: 4, minutes: 0 }); // Thu 00:00 IST
    expect(localTime(new Date('2026-12-02T18:30:00Z'), 'UTC')).toEqual({ day: 3, minutes: 18 * 60 + 30 });
    expect(localTime(new Date('2026-12-02T00:05:00Z'), 'America/New_York')).toEqual({ day: 2, minutes: 19 * 60 + 5 }); // Tue 19:05
  });

  it('overnight window 22:00-06:00 is active late evening, after midnight and not at midday', () => {
    expect(inSchedule(night, ist('2026-12-02T21:59:00'), TZ)).toBe(false);
    expect(inSchedule(night, ist('2026-12-02T22:00:00'), TZ)).toBe(true);
    expect(inSchedule(night, ist('2026-12-02T23:59:00'), TZ)).toBe(true);
    expect(inSchedule(night, ist('2026-12-03T00:00:00'), TZ)).toBe(true);
    expect(inSchedule(night, ist('2026-12-03T05:59:00'), TZ)).toBe(true);
    expect(inSchedule(night, ist('2026-12-03T06:00:00'), TZ)).toBe(false);
    expect(inSchedule(night, ist('2026-12-02T12:00:00'), TZ)).toBe(false);
  });

  it('an overnight window belongs to the day it starts on', () => {
    // Fridays only (5): Fri 23:00 yes, Sat 03:00 yes (still Friday night), Fri 03:00 no (Thursday night), Sat 23:00 no.
    const fri = { windows: [{ days: [5], start: '22:00', end: '06:00' }] };
    expect(inSchedule(fri, ist('2026-12-04T23:00:00'), TZ)).toBe(true); // Fri
    expect(inSchedule(fri, ist('2026-12-05T03:00:00'), TZ)).toBe(true); // Sat early
    expect(inSchedule(fri, ist('2026-12-04T03:00:00'), TZ)).toBe(false); // Fri early
    expect(inSchedule(fri, ist('2026-12-05T23:00:00'), TZ)).toBe(false); // Sat night
  });

  it('same-day windows are [start, end) and respect the day list', () => {
    const work = { windows: [{ days: [1, 2, 3, 4, 5], start: '09:00', end: '17:30' }] };
    expect(inSchedule(work, ist('2026-12-02T09:00:00'), TZ)).toBe(true);
    expect(inSchedule(work, ist('2026-12-02T17:29:00'), TZ)).toBe(true);
    expect(inSchedule(work, ist('2026-12-02T17:30:00'), TZ)).toBe(false);
    expect(inSchedule(work, ist('2026-12-06T10:00:00'), TZ)).toBe(false); // Sunday
  });

  it('uses the schedule time zone, falling back to the site default', () => {
    const t = new Date('2026-12-02T17:00:00Z'); // 22:30 IST, 17:00 UTC
    expect(inSchedule({ ...night }, t, 'Asia/Kolkata')).toBe(true);
    expect(inSchedule({ ...night }, t, 'UTC')).toBe(false);
    expect(inSchedule({ ...night, timezone: 'Asia/Kolkata' }, t, 'UTC')).toBe(true);
    expect(inSchedule({ ...night, timezone: 'UTC' }, t, 'Asia/Kolkata')).toBe(false);
  });

  it('follows DST in the schedule zone', () => {
    const w = { timezone: 'America/New_York', windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '23:00' }] };
    expect(inSchedule(w, new Date('2026-07-01T02:30:00Z'), 'UTC')).toBe(true); // 22:30 EDT
    expect(inSchedule(w, new Date('2026-12-02T02:30:00Z'), 'UTC')).toBe(false); // 21:30 EST
    expect(inSchedule(w, new Date('2026-12-02T03:30:00Z'), 'UTC')).toBe(true); // 22:30 EST
  });

  it('start == end means all day; no windows means always; empty schedule matches in matchRules', () => {
    expect(inSchedule({ windows: [{ days: [3], start: '00:00', end: '00:00' }] }, ist('2026-12-02T15:00:00'), TZ)).toBe(true);
    expect(inSchedule({ windows: [] }, now, TZ)).toBe(true);
    expect(matchRules(ev({ kind: 'person' }), [rule({ eventKinds: ['person'], schedule: night })], ist('2026-12-02T12:00:00'), TZ)).toHaveLength(0);
    expect(matchRules(ev({ kind: 'person' }), [rule({ eventKinds: ['person'], schedule: night })], ist('2026-12-02T23:00:00'), TZ)).toHaveLength(1);
  });
});
