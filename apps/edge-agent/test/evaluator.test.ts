import { describe, expect, it } from 'vitest';
import { inSchedule as sdkInSchedule, type AnalyticsRuleConfig } from '@unoview/device-sdk';
import { inSchedule as serverInSchedule, localTime as serverLocalTime } from '../../server/src/modules/alerts/rule-engine.js';
import { localTime as sdkLocalTime } from '@unoview/device-sdk';
import { RuleEvaluator } from '../src/analytics/evaluator.js';
import { IouTracker } from '../src/analytics/tracker.js';
import type { Detection } from '../src/analytics/types.js';

const W = 640;
const H = 360;
// `hw` = half width; the movement tests use wide boxes so consecutive positions overlap like a walking person at 2 fps
const person = (cx: number, bottom: number, h = 100, hw = 20): Detection => ({ x1: cx - hw, y1: bottom - h, x2: cx + hw, y2: bottom, score: 0.9, classId: 0, label: 'person', objectType: 'Human' });
const car = (cx: number, bottom: number): Detection => ({ x1: cx - 50, y1: bottom - 50, x2: cx + 50, y2: bottom, score: 0.9, classId: 2, label: 'car', objectType: 'Vehicle' });

const rule = (over: Partial<AnalyticsRuleConfig>): AnalyticsRuleConfig => ({
  ruleId: 'r1', kinds: ['intrusion'], objectTypes: [], geometry: null, minDwellSec: 0, schedule: { windows: [] }, ...over,
});
// zone: the right half of the picture
const rightHalf = { zone: [[0.5, 0], [1, 0], [1, 1], [0.5, 1]] as [number, number][] };

/** Drive tracker + evaluator like the pipeline does. */
function harness(rules: AnalyticsRuleConfig[], tz = 'UTC') {
  const tracker = new IouTracker();
  const ev = new RuleEvaluator(rules, tz);
  return {
    step(dets: Detection[], at: number) {
      const seen = tracker.update(dets, at);
      return ev.update(seen, W, H, at, new Set(tracker.active.map((t) => t.id)));
    },
    ev,
  };
}

describe('zone rules', () => {
  it('intrusion fires once while the same track stays in the zone, and re-arms after it leaves', () => {
    const h = harness([rule({ geometry: rightHalf })]);
    const w = (x: number, t: number) => h.step([person(x, 300, 100, 60)], t);
    expect(w(250, 0)).toHaveLength(0); // outside (feet x < 320)
    expect(w(300, 500)).toHaveLength(0);
    const fired = w(350, 1000); // enters
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ kind: 'intrusion' });
    expect(fired[0]!.track.objectType).toBe('Human');
    for (let t = 1500; t < 4000; t += 500) expect(w(360, t)).toHaveLength(0); // stays: no repeat
    expect(w(310, 4000)).toHaveLength(0); // leaves
    expect(w(280, 4500)).toHaveLength(0);
    expect(w(330, 5000)).toHaveLength(1); // same track enters again: re-armed
  });

  it('uses the box bottom-centre, not its centre', () => {
    const h = harness([rule({ geometry: { zone: [[0, 0.6], [1, 0.6], [1, 1], [0, 1]] } })]); // lower 40 %
    // box spans y 150..290, centre at 220 (0.61 of 360 -> inside), bottom 290 (0.8) inside; make a box whose centre is inside but feet outside
    expect(h.step([person(300, 200, 100)], 0)).toHaveLength(0); // feet at 200/360 = 0.55 -> outside even though... centre 150
    expect(h.step([person(300, 250, 100)], 500)).toHaveLength(1); // feet at 0.69 -> inside
  });

  it('dwell: continuous time in the zone >= minDwellSec', () => {
    const h = harness([rule({ geometry: rightHalf, minDwellSec: 3 })]);
    const out: number[] = [];
    for (let t = 0; t <= 5000; t += 500) if (h.step([person(400, 300)], t).length) out.push(t);
    expect(out).toEqual([3000]);
  });

  it('dwell restarts when the object steps out of the zone', () => {
    const h = harness([rule({ geometry: rightHalf, minDwellSec: 3 })]);
    const w = (x: number, t: number) => h.step([person(x, 300, 100, 60)], t);
    w(350, 0);
    expect(w(350, 2000)).toHaveLength(0);
    w(310, 2500); // out
    w(350, 3000); // back in: the clock restarts here
    expect(w(350, 5000)).toHaveLength(0); // only 2 s since re-entering
    expect(w(350, 6000)).toHaveLength(1);
  });

  it('loitering needs at least 30 s even when the rule says less, and intrusion + loitering fire separately', () => {
    const h = harness([rule({ kinds: ['intrusion', 'loitering'], geometry: rightHalf, minDwellSec: 10 })]);
    const kinds: string[] = [];
    for (let t = 0; t <= 40_000; t += 1000) for (const f of h.step([person(400, 300)], t)) kinds.push(`${f.kind}@${t}`);
    expect(kinds).toEqual(['intrusion@0', 'loitering@30000']);
  });

  it('loitering waits for the rule dwell when it is longer than 30 s', () => {
    const h = harness([rule({ kinds: ['loitering'], geometry: rightHalf, minDwellSec: 45 })]);
    const at: number[] = [];
    for (let t = 0; t <= 60_000; t += 1000) if (h.step([person(400, 300)], t).length) at.push(t);
    expect(at).toEqual([45_000]);
  });

  it('a zone-less rule watches the whole frame; object types filter', () => {
    const h = harness([rule({ objectTypes: ['Human'] })]);
    expect(h.step([car(300, 300)], 0)).toHaveLength(0);
    expect(h.step([car(300, 300), person(100, 300)], 500)).toHaveLength(1);
  });

  it('person / vehicle kinds match their own object type only', () => {
    const h = harness([rule({ kinds: ['vehicle'] }), rule({ ruleId: 'r2', kinds: ['person'] })]);
    const f = h.step([car(300, 300), person(100, 300)], 0);
    expect(f.map((x) => `${x.rule.ruleId}:${x.kind}:${x.track.objectType}`).sort()).toEqual(['r1:vehicle:Vehicle', 'r2:person:Human']);
  });

  it('kinds the edge cannot evaluate are ignored', () => {
    const h = harness([rule({ kinds: ['motion', 'tamper'] })]);
    expect(h.step([person(100, 300)], 0)).toHaveLength(0);
  });
});

