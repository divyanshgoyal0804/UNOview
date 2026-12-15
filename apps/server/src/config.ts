import { z } from 'zod';
import { DEFAULT_ALLOWED_CIDRS, DEFAULT_DENIED_CIDRS } from '@unoview/device-sdk';

const csv = (fallback: string[]) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? fallback : v.split(',').map((s) => s.trim()).filter(Boolean)));

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DATABASE_URL: z.string().min(1),

  /** 32-byte key, base64. Generate: `openssl rand -base64 32`. */
  CREDENTIAL_ENCRYPTION_KEY: z.string().min(1),
  /** Optional previous key for rotation (decrypt only). */
  CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: z.string().optional(),

  SESSION_TTL_HOURS: z.coerce.number().positive().default(12),
  COOKIE_SECURE: bool(false),
  /** Comma-separated allowed browser origins for state-changing requests (CSRF defence). */
  ALLOWED_ORIGINS: csv([]),
  TRUST_PROXY: bool(false),

  /** Created on first start when the users table is empty. */
  BOOTSTRAP_ADMIN_USERNAME: z.string().optional(),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().optional(),

  DEVICE_ALLOWED_CIDRS: csv(DEFAULT_ALLOWED_CIDRS),
  DEVICE_DENIED_CIDRS: csv(DEFAULT_DENIED_CIDRS),
  DEVICE_DENIED_PORTS: csv([]).transform((l) => l.map(Number).filter((n) => Number.isInteger(n))),
  DEVICE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(8000),
  /** Background device health check interval; 0 disables. */
  HEALTH_CHECK_INTERVAL_SEC: z.coerce.number().int().min(0).max(3600).default(60),
  /** On-edge analytics: frames per second analysed per camera (the edge clamps to 1..5). */
  ANALYTICS_FPS: z.coerce.number().min(1).max(5).default(2),
  /** On-edge analytics: changed-pixel ratio above which the detector runs (otherwise every 5 s). */
  ANALYTICS_MOTION_THRESHOLD: z.coerce.number().min(0).max(1).default(0.01),
  /** Alerts older than this are deleted (their snapshots with them). */
  ALERT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  /** Heartbeat comment interval on GET /api/alerts/stream. */
  EDGE_LOG_RETENTION_HOURS: z.coerce.number().int().min(1).max(24 * 90).default(72),
  ALERT_STREAM_HEARTBEAT_MS: z.coerce.number().int().min(50).max(120_000).default(25_000),
  /** IANA time zone for rule schedules that do not name one. */
  SITE_TIMEZONE: z
    .string()
    .default('Asia/Kolkata')
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, 'must be an IANA time zone, e.g. Asia/Kolkata'),
  /** Web Push (VAPID). When unset, a key pair is generated once and stored (private half encrypted) in the database. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  /** Contact URI sent to push services (mailto: or https:). */
  VAPID_SUBJECT: z.string().regex(/^(mailto:|https:\/\/)/, 'must start with mailto: or https://').default('mailto:unoview-admin@example.com'),
  /** Allow GET /api/onvif/discover to run without auth. Never enable in production. */
  DISCOVERY_DEV_UNAUTHENTICATED: bool(false),

  /** MediaMTX control API and reader endpoints (internal network only). */
  MEDIAMTX_API_URL: z.string().url().default('http://127.0.0.1:9997'),
  MEDIAMTX_WEBRTC_URL: z.string().url().default('http://127.0.0.1:8889'),
  MEDIAMTX_HLS_URL: z.string().url().default('http://127.0.0.1:8888'),
  MEDIAMTX_API_USER: z.string().default('unoview'),
  MEDIAMTX_API_PASS: z.string().min(1),

  /** ICE servers handed to browsers (GET /api/media/ice-servers). TURN uses coturn `use-auth-secret` time-limited credentials. */
  WEBRTC_STUN_URLS: csv(['stun:stun.l.google.com:19302']),
  TURN_URLS: csv([]),
  TURN_SHARED_SECRET: z.string().min(1).optional(),

  /** RTSP proxy (replay + live passthrough). Must be reachable by MediaMTX only. */
  RTSP_PROXY_LISTEN_HOST: z.string().default('127.0.0.1'),
  RTSP_PROXY_PORT: z.coerce.number().int().min(0).max(65535).default(8555),
  RTSP_PROXY_ADVERTISE_HOST: z.string().default('127.0.0.1'),
  RTSP_PROXY_ALLOWED_CLIENTS: csv([]),

  /** Master switch for facial recognition. Organisations must additionally opt in. */
  WORKFORCE_FACE_RECOGNITION: bool(true),
  /** Separate key for face templates; defaults to CREDENTIAL_ENCRYPTION_KEY. */
  BIOMETRIC_ENCRYPTION_KEY: z.string().optional(),
  BIOMETRIC_ENCRYPTION_KEY_PREVIOUS: z.string().optional(),
  /** Optional e-mail delivery for daily summaries, e.g. smtps://user:pass@smtp.example.com:465 */
  SMTP_URL: z.string().optional(),
  SMTP_FROM: z.string().default('unoview@localhost'),

  /** Serve the built web UI from this directory (production single-origin deployment). */
  WEB_DIST_DIR: z.string().optional(),
});

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const cfg = parsed.data;
  if (cfg.NODE_ENV === 'production') {
    if (cfg.DISCOVERY_DEV_UNAUTHENTICATED) throw new Error('DISCOVERY_DEV_UNAUTHENTICATED must not be enabled in production');
    if (!cfg.COOKIE_SECURE) throw new Error('COOKIE_SECURE must be true in production (serve over HTTPS)');
  }
  return cfg;
}
