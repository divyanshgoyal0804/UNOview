-- Web Push (spec section E): server settings, per-device subscriptions, per-user notification preferences.

-- Small key/value store for server-generated secrets (VAPID key pair). Secret values are encrypted by the application.
CREATE TABLE system_settings (
  key        text PRIMARY KEY,
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE push_subscriptions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint     text NOT NULL UNIQUE,
  p256dh       text NOT NULL,
  auth         text NOT NULL,
  -- Human readable device name derived from the User-Agent ("Chrome on Android").
  label        text NOT NULL DEFAULT 'Browser',
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  last_error   text
);
CREATE INDEX push_subscriptions_user ON push_subscriptions (user_id);

CREATE TABLE notification_settings (
  user_id      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled      boolean NOT NULL DEFAULT true,
  min_severity text NOT NULL DEFAULT 'warning' CHECK (min_severity IN ('info', 'warning', 'critical')),
  -- NULL = every site / camera the user may watch.
  site_ids     uuid[],
  camera_ids   uuid[],
  -- Quiet hours as local wall-clock times in `timezone` (NULL timezone = the server default). Both NULL = off.
  quiet_start  text,
  quiet_end    text,
  timezone     text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
