import { describe, expect, it } from 'vitest';
import { replayOccupancy, type OccupancyEvent } from '../src/modules/workforce/occupancy.js';

const t = (min: number) => new Date(Date.UTC(2026, 11, 1, 4, 0) + min * 60_000);
const ev = (min: number, direction: 'in' | 'out', over: Partial<OccupancyEvent> = {}): OccupancyEvent => ({
  at: t(min),
  direction,
  boundary: 'premises',
  locationId: null,
  fromLocationId: null,
  personType: 'unknown',
  personKey: null,
  camera: true,
  ...over,
});
const emp = (id: string) => ({ personKey: `e:${id}`, personType: 'employee' as const });
const vis = (id: string) => ({ personKey: `v:${id}`, personType: 'visitor' as const });
const run = (events: OccupancyEvent[], over: Partial<Parameters<typeof replayOccupancy>[0]> = {}) =>
  replayOccupancy({ events, corrections: [], resets: [], now: t(600), countSince: t(0), maxPresenceHours: 16, ...over });

describe('replayOccupancy', () => {
  it('counts employees, visitors and unidentified people, and today’s entries and exits', () => {
    const r = run([ev(1, 'in', emp('a')), ev(2, 'in', vis('v1')), ev(3, 'in'), ev(4, 'in'), ev(5, 'out')]);
    expect(r).toMatchObject({ total: 3, employees: 1, visitors: 1, contractors: 0, unknown: 1, entries: 4, exits: 1, peak: 4 });
  });

  it('never goes negative', () => {
    expect(run([ev(1, 'out'), ev(2, 'out')])).toMatchObject({ total: 0, unknown: 0, unattributedExits: 0 });
  });

  it('keeps the head count right when an identified person leaves unrecognised, and says so', () => {
    const r = run([ev(1, 'in', emp('a')), ev(2, 'in', emp('b')), ev(3, 'out')]);
    expect(r).toMatchObject({ total: 1, employees: 2, unattributedExits: 1 });
  });

  it('treats a recognised exit of someone who entered unrecognised as an anonymous exit', () => {
    expect(run([ev(1, 'in'), ev(2, 'out', emp('a'))])).toMatchObject({ total: 0, employees: 0 });
  });

  it('does not double count a reception check-in and the camera seeing the same person', () => {
    const r = run([ev(10, 'in'), ev(12, 'in', { ...vis('v1'), camera: false }), ev(100, 'out', { ...vis('v1'), camera: false }), ev(101, 'out')]);
    expect(r).toMatchObject({ total: 0, entries: 1, exits: 1 });
    const mid = run([ev(10, 'in'), ev(12, 'in', { ...vis('v1'), camera: false })]);
    expect(mid).toMatchObject({ total: 1, visitors: 1, unknown: 0 });
  });

  it('moves people between zones on internal boundaries without changing the total', () => {
    const r = run([ev(1, 'in', { ...emp('a'), locationId: 'lobby' }), ev(2, 'in', { locationId: 'lobby' }), ev(3, 'in', { ...emp('a'), boundary: 'internal', fromLocationId: 'lobby', locationId: 'lab' })]);
    expect(r.total).toBe(2);
    expect(r.byLocation).toEqual({ lobby: 1, lab: 1 });
  });

  it('expires identified people who were never seen leaving', () => {
    expect(run([ev(0, 'in', emp('a'))], { now: t(17 * 60) })).toMatchObject({ total: 0, employees: 0 });
  });

  it('clears unidentified people at the daily reset and applies manual corrections', () => {
    expect(run([ev(1, 'in'), ev(2, 'in')], { resets: [t(30)] }).total).toBe(0);
    const r = run([ev(1, 'in'), ev(2, 'in'), ev(20, 'in')], { corrections: [{ at: t(10), unknownCount: 5 }] });
    expect(r.total).toBe(6);
  });

  it('samples the total at requested times and tracks the peak time', () => {
    const r = run([ev(10, 'in'), ev(20, 'in'), ev(30, 'out')], { sampleAt: [t(5), t(15), t(25), t(35)] });
    expect(r.series.map((s) => s.total)).toEqual([0, 1, 2, 1]);
    expect(r.peakAt).toEqual(t(20));
  });
});
