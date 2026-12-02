-- A push subscription belongs to the sign-in that created it: when that session ends (logout, expiry purge,
-- user disabled, password reset, role change) the subscription is deleted with it.
DELETE FROM push_subscriptions;
ALTER TABLE push_subscriptions ADD COLUMN session_hash text NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE;
CREATE INDEX push_subscriptions_session ON push_subscriptions (session_hash);
