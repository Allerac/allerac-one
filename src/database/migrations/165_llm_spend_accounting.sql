-- Migration 165: LLM spend accounting.
--
-- Every LLM call now records what it was for (purpose), which domain it
-- served, cache and reasoning tokens, whether the token counts are estimates,
-- and how the cost was priced (see src/app/services/llm/usage.ts).
--
-- Prices come from the @pydantic/genai-prices catalog bundled with the app.
-- A model_pricing row only overrides the catalog when an admin saved it from
-- the Metrics tab (manual_override). The rows seeded by earlier migrations were
-- never read by the cost calculation, so they start as not overriding.
--
-- Domains can cap their cloud spend per rolling 24 hours and per calendar
-- month, next to the existing daily request cap.
--
-- Additive and idempotent. Older tokens_usage rows keep NULL purpose/domain.

ALTER TABLE tokens_usage ADD COLUMN IF NOT EXISTS purpose TEXT;
ALTER TABLE tokens_usage ADD COLUMN IF NOT EXISTS domain_slug TEXT;
ALTER TABLE tokens_usage ADD COLUMN IF NOT EXISTS cache_read_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tokens_usage ADD COLUMN IF NOT EXISTS cache_write_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tokens_usage ADD COLUMN IF NOT EXISTS reasoning_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tokens_usage ADD COLUMN IF NOT EXISTS usage_estimated BOOLEAN NOT NULL DEFAULT FALSE;
-- priced | unpriced | free. NULL on rows written before this migration.
ALTER TABLE tokens_usage ADD COLUMN IF NOT EXISTS cost_status TEXT;

CREATE INDEX IF NOT EXISTS idx_tokens_usage_domain_timestamp
  ON tokens_usage (domain_slug, timestamp DESC)
  WHERE domain_slug IS NOT NULL;

ALTER TABLE model_pricing ADD COLUMN IF NOT EXISTS manual_override BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE domain_rate_limit_settings ADD COLUMN IF NOT EXISTS daily_spend_usd NUMERIC(10, 2);
ALTER TABLE domain_rate_limit_settings ADD COLUMN IF NOT EXISTS monthly_spend_usd NUMERIC(10, 2);
