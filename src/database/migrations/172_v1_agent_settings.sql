-- Migration 172: V1 agent pause state and Configure tools/rules settings
-- (decisions D5 and spec section 4). Additive only.
-- Pause state is outside release rollback: a rollback never unpauses an agent.

CREATE TABLE IF NOT EXISTS agent_pause_state (
  domain_slug TEXT PRIMARY KEY REFERENCES domains(slug) ON DELETE CASCADE,
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  custom_message TEXT,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_v1_config (
  domain_slug TEXT PRIMARY KEY REFERENCES domains(slug) ON DELETE CASCADE,
  tools_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
