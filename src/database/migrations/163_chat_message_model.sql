-- Migration 163: which model answered.
--
-- The server picks the chat model (Settings, the Domains page and the Unit's
-- default; see src/app/services/llm/chat-model-resolver.ts). Each assistant
-- reply records the model that wrote it, and whether that was the fallback
-- after the chosen model failed, so the chat can show it after a reload and a
-- move from a local to a cloud model stays visible.
--
-- Additive and idempotent. Older messages keep NULL (unknown).

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS model_id VARCHAR(200);
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS model_fallback BOOLEAN NOT NULL DEFAULT FALSE;
