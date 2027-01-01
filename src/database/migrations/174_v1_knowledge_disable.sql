-- Migration 174: Allow disabling a knowledge source per revision without deleting it.
-- Deletion (tombstone) always wins over disable/enable and rollback. Additive only.

ALTER TABLE knowledge_revision_items
  ADD COLUMN IF NOT EXISTS disabled BOOLEAN NOT NULL DEFAULT FALSE;
