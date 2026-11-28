import type { MediaProfile } from '../../types.js';

export function asArray<T = any>(value: T | T[] | null | undefined): T[] {
  if (value === undefined || value === null || (value as unknown) === '') return [];
  return Array.isArray(value) ? value : [value];
}

export function str(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object' && value !== null && '_' in value) return String((value as { _: unknown })._).trim();
  return String(value).trim();
}

export function num(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export function toIso(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}

/**
 * Assign main/sub roles per video source: highest pixel count = main,
 * lowest = sub, others = other. Profiles without a source are grouped together.
 */
export function assignRoles(profiles: MediaProfile[]): MediaProfile[] {
  const groups = new Map<string, MediaProfile[]>();
  for (const p of profiles) {
    const key = p.videoSourceToken ?? '__none__';
    const list = groups.get(key) ?? [];
    list.push(p);
    groups.set(key, list);
  }
  const pixels = (p: MediaProfile) => (p.video?.width ?? 0) * (p.video?.height ?? 0);
  for (const list of groups.values()) {
    const withVideo = list.filter((p) => p.video);
    if (!withVideo.length) continue;
    const sorted = [...withVideo].sort((a, b) => pixels(b) - pixels(a));
    sorted.forEach((p, i) => {
      p.role = i === 0 ? 'main' : i === sorted.length - 1 ? 'sub' : 'other';
    });
  }
  return profiles;
}
