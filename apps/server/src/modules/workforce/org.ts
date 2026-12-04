/** Shared lookups: organisation, branches and their effective settings. */
import type { Queryable } from '../../db/db.js';
import { notFound } from '../../lib/errors.js';
import { resolveSettings, type Settings, type SettingsPatch } from './settings.js';

export interface BranchInfo {
  id: string;
  name: string;
  timezone: string;
  settings: Settings;
}

export interface OrgInfo {
  id: string;
  name: string;
  timezone: string;
  settings: Settings;
  branches: Map<string, BranchInfo>;
}

export async function loadOrg(db: Queryable, orgId: string): Promise<OrgInfo> {
  const org = (await db.query('SELECT id, name, timezone, settings FROM wf_organisations WHERE id = $1', [orgId])).rows[0];
  if (!org) throw notFound('organisation');
  const { rows } = await db.query('SELECT id, name, timezone, settings FROM wf_branches WHERE org_id = $1 ORDER BY name', [orgId]);
  const branches = new Map<string, BranchInfo>(
    rows.map((b) => [
      b.id as string,
      { id: b.id, name: b.name, timezone: b.timezone ?? org.timezone, settings: resolveSettings(org.settings as SettingsPatch, b.settings as SettingsPatch) },
    ]),
  );
  return { id: org.id, name: org.name, timezone: org.timezone, settings: resolveSettings(org.settings as SettingsPatch), branches };
}

export async function orgIds(db: Queryable): Promise<string[]> {
  return (await db.query('SELECT id FROM wf_organisations ORDER BY created_at')).rows.map((r) => r.id);
}

export const iso = (v: Date | string | null | undefined): string | null => (v ? new Date(v).toISOString() : null);

/** `YYYY-MM-DD` of a `date` column read as text (pg would otherwise shift it through the server's time zone). */
export const DATE_SQL = (col: string) => `to_char(${col}, 'YYYY-MM-DD')`;
