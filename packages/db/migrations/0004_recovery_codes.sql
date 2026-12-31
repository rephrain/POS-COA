-- Keyed hashes of unused recovery codes. A code is removed when it is used.
ALTER TABLE users ADD COLUMN recovery_code_hashes bytea[] NOT NULL DEFAULT '{}';

ALTER TABLE sessions
  -- Set when a recovery code was used. The session must then set up a new authenticator.
  ADD COLUMN recovered_at           timestamptz,
  -- A setup in progress. It replaces the user's current one only once a first code confirms it.
  ADD COLUMN pending_totp_secret    bytea,
  ADD COLUMN pending_recovery_codes bytea[];

-- Unconfirmed secrets now live on the session.
UPDATE users SET totp_secret = NULL WHERE totp_enabled_at IS NULL;
ALTER TABLE users ADD CHECK ((totp_secret IS NULL) = (totp_enabled_at IS NULL));
