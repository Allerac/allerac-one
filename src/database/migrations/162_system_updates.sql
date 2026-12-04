-- Migration 162: update history.
--
-- update.sh records one row per update of this install, successful or not:
-- when it ran, from which commit to which, how it was started, and the changes
-- it brought (the first-parent commits of from..to, with the PR number when
-- there is one). The System tab lists the latest rows to admins.
-- See scripts/lib/update-history.sh.
--
-- Additive and idempotent. Nothing existing is rewritten.

CREATE TABLE IF NOT EXISTS system_updates (
  id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  from_commit VARCHAR(64),
  to_commit VARCHAR(64),
  status VARCHAR(16) NOT NULL CHECK (status IN ('succeeded', 'failed')),
  -- The update.sh phase that failed (e.g. "image build"); NULL on success.
  failed_stage VARCHAR(64),
  release VARCHAR(100),
  -- File name of the pre-update backup, for a rollback.
  backup_file VARCHAR(255),
  -- manual | nightly | webhook | ... (ALLERAC_UPDATE_TRIGGER)
  triggered_by VARCHAR(32),
  -- [{ "sha": "9fcfcd8", "pr": 136, "title": "..." }], newest first.
  changes JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_system_updates_recent
  ON system_updates (finished_at DESC);
