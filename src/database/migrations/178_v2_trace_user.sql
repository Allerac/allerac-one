-- Migration 178: V2 Private Units — user attribution on message_traces and user usage index.
-- Additive and idempotent.

ALTER TABLE message_traces
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_message_traces_user_created
  ON message_traces (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tokens_usage_user_timestamp
  ON tokens_usage (user_id, timestamp DESC)
  WHERE user_id IS NOT NULL;
