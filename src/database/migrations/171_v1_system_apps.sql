-- Migration 171: V1 system apps tables (Spend reconciliation adjustments,
-- server-wide optional integration toggles). Additive only. Used only when
-- ALLERAC_V1_SYSTEM_APPS_ENABLED=true.

-- Decision 11: recorded spend in tokens_usage is never overwritten;
-- reconciliation corrections are separate adjustment rows.
CREATE TABLE IF NOT EXISTS spend_reconciliation_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  period_month VARCHAR(7) NOT NULL,
  provider TEXT NOT NULL,
  domain_slug TEXT,
  recorded_usd NUMERIC(12, 6) NOT NULL,
  billed_usd NUMERIC(12, 6) NOT NULL,
  adjustment_usd NUMERIC(12, 6) NOT NULL,
  note TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_spend_reconciliation_month
  ON spend_reconciliation_adjustments(period_month DESC, created_at DESC);

-- Server-wide enable/disable state for optional integrations.
-- Recommended integrations (web search, email) are always available; optional
-- integrations default to disabled until enabled here.
CREATE TABLE IF NOT EXISTS v1_server_integrations (
  provider TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
