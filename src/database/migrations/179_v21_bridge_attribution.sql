-- Migration 179: V2.1 Control Plane Bridge Batch 3 — dual-admin attribution columns.
-- Additive and idempotent. Records whether a draft, release, rollback, or pause
-- change originated locally or via the Control Plane Bridge, along with the
-- server-derived actor reference (e.g. control-plane:admin@example.com).

ALTER TABLE agent_config_drafts
  ADD COLUMN IF NOT EXISTS changed_via TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS actor_ref TEXT;

ALTER TABLE agent_config_releases
  ADD COLUMN IF NOT EXISTS changed_via TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS actor_ref TEXT;

ALTER TABLE agent_config_release_events
  ADD COLUMN IF NOT EXISTS changed_via TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS actor_ref TEXT;

ALTER TABLE agent_pause_state
  ADD COLUMN IF NOT EXISTS changed_via TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS actor_ref TEXT;
