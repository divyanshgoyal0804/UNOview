import { z } from 'zod';
import { EVENT_KINDS, type DeviceEvent } from '@unoview/device-sdk';

/** Validation of events arriving over the edge socket (untrusted input from the edge). */
export const deviceEventSchema = z.object({
  deviceKey: z.guid(),
  channel: z.number().int().min(1).max(4096).nullable(),
  code: z.string().min(1).max(64),
  kind: z.enum(EVENT_KINDS),
  action: z.enum(['start', 'stop', 'pulse']),
  at: z.string().max(40),
  source: z.enum(['device', 'analytics']),
  objectType: z.string().max(32).optional(),
  ruleId: z.guid().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  // <= 512 KB of JPEG as base64
  snapshotBase64: z.string().max(700_000).optional(),
});

export function parseDeviceEvent(input: unknown): DeviceEvent | null {
  const r = deviceEventSchema.safeParse(input);
  return r.success ? (r.data as DeviceEvent) : null;
}
