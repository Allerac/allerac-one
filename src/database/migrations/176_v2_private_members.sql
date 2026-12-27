-- Migration 176: V2 Private Units — unit_invites, unit_member_audit, and session idle tracking.
-- Additive and idempotent; existing tables and public-mode flows are unchanged.

CREATE TABLE IF NOT EXISTS unit_invites (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash   CHAR(64) NOT NULL UNIQUE,
  email        TEXT NOT NULL,
  role         VARCHAR(8) NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  kind         VARCHAR(16) NOT NULL DEFAULT 'invite' CHECK (kind IN ('invite', 'password_reset')),
  user_id      UUID REFERENCES users(id) ON DELETE CASCADE,
  expires_at   TIMESTAMPTZ NOT NULL,
  accepted_at  TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  created_by   UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_unit_invites_email
  ON unit_invites (email);

CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_invites_open_email
  ON unit_invites (email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL AND kind = 'invite';

CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_invites_open_reset
  ON unit_invites (user_id)
  WHERE accepted_at IS NULL AND revoked_at IS NULL AND kind = 'password_reset';

CREATE TABLE IF NOT EXISTS unit_member_audit (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  target_id   UUID REFERENCES users(id) ON DELETE SET NULL,
  action      VARCHAR(32) NOT NULL,
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_unit_member_audit_at
  ON unit_member_audit (at DESC);

ALTER TABLE user_sessions
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
