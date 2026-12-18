import type { WorkforceConfig } from '@unoview/device-sdk';
import { z } from 'zod';

const point = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);

const camera = z
  .object({
    cameraId: z.string().min(1).max(64),
    channel: z.number().int().min(1).max(4096),
    ref: z.object({
      key: z.string().min(1).max(128),
      adapterId: z.string().min(1).max(64),
      target: z.looseObject({ deviceServiceUrl: z.string().min(1).max(2048), credentials: z.object({ username: z.string(), password: z.string() }) }),
    }),
    profileToken: z.string().min(1).max(256),
    mode: z.enum(['entry', 'exit', 'bidirectional', 'monitoring', 'inner']),
    line: z.object({ a: point, b: point, inDirection: z.enum(['a_to_b', 'b_to_a']) }).nullable(),
    fps: z.number().min(1).max(5),
    frameWidth: z.number().int().min(320).max(1920),
    cooldownSec: z.number().min(0).max(3600),
    minPersonScore: z.number().min(0).max(1),
  })
  .refine((c) => c.mode === 'monitoring' || c.mode === 'inner' || c.line !== null, { path: ['line'] });

const schema = z.object({
  cameras: z.array(camera).max(64),
  face: z
    .object({
      model: z.string().max(64),
      acceptThreshold: z.number().min(0).max(1),
      reviewThreshold: z.number().min(0).max(1),
      margin: z.number().min(0).max(1),
      minVotes: z.number().int().min(1).max(10),
      minFacePx: z.number().min(16).max(1000),
      minSharpness: z.number().min(0),
      templates: z.array(z.object({ employeeId: z.string().min(1).max(64), vector: z.string().min(16).max(4096) })).max(6000),
      samples: z.array(z.object({ employeeId: z.string().min(1).max(64), vector: z.string().min(16).max(4096) })).max(20000).optional(),
    })
    .nullable(),
  capture: z.object({ maxShots: z.number().int().min(1).max(10), matchedShots: z.number().int().min(0).max(5).optional() }).nullable().optional(),
});

/** Validate the untrusted config from central. Errors name fields only, never values. */
export function parseWorkforceConfig(input: unknown): WorkforceConfig {
  const r = schema.safeParse(input);
  if (!r.success) {
    const where = r.error.issues.slice(0, 3).map((i) => i.path.join('.') || '(root)').join(', ');
    throw new Error(`invalid workforce config at ${where}`);
  }
  return r.data as unknown as WorkforceConfig;
}
