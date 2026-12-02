import { z } from 'zod';
import { EVENT_KINDS, type AnalyticsConfig } from '@unoview/device-sdk';

const point = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);
const tz = z.string().min(1).max(64).refine((v) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v });
    return true;
  } catch {
    return false;
  }
});
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

const rule = z.object({
  ruleId: z.string().min(1).max(64),
  kinds: z.array(z.enum(EVENT_KINDS)).max(EVENT_KINDS.length),
  objectTypes: z.array(z.string().max(32)).max(8),
  geometry: z
    .object({
      zone: z.array(point).min(3).max(32).optional(),
      line: z.object({ a: point, b: point, direction: z.enum(['any', 'a_to_b', 'b_to_a']) }).optional(),
    })
    .nullable(),
  minDwellSec: z.number().int().min(0).max(86_400),
  schedule: z.object({
    timezone: tz.optional(),
    windows: z.array(z.object({ days: z.array(z.number().int().min(0).max(6)).max(7), start: hhmm, end: hhmm })).max(28),
  }),
});

const camera = z.object({
  cameraId: z.string().min(1).max(64),
  channel: z.number().int().min(1).max(4096),
  ref: z.object({
    key: z.string().min(1).max(128),
    adapterId: z.string().min(1).max(64),
    target: z.looseObject({
      deviceServiceUrl: z.string().min(1).max(2048),
      credentials: z.object({ username: z.string(), password: z.string() }),
    }),
  }),
  profileToken: z.string().min(1).max(256),
  rules: z.array(rule).min(1).max(64),
});

export const analyticsConfigSchema = z.object({
  cameras: z.array(camera).max(64),
  fps: z.number().min(0.5).max(60),
  motionThreshold: z.number().min(0).max(1),
  timezone: tz,
});

/** Validate an untrusted config from central. Throws a ZodError whose message names fields only, never values. */
export function parseAnalyticsConfig(input: unknown): AnalyticsConfig {
  const r = analyticsConfigSchema.safeParse(input);
  if (!r.success) {
    const where = r.error.issues.slice(0, 3).map((i) => i.path.join('.') || '(root)').join(', ');
    throw new Error(`invalid analytics config at ${where}`);
  }
  return r.data as unknown as AnalyticsConfig;
}
