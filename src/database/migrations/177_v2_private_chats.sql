-- Migration 177: V2 Private Units — conversation visibility, team AI lease, and message author metadata.
-- Additive and idempotent; visibility defaults to 'private' so V1/V1.1 conversations are unchanged.

ALTER TABLE chat_conversations
  ADD COLUMN IF NOT EXISTS visibility VARCHAR(8) NOT NULL DEFAULT 'private'
  CHECK (visibility IN ('private', 'team'));

ALTER TABLE chat_conversations
  ADD COLUMN IF NOT EXISTS ai_lease_until TIMESTAMPTZ;

ALTER TABLE chat_conversations
  ADD COLUMN IF NOT EXISTS ai_lease_token UUID;

CREATE INDEX IF NOT EXISTS idx_chat_conversations_team
  ON chat_conversations (updated_at DESC)
  WHERE visibility = 'team';

ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS author_user_id UUID REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS ai_invoked BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation_created
  ON chat_messages (conversation_id, created_at, id);
