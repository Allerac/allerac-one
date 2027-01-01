-- Migration 168: V1 agent configuration drafts and releases (decision D5).
-- The Unit database is the source of truth for a managed agent's instructions.
-- One draft per domain with a revision number; immutable releases with one
-- active release per domain. Additive only. Used only when
-- ALLERAC_V1_RELEASES_ENABLED=true.

CREATE TABLE IF NOT EXISTS agent_config_drafts (
  domain_slug TEXT PRIMARY KEY REFERENCES domains(slug) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1,
  instructions TEXT NOT NULL DEFAULT '',
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_config_releases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_slug TEXT NOT NULL REFERENCES domains(slug) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  instructions TEXT NOT NULL,
  draft_revision INTEGER,
  idempotency_key TEXT,
  published_by UUID REFERENCES users(id) ON DELETE SET NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note TEXT,
  UNIQUE (domain_slug, version)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_config_releases_idempotency
  ON agent_config_releases(domain_slug, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_config_state (
  domain_slug TEXT PRIMARY KEY REFERENCES domains(slug) ON DELETE CASCADE,
  active_release_id UUID REFERENCES agent_config_releases(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_config_release_events (
  id BIGSERIAL PRIMARY KEY,
  domain_slug TEXT NOT NULL,
  release_id UUID REFERENCES agent_config_releases(id) ON DELETE SET NULL,
  action VARCHAR(16) NOT NULL CHECK (action IN ('publish', 'rollback', 'import')),
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS release_id UUID REFERENCES agent_config_releases(id) ON DELETE SET NULL;
