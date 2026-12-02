import { inSchedule, type AnalyticsRuleConfig, type EventKind, type NormPoint } from '@unoview/device-sdk';
import { crossedLine, pointInPolygon, sideOfLine } from './geometry.js';
import type { Track } from './tracker.js';

/** Loitering never fires sooner than this, whatever the rule's dwell says. */
export const MIN_LOITER_SEC = 30;

export interface Trigger {
  rule: AnalyticsRuleConfig;
  kind: EventKind;
  track: Track;
}

interface State {
  /** When the track entered the region (continuous presence). */
  inSince: number | null;
  fired: Set<EventKind>;
  lastSide: number;
  lastPoint: NormPoint | null;
}

const EDGE_KINDS: readonly EventKind[] = ['person', 'vehicle', 'intrusion', 'line_crossing', 'loitering'];

/**
 * Turns tracks into rule triggers for one camera.
 *
 *  - person / vehicle: an object of that type is present (inside the zone when the rule has one) for >= minDwellSec.
 *  - intrusion: inside the zone (whole frame without one) for >= minDwellSec (0 = immediately); fires on entry
 *    when the rule also asks for loitering, so the two do not both wait for the same dwell.
 *  - loitering: inside the zone for >= max(minDwellSec, 30) s.
 *  - line_crossing: the bottom-centre point crossed the line in the rule's direction.
 * Zone based triggers fire once per (rule, kind, track) and re-arm after the track left the zone; a line fires once
 * per (rule, track).
 */
export class RuleEvaluator {
  private rules: AnalyticsRuleConfig[] = [];
  private readonly states = new Map<string, State>();

  constructor(
    rules: readonly AnalyticsRuleConfig[],
    private timezone: string,
  ) {
    this.setRules(rules, timezone);
  }

  setRules(rules: readonly AnalyticsRuleConfig[], timezone: string): void {
    this.rules = [...rules];
    this.timezone = timezone;
    const ids = new Set(rules.map((r) => r.ruleId));
    for (const key of this.states.keys()) if (!ids.has(key.slice(0, key.indexOf('|')))) this.states.delete(key);
  }

  /** `tracks` = the active tracks of the tracker after this update (alive tracks that were not matched are left alone). */
  update(tracks: readonly Track[], frameW: number, frameH: number, at: number, alive: ReadonlySet<number>): Trigger[] {
    const now = new Date(at);
    const out: Trigger[] = [];
    for (const key of this.states.keys()) if (!alive.has(Number(key.slice(key.indexOf('|') + 1)))) this.states.delete(key);
    for (const rule of this.rules) {
      const kinds = rule.kinds.filter((k) => EDGE_KINDS.includes(k));
      if (!kinds.length) continue;
      const scheduled = inSchedule(rule.schedule, now, this.timezone);
      const types = rule.objectTypes.map((t) => t.toLowerCase());
      const zone = rule.geometry?.zone;
      const line = rule.geometry?.line;
      for (const track of tracks) {
        if (!track.seen) continue;
        if (types.length && !types.includes(track.objectType.toLowerCase())) continue;
        const p: NormPoint = [track.point[0] / frameW, track.point[1] / frameH];
        const key = `${rule.ruleId}|${track.id}`;
        let st = this.states.get(key);
        if (!st) this.states.set(key, (st = { inSince: null, fired: new Set(), lastSide: 0, lastPoint: null }));

        const inside = zone ? pointInPolygon(p, zone) : true;
        if (inside) st.inSince ??= at;
        else {
          st.inSince = null;
          st.fired.delete('intrusion'); // re-arm the zone kinds (a line crossing stays fired for this track)
          st.fired.delete('loitering');
          st.fired.delete('person');
          st.fired.delete('vehicle');
        }
        const dwell = st.inSince === null ? -1 : (at - st.inSince) / 1000;
        const fire = (kind: EventKind) => {
          if (!scheduled || st!.fired.has(kind)) return;
          st!.fired.add(kind);
          out.push({ rule, kind, track });
        };

        for (const kind of kinds) {
          if (kind === 'line_crossing') continue;
          if (dwell < 0) continue;
          if (kind === 'person' && track.objectType !== 'Human') continue;
          if (kind === 'vehicle' && track.objectType !== 'Vehicle') continue;
          if (kind === 'loitering') {
            if (dwell >= Math.max(rule.minDwellSec, MIN_LOITER_SEC)) fire(kind);
          } else if (kind === 'intrusion') {
            const need = kinds.includes('loitering') ? 0 : rule.minDwellSec;
            if (dwell >= need) fire(kind);
          } else if (dwell >= rule.minDwellSec) fire(kind);
        }

        if (kinds.includes('line_crossing') && line) {
          const side = sideOfLine(line.a, line.b, p);
          if (side !== 0) {
            if (st.lastSide !== 0 && st.lastPoint && !st.fired.has('line_crossing') && crossedLine(line.a, line.b, line.direction, st.lastPoint, st.lastSide, p, side)) {
              if (scheduled) {
                st.fired.add('line_crossing');
                out.push({ rule, kind: 'line_crossing', track });
              }
            }
            st.lastSide = side;
            st.lastPoint = p;
          }
        }
      }
    }
    return out;
  }
}
