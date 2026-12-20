-- Migration 166: per-key attribution for V1 (decision D7).
-- Adds api_key_id to conversations and usage, and a usage source so Test spend
-- can be tagged separately. All columns are nullable or defaulted, so existing
-- rows and existing writers keep working unchanged. Attribution follows the key
-- that sent each message: chat_messages.api_key_id records it per message, and
-- tokens_usage.api_key_id records it per provider call.

ALTER TABLE chat_conversations
  ADD COLUMN IF NOT EXISTS api_key_id UUID REFERENCES control_api_keys(id) ON DELETE SET NULL;

ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS api_key_id UUID REFERENCES control_api_keys(id) ON DELETE SET NULL;

ALTER TABLE tokens_usage
  ADD COLUMN IF NOT EXISTS api_key_id UUID REFERENCES control_api_keys(id) ON DELETE SET NULL;

-- 'public' for public API traffic, 'test' for admin Test tab traffic (later slice).
ALTER TABLE tokens_usage
  ADD COLUMN IF NOT EXISTS usage_source TEXT;

CREATE INDEX IF NOT EXISTS idx_chat_conversations_api_key
  ON chat_conversations(api_key_id) WHERE api_key_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_messages_api_key
  ON chat_messages(api_key_id) WHERE api_key_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tokens_usage_api_key_timestamp
  ON tokens_usage(api_key_id, timestamp DESC) WHERE api_key_id IS NOT NULL;

-- Per-key usage rows for public keys reuse control_api_key_usage (migration 142),
-- whose principal_id is already nullable.
CREATE INDEX IF NOT EXISTS idx_control_api_key_usage_key_at
  ON control_api_key_usage(key_id, at DESC);
