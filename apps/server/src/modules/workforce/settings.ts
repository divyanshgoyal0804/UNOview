import { z } from 'zod';

/** Face embedding models the edge can run. Fingerprints of different models cannot be compared. */
export const FACE_MODELS = ['sface-2021dec', 'auraface-v1'] as const;
export type FaceModel = (typeof FACE_MODELS)[number];

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM (00:00-23:59)');
const days = z.number().int().min(1).max(3650);

export const ALERT_TYPES = [
  'lateArrival',
  'missingCheckout',
  'unknownVisitor',
  'visitorOverstay',
  'restrictedZone',
  'occupancyLimit',
  'offHoursEntry',
  'cameraOffline',
  'edgeOffline',
  'aiFailure',
  'processingFailure',
] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

/** Every field is optional here: organisations and branches store only their overrides. */
export const settingsPatchSchema = z
  .object({
    faceRecognition: z.boolean(),
    /** Organisation-wide: changing it recomputes the stored camera fingerprints in the background. */
    faceModel: z.enum(FACE_MODELS),
    auraReviewThreshold: z.number().min(0.2).max(0.9),
    auraMargin: z.number().min(0).max(0.3),
    auraMinVotes: z.number().int().min(1).max(10),
    captureUnknownFaces: z.boolean(),
    unknownFaceShots: z.number().int().min(5).max(10),
    appearanceLinking: z.boolean(),
    appearanceThreshold: z.number().min(0.7).max(0.99),
    consentVersion: z.string().trim().min(1).max(32),
    consentText: z.string().trim().min(20).max(5000),
    acceptThreshold: z.number().min(0.3).max(0.9),
    reviewThreshold: z.number().min(0.2).max(0.9),
    matchMargin: z.number().min(0).max(0.3),
    minVotes: z.number().int().min(1).max(10),
    minFacePx: z.number().int().min(32).max(400),
    minSharpness: z.number().min(0).max(2000),
    duplicateWindowSec: z.number().int().min(0).max(3600),
    maxPresenceHours: z.number().int().min(1).max(48),
    requireCleanEvidence: z.boolean(),
    occupancyResetTime: hhmm,
    occupancyLimit: z.number().int().min(1).max(1_000_000).nullable(),
    businessHours: z.object({ start: hhmm, end: hhmm }),
    visitorApprovalRequired: z.boolean(),
    summaryTime: hhmm.nullable(),
    summaryEmails: z.array(z.email()).max(50),
    alerts: z.partialRecord(z.enum(ALERT_TYPES), z.boolean()),
    retention: z.object({ eventsDays: days, unidentifiedDays: days, facesDays: z.number().int().min(1).max(90), visitorDays: days, reportsDays: days, notificationsDays: days }).partial(),
  })
  .partial()
  .strict();
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

export const DEFAULT_SETTINGS = {
  /** Explicit opt-in: attendance, visitors and counting work without it. */
  faceRecognition: false,
  // Provisional review settings only. No AuraFace score authorises automatic decisions.
  auraReviewThreshold: 0.4,
  auraMargin: 0.08,
  auraMinVotes: 2,
  faceModel: 'sface-2021dec' as FaceModel,
  /** Opt-in, needs faceRecognition: keep face crops of people who are not identified, for review. */
  captureUnknownFaces: false,
  unknownFaceShots: 6,
  /** Needs faceRecognition: attribute faceless crossings to people recognised by face the same day with matching clothing. */
  appearanceLinking: true,
  appearanceThreshold: 0.9,
  consentVersion: '2026-01',
  consentText:
    'I agree that my employer may create a numerical face template from photographs of me and use it, on equipment at the workplace, to record my entry and exit for attendance. The photographs used for enrollment are not kept. I can decline or withdraw at any time without penalty and use manual attendance instead; withdrawal deletes the template.',
  acceptThreshold: 0.45,
  reviewThreshold: 0.363,
  matchMargin: 0.05,
  minVotes: 2,
  minFacePx: 60,
  minSharpness: 40,
  duplicateWindowSec: 60,
  maxPresenceHours: 16,
  requireCleanEvidence: true,
  occupancyResetTime: '03:00',
  occupancyLimit: null as number | null,
  businessHours: { start: '06:00', end: '22:00' },
  visitorApprovalRequired: false,
  summaryTime: '20:00' as string | null,
  summaryEmails: [] as string[],
  alerts: {
    lateArrival: false,
    missingCheckout: true,
    unknownVisitor: false,
    visitorOverstay: true,
    restrictedZone: true,
    occupancyLimit: true,
    offHoursEntry: false,
    cameraOffline: true,
    edgeOffline: true,
    aiFailure: true,
    processingFailure: true,
  } as Record<AlertType, boolean>,
  retention: { eventsDays: 365, unidentifiedDays: 30, facesDays: 7, visitorDays: 180, reportsDays: 730, notificationsDays: 90 },
};
export type Settings = typeof DEFAULT_SETTINGS;

/** defaults <- organisation <- branch. Nested objects merge key by key. */
export function resolveSettings(...layers: (SettingsPatch | null | undefined)[]): Settings {
  const out: Settings = structuredClone(DEFAULT_SETTINGS);
  for (const layer of layers) {
    if (!layer) continue;
    const { alerts, retention, ...rest } = layer;
    Object.assign(out, rest);
    if (alerts) Object.assign(out.alerts, alerts);
    if (retention) Object.assign(out.retention, retention);
  }
  out.faceModel = layers[0]?.faceModel ?? DEFAULT_SETTINGS.faceModel;
  return out;
}
