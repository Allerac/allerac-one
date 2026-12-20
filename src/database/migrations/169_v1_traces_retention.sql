-- Migration 169: V1 message traces, answer flags and retention jobs (decision D8).
-- Traces are stored per assistant message in one format shared by Test and
-- Monitor. Flags mark bad answers and can be sent to the improvement chat.
-- Additive only. Used only when ALLERAC_V1_TRACES_ENABLED=true.

CREATE TABLE IF NOT EXISTS message_traces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID REFERENCES chat_messages(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES chat_conversations(id) ON DELETE CASCADE,
  domain_slug TEXT,
  request_id TEXT,
  release_id UUID,
  preview BOOLEAN NOT NULL DEFAULT FALSE,
  mode VARCHAR(16),
  model TEXT,
  provider TEXT,
  model_attempts JSONB NOT NULL DEFAULT '[]'::jsonb,
  tool_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  duration_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  cost_usd NUMERIC(12, 6),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_message_traces_conversation ON message_traces(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_message_traces_message ON message_traces(message_id);

CREATE TABLE IF NOT EXISTS message_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID REFERENCES chat_messages(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES chat_conversations(id) ON DELETE CASCADE,
  domain_slug TEXT,
  note TEXT,
  answer_excerpt TEXT,
  flagged_by UUID REFERENCES users(id) ON DELETE SET NULL,
  sent_to_improvement_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_message_flags_message ON message_flags(message_id);

-- One row per persisted maintenance job; keeps daily jobs restart-safe and idempotent.
CREATE TABLE IF NOT EXISTS v1_maintenance_jobs (
  name TEXT PRIMARY KEY,
  last_started_at TIMESTAMPTZ,
  last_finished_at TIMESTAMPTZ,
  last_status VARCHAR(16),
  last_detail JSONB,
  runs INTEGER NOT NULL DEFAULT 0
);
