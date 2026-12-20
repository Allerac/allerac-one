-- Migration 173: Versioned tools, rules, and model settings on agent drafts and releases
-- (decision D6). Additive only. Used only when ALLERAC_V1_RELEASES_ENABLED=true.

ALTER TABLE agent_config_drafts
  ADD COLUMN IF NOT EXISTS tools_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS model_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE agent_config_releases
  ADD COLUMN IF NOT EXISTS tools_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS model_json JSONB NOT NULL DEFAULT '{}'::jsonb;