describe('line rules', () => {
  // vertical line at x = 0.5 from y 0.1 (A) to y 0.9 (B): a_to_b = toward the right-hand side looking down = screen-left
  const line = (direction: 'any' | 'a_to_b' | 'b_to_a') => ({ line: { a: [0.5, 0.1] as [number, number], b: [0.5, 0.9] as [number, number], direction } });
  const walk = (dir: 'any' | 'a_to_b' | 'b_to_a', from: number, to: number) => {
    const h = harness([rule({ kinds: ['line_crossing'], geometry: line(dir) })]);
    const fired: number[] = [];
    const steps = 8;
    for (let i = 0; i <= steps; i++) {
      const x = from + ((to - from) * i) / steps;
      if (h.step([person(x, 200, 100, 60)], i * 500).length) fired.push(i);
    }
    return fired;
  };
  it('a_to_b fires walking right-to-left on screen, b_to_a left-to-right, any both', () => {
    expect(walk('a_to_b', 450, 190)).toHaveLength(1);
    expect(walk('a_to_b', 190, 450)).toHaveLength(0);
    expect(walk('b_to_a', 190, 450)).toHaveLength(1);
    expect(walk('b_to_a', 450, 190)).toHaveLength(0);
    expect(walk('any', 190, 450)).toHaveLength(1);
    expect(walk('any', 450, 190)).toHaveLength(1);
  });
  it('fires once per track and not for a track that never crosses', () => {
    const h = harness([rule({ kinds: ['line_crossing'], geometry: line('any') })]);
    let n = 0;
    let t = 0;
    for (const x of [200, 240, 280, 320, 360, 320, 280, 240, 200]) n += h.step([person(x, 200, 100, 60)], (t += 500)).length; // there and back: one event for the track
    expect(n).toBe(1);
    const h2 = harness([rule({ kinds: ['line_crossing'], geometry: line('any') })]);
    let m = 0;
    for (const x of [100, 120, 150, 200]) m += h2.step([person(x, 200, 100, 60)], x * 10).length;
    expect(m).toBe(0);
  });
  it('crossing outside the drawn segment does not count', () => {
    const h = harness([rule({ kinds: ['line_crossing'], geometry: line('any') })]);
    let n = 0;
    for (let i = 0; i <= 8; i++) n += h.step([person(190 + i * 32, 345, 40, 60)], i * 500).length; // feet at y = 0.96 (below B)
    expect(n).toBe(0);
  });
});

describe('schedule', () => {
  const overnight = { timezone: 'Asia/Kolkata', windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '06:00' }] };
  // 2026-06-10 is a Wednesday. 23:30 IST = 18:00 UTC; 12:00 IST = 06:30 UTC.
  const night = Date.UTC(2026, 5, 10, 18, 0);
  const noon = Date.UTC(2026, 5, 10, 6, 30);
  it('fires only inside the schedule window and is not marked fired while outside it', () => {
    const h = harness([rule({ schedule: overnight })]);
    expect(h.step([person(100, 300)], noon)).toHaveLength(0);
    expect(h.step([person(100, 300)], night)).toHaveLength(1); // still standing there when the window opens
  });
  it('uses the config time zone when the rule names none', () => {
    const h = harness([rule({ schedule: { windows: [{ days: [3], start: '23:00', end: '23:59' }] } })], 'Asia/Kolkata');
    expect(h.step([person(100, 300)], night)).toHaveLength(1);
  });
  it('parity: central and edge use the very same schedule implementation', () => {
    expect(serverInSchedule).toBe(sdkInSchedule);
    expect(serverLocalTime).toBe(sdkLocalTime);
    // and the Task 4 semantics hold: overnight windows belong to the day they start on
    const s = { timezone: 'UTC', windows: [{ days: [5], start: '22:00', end: '06:00' }] };
    expect(sdkInSchedule(s, new Date('2026-06-13T02:00:00Z'), 'UTC')).toBe(true); // Saturday 02:00 belongs to Friday's window
    expect(sdkInSchedule(s, new Date('2026-06-12T02:00:00Z'), 'UTC')).toBe(false); // Friday 02:00 belongs to Thursday's
    expect(sdkInSchedule({ windows: [] }, new Date(), 'UTC')).toBe(true);
    expect(sdkInSchedule({ windows: [{ days: [1], start: '09:00', end: '09:00' }] }, new Date('2026-06-15T03:00:00Z'), 'UTC')).toBe(true); // all day Monday
  });
});
