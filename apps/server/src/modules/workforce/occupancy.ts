/**
 * Pure occupancy replay. The head count is entries minus exits; identified people are a labelled subset of it.
 * When someone identified leaves without being recognised, the count stays right and `unattributedExits`
 * says that the list of names is now optimistic. We never guess who left.
 */

export type PersonType = 'employee' | 'visitor' | 'contractor' | 'unknown';

export interface OccupancyEvent {
  at: Date;
  direction: 'in' | 'out' | 'seen';
  boundary: 'premises' | 'internal';
  /** Zone on the "in" side / on the "out" side of the line. */
  locationId: string | null;
  fromLocationId: string | null;
  personType: PersonType;
  /** Stable key for a verified identity (`e:<id>`, `v:<id>`), else null. */
  personKey: string | null;
  /** false = recorded by a person (reception check-in/out), not a camera. */
  camera: boolean;
}

export interface OccupancyInput {
  events: OccupancyEvent[];
  corrections: { at: Date; unknownCount: number }[];
  /** Daily instants at which the unidentified count is cleared. */
  resets: Date[];
  now: Date;
  /** Entries, exits and the peak are counted from here (start of today). */
  countSince: Date;
  maxPresenceHours: number;
  sampleAt?: Date[];
}

export interface OccupancyResult {
  total: number;
  employees: number;
  visitors: number;
  contractors: number;
  unknown: number;
  unattributedExits: number;
  entries: number;
  exits: number;
  peak: number;
  peakAt: Date | null;
  byLocation: Record<string, number>;
  /** Verified people currently inside. */
  people: { key: string; type: PersonType; locationId: string | null; since: Date }[];
  series: { at: Date; total: number }[];
}

const PAIR_WINDOW_MS = 10 * 60_000;

/**
 * A reception check-in and the entry camera see the same person. Each manual premises record absorbs the
 * nearest unidentified camera crossing in the same direction, so they count once.
 */
function absorb(events: OccupancyEvent[]): OccupancyEvent[] {
  const dropped = new Set<OccupancyEvent>();
  for (const m of events) {
    if (m.camera || !m.personKey || m.boundary !== 'premises') continue;
    let best: OccupancyEvent | null = null;
    for (const c of events) {
      if (!c.camera || c.personKey || dropped.has(c) || c.direction !== m.direction || c.boundary !== 'premises') continue;
      const gap = Math.abs(c.at.getTime() - m.at.getTime());
      if (gap <= PAIR_WINDOW_MS && (!best || gap < Math.abs(best.at.getTime() - m.at.getTime()))) best = c;
    }
    if (best) dropped.add(best);
  }
  return events.filter((e) => !dropped.has(e));
}

export function replayOccupancy(input: OccupancyInput): OccupancyResult {
  const people = new Map<string, { type: PersonType; locationId: string | null; since: Date }>();
  /** Net unidentified head count; negative = identified people left unrecognised. */
  let anon = 0;
  const zones = new Map<string, number>(); // unidentified people per zone
  const zoneAdd = (id: string | null, n: number) => {
    if (!id) return;
    const next = (zones.get(id) ?? 0) + n;
    if (next > 0) zones.set(id, next);
    else zones.delete(id);
  };
  const total = () => Math.max(0, people.size + anon);
  const expire = (now: Date) => {
    for (const [key, p] of people) if (now.getTime() - p.since.getTime() > input.maxPresenceHours * 3600_000) people.delete(key);
    anon = Math.max(anon, -people.size);
  };

  let entries = 0;
  let exits = 0;
  let peak = 0;
  let peakAt: Date | null = null;
  const note = (at: Date) => {
    if (at >= input.countSince && total() > peak) {
      peak = total();
      peakAt = at;
    }
  };

  type Step = { at: Date; order: number; run: () => void };
  const steps: Step[] = [];
  for (const at of input.resets) {
    steps.push({ at, order: 0, run: () => ((anon = 0), zones.clear()) });
  }
  for (const c of input.corrections) {
    steps.push({ at: c.at, order: 2, run: () => ((anon = c.unknownCount), zones.clear()) });
  }
  for (const e of absorb(input.events)) {
    if (e.direction === 'seen') continue;
    steps.push({
      at: e.at,
      order: 1,
      run: () => {
        expire(e.at);
        const entering = e.direction === 'in';
        const to = entering ? e.locationId : e.fromLocationId;
        const from = entering ? e.fromLocationId : e.locationId;
        const known = e.personKey ? people.get(e.personKey) : undefined;
        if (e.boundary === 'internal') {
          if (known) known.locationId = to;
          else if (!e.personKey) {
            zoneAdd(from, -1);
            zoneAdd(to, 1);
          }
          return;
        }
        if (e.at >= input.countSince) {
          if (entering) entries++;
          else exits++;
        }
        if (entering) {
          if (e.personKey) {
            // Re-entry of someone still listed inside: their exit went unrecognised.
            if (known && anon < 0) anon++;
            people.set(e.personKey, { type: e.personType, locationId: to, since: e.at });
          } else {
            anon++;
            zoneAdd(to, 1);
          }
        } else if (known) {
          people.delete(e.personKey!);
          anon = Math.max(anon, -people.size);
        } else if (anon + people.size > 0) {
          anon--;
          zoneAdd(from, -1);
        }
        note(e.at);
      },
    });
  }
  steps.sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);

  const samples = [...(input.sampleAt ?? [])].sort((a, b) => a.getTime() - b.getTime());
  const series: OccupancyResult['series'] = [];
  let i = 0;
  for (const step of steps) {
    while (i < samples.length && samples[i]! < step.at) {
      expire(samples[i]!);
      series.push({ at: samples[i]!, total: total() });
      i++;
    }
    if (step.at <= input.now) step.run();
  }
  for (; i < samples.length; i++) {
    expire(samples[i]!);
    series.push({ at: samples[i]!, total: total() });
  }
  expire(input.now);

  const list = [...people].map(([key, p]) => ({ key, ...p }));
  const count = (t: PersonType) => list.filter((p) => p.type === t).length;
  const byLocation: Record<string, number> = Object.fromEntries(zones);
  for (const p of list) if (p.locationId) byLocation[p.locationId] = (byLocation[p.locationId] ?? 0) + 1;

  return {
    total: total(),
    employees: count('employee'),
    visitors: count('visitor'),
    contractors: count('contractor'),
    unknown: Math.max(0, anon),
    unattributedExits: Math.max(0, -anon),
    entries,
    exits,
    peak,
    peakAt,
    byLocation,
    people: list,
    series,
  };
}
