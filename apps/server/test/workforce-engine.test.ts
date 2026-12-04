import { describe, expect, it } from 'vitest';
import { computeDay, dayWindow, workDateFor, type DayInput, type ShiftRules } from '../src/modules/workforce/attendance-engine.js';
import { addDays, localDate, weekday, zonedToUtc } from '../src/modules/workforce/time.js';

const TZ = 'Asia/Kolkata';
const day: ShiftRules = { start: '09:00', end: '18:00', graceInMin: 10, graceOutMin: 10, breakMin: 60, expectedMin: 480, halfDayMin: 240, workingDays: [1, 2, 3, 4, 5] };
const night: ShiftRules = { ...day, start: '22:00', end: '06:00', breakMin: 0, expectedMin: 480 };
const DATE = '2026-12-01'; // a Tuesday
const at = (hm: string, date = DATE) => zonedToUtc(date, hm, TZ);
let n = 0;
const ev = (direction: 'in' | 'out', time: Date, verified = true) => ({ id: `e${n++}`, direction, at: time, verified });
const input = (over: Partial<DayInput> = {}): DayInput => ({
  date: DATE,
  timezone: TZ,
  shift: day,
  events: [],
  holiday: false,
  leave: false,
  adjustment: null,
  now: at('12:00', addDays(DATE, 2)),
  method: 'face',
  enrolled: true,
  evidence: { coverageGap: false, unidentifiedEntries: false },
  requireCleanEvidence: true,
  maxPresenceHours: 16,
  ...over,
});

