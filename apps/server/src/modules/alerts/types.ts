import { z } from 'zod';
import { EVENT_KINDS } from '@unoview/device-sdk';

export const SEVERITIES = ['info', 'warning', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const ALERT_STATUSES = ['new', 'acknowledged', 'resolved'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM (00:00-23:59)');

export const ianaTimezone = z.string().max(64).refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'must be an IANA time zone, e.g. Asia/Kolkata');

/** A window may cross midnight (start > end): it then belongs to the day it starts on. start == end means all day. */
export const scheduleSchema = z.object({
  timezone: ianaTimezone.optional(),
  windows: z
    .array(z.object({ days: z.array(z.number().int().min(0).max(6)).min(1).max(7), start: hhmm, end: hhmm }))
    .max(28)
    .default([]),
});
export type Schedule = z.infer<typeof scheduleSchema>;

const point = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);
/** Analytics geometry in normalized 0..1 image coordinates (evaluated on the edge, Task 6). */
export const geometrySchema = z
  .object({
    zone: z.array(point).min(3).max(32).optional(),
    line: z.object({ a: point, b: point, direction: z.enum(['any', 'a_to_b', 'b_to_a']).default('any') }).optional(),
  })
  .nullable();
export type Geometry = z.infer<typeof geometrySchema>;

export const ruleFields = {
  name: z.string().trim().min(1).max(128),
  enabled: z.boolean(),
  source: z.enum(['device', 'analytics']),
  cameraIds: z.array(z.guid()).max(512).nullable(),
  eventKinds: z.array(z.enum(EVENT_KINDS)).min(1).max(EVENT_KINDS.length),
  objectTypes: z.array(z.string().trim().min(1).max(32)).max(8),
  geometry: geometrySchema,
  minDwellSec: z.number().int().min(0).max(86_400),
  schedule: scheduleSchema,
  severity: z.enum(SEVERITIES),
  cooldownSec: z.number().int().min(0).max(86_400),
  notify: z.boolean(),
};

export const ruleCreateSchema = z.object({
  name: ruleFields.name,
  enabled: ruleFields.enabled.default(true),
  source: ruleFields.source.default('device'),
  cameraIds: ruleFields.cameraIds.default(null),
  eventKinds: ruleFields.eventKinds,
  objectTypes: ruleFields.objectTypes.default([]),
  geometry: ruleFields.geometry.default(null),
  minDwellSec: ruleFields.minDwellSec.default(0),
  schedule: ruleFields.schedule.default({ windows: [] }),
  severity: ruleFields.severity.default('warning'),
  cooldownSec: ruleFields.cooldownSec.default(120),
  notify: ruleFields.notify.default(true),
});
export const rulePatchSchema = z.object(ruleFields).partial();
export type RuleInput = z.infer<typeof ruleCreateSchema>;

export interface AlertRule extends RuleInput {
  id: string;
  siteId: string;
}

/** An event after the server resolved which camera/site it belongs to. */
export interface EngineEvent {
  siteId: string;
  /** null for device-level events or when no camera maps to the channel. */
  cameraId: string | null;
  source: 'device' | 'analytics';
  kind: (typeof EVENT_KINDS)[number];
  action: 'start' | 'stop' | 'pulse';
  objectType?: string | undefined;
  /** Analytics events: only this rule may match. */
  ruleId?: string | undefined;
}