describe('time zones', () => {
  it('converts local wall-clock time to UTC and back', () => {
    expect(zonedToUtc('2026-12-01', '09:00', TZ).toISOString()).toBe('2026-12-01T03:30:00.000Z');
    expect(localDate(new Date('2026-12-01T20:00:00Z'), TZ)).toBe('2026-12-02');
    expect(weekday(DATE)).toBe(2);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
  it('handles a daylight saving change', () => {
    expect(zonedToUtc('2026-03-29', '09:00', 'Europe/London').toISOString()).toBe('2026-03-29T08:00:00.000Z');
    expect(zonedToUtc('2026-03-28', '09:00', 'Europe/London').toISOString()).toBe('2026-03-28T09:00:00.000Z');
  });
});

describe('work date windows', () => {
  it('assigns an overnight shift to the day it starts on', () => {
    expect(workDateFor(at('05:50', '2026-12-02'), TZ, night, 240)).toBe(DATE);
    expect(workDateFor(at('21:00'), TZ, night, 240)).toBe(DATE);
    const w = dayWindow(DATE, TZ, night, 240);
    expect(w.to.getTime() - w.from.getTime()).toBe(86_400_000);
  });
  it('uses the local calendar day without a shift', () => {
    expect(workDateFor(at('23:30'), TZ, null, 240)).toBe(DATE);
    expect(workDateFor(at('00:10', '2026-12-02'), TZ, null, 240)).toBe('2026-12-02');
  });
});

describe('computeDay', () => {
  it('on time, full day: present with the unpaid break deducted', () => {
    const d = computeDay(input({ events: [ev('in', at('09:05')), ev('out', at('18:00'))] }));
    expect(d).toMatchObject({ status: 'present', late: false, early: false, verification: 'verified', inside: false });
    expect(d.premisesSec).toBe((8 * 60 + 55) * 60);
    expect(d.workSec).toBe((7 * 60 + 55) * 60);
  });

  it('does not deduct the break twice when the person was outside for it', () => {
    const d = computeDay(input({ events: [ev('in', at('09:00')), ev('out', at('13:00')), ev('in', at('14:00')), ev('out', at('18:00'))] }));
    expect(d.premisesSec).toBe(8 * 3600);
    expect(d.outsideSec).toBe(3600);
    expect(d.workSec).toBe(8 * 3600);
    expect(d.sessions).toHaveLength(2);
  });

  it('marks late arrival measured from the shift start, only beyond the grace period', () => {
    expect(computeDay(input({ events: [ev('in', at('09:10')), ev('out', at('18:00'))] })).late).toBe(false);
    const d = computeDay(input({ events: [ev('in', at('09:25')), ev('out', at('18:00'))] }));
    expect(d).toMatchObject({ status: 'late', late: true, lateSec: 25 * 60 });
  });

  it('marks early departure and half day', () => {
    const d = computeDay(input({ events: [ev('in', at('09:00')), ev('out', at('12:00'))] }));
    expect(d).toMatchObject({ status: 'half_day', early: true, earlySec: 6 * 3600 });
  });

  it('counts overtime beyond expected hours', () => {
    const d = computeDay(input({ events: [ev('in', at('09:00')), ev('out', at('20:00'))] }));
    expect(d.overtimeSec).toBe(2 * 3600);
  });

  it('handles an overnight shift across midnight', () => {
    const d = computeDay(input({ shift: night, events: [ev('in', at('22:00')), ev('out', at('06:00', '2026-12-02'))] }));
    expect(d).toMatchObject({ status: 'present', late: false, early: false, workSec: 8 * 3600 });
  });

  it('ignores repeated entries and keeps the first arrival and last departure', () => {
    const d = computeDay(input({ events: [ev('in', at('09:00')), ev('in', at('09:30')), ev('out', at('18:00'))] }));
    expect(d.firstIn).toEqual(at('09:00'));
    expect(d.sessions).toHaveLength(1);
    expect(d.flags).toContain('multiple_entry');
  });

  it('a missing checkout makes the day incomplete and invents no time', () => {
    const d = computeDay(input({ events: [ev('in', at('09:00'))] }));
    expect(d).toMatchObject({ status: 'incomplete', premisesSec: 0, verification: 'pending', inside: false, lastOut: null });
    expect(d.flags).toContain('missing_checkout');
  });

  it('while the day is still open, the person is inside and time accrues', () => {
    const d = computeDay(input({ events: [ev('in', at('09:00'))], now: at('11:00') }));
    expect(d).toMatchObject({ status: 'present', inside: true, premisesSec: 2 * 3600, closed: false, early: false });
  });

  it('does not report outside time when an exit or entry was missed', () => {
    const d = computeDay(input({ events: [ev('in', at('09:00')), ev('out', at('12:00')), ev('out', at('18:00'))] }));
    expect(d.outsideSec).toBeNull();
    expect(d.lastOut).toEqual(at('18:00'));
    expect(d.status).toBe('incomplete');
  });

  it('is not early or late on a weekly off or holiday, and reports them', () => {
    expect(computeDay(input({ date: '2026-12-06' })).status).toBe('weekly_off');
    expect(computeDay(input({ holiday: true })).status).toBe('holiday');
    expect(computeDay(input({ leave: true })).status).toBe('on_leave');
    const worked = computeDay(input({ holiday: true, events: [ev('in', at('11:00')), ev('out', at('13:00'))] }));
    expect(worked).toMatchObject({ status: 'present', late: false, early: false, overtimeSec: 2 * 3600 });
    expect(worked.flags).toContain('worked_off_day');
  });

  it('no evidence before the day closes is "expected", not absent', () => {
    expect(computeDay(input({ now: at('10:00') })).status).toBe('expected');
  });

  it('is absent only when the evidence is complete', () => {
    expect(computeDay(input()).status).toBe('absent');
    for (const over of [
      { evidence: { coverageGap: true, unidentifiedEntries: false } },
      { evidence: { coverageGap: false, unidentifiedEntries: true } },
      { method: 'face' as const, enrolled: false },
    ]) {
      expect(computeDay(input(over)).status).toBe('pending_verification');
    }
    expect(computeDay(input({ method: 'manual', enrolled: false })).status).toBe('absent');
    expect(computeDay(input({ requireCleanEvidence: false, evidence: { coverageGap: true, unidentifiedEntries: true } })).status).toBe('absent');
  });

  it('unverified recognitions alone never mark someone present', () => {
    const d = computeDay(input({ events: [ev('in', at('09:00'), false)] }));
    expect(d).toMatchObject({ status: 'pending_verification', verification: 'pending', firstIn: null });
  });

  it('applies an approved correction and labels the day manual', () => {
    const d = computeDay(input({ events: [ev('in', at('09:00'))], adjustment: { firstIn: null, lastOut: at('18:00'), status: null } }));
    expect(d).toMatchObject({ status: 'present', verification: 'manual', workSec: 8 * 3600 });
    expect(d.flags).toContain('corrected');
    expect(computeDay(input({ adjustment: { firstIn: null, lastOut: null, status: 'absent' } })).status).toBe('absent');
  });

  it('without a shift it records presence but computes no lateness', () => {
    const d = computeDay(input({ shift: null, events: [ev('in', at('11:00')), ev('out', at('19:00'))] }));
    expect(d).toMatchObject({ status: 'present', late: false, early: false });
    expect(d.flags).toContain('no_shift');
  });
});
