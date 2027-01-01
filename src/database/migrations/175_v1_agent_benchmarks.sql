-- Migration 175: Per-agent Monitor Benchmark (spec section 4.7).
-- Admin-defined reference questions executed against draft or published releases
-- to compare quality, cost, and latency across prompt or model changes. Additive only.

CREATE TABLE IF NOT EXISTS agent_benchmark_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_slug TEXT NOT NULL,
  question TEXT NOT NULL,
  expected_notes TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_benchmark_questions_domain
  ON agent_benchmark_questions(domain_slug, created_at ASC);

CREATE TABLE IF NOT EXISTS agent_benchmark_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_slug TEXT NOT NULL,
  mode VARCHAR(16) NOT NULL CHECK (mode IN ('draft', 'published')),
  release_id UUID REFERENCES agent_config_releases(id) ON DELETE SET NULL,
  release_version INTEGER,
  model_id TEXT,
  total_questions INTEGER NOT NULL DEFAULT 0,
  avg_duration_ms INTEGER,
  total_cost_usd NUMERIC(12,6) NOT NULL DEFAULT 0,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_benchmark_runs_domain
  ON agent_benchmark_runs(domain_slug, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_benchmark_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_benchmark_runs(id) ON DELETE CASCADE,
  question_id UUID REFERENCES agent_benchmark_questions(id) ON DELETE SET NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  duration_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  cost_usd NUMERIC(12,6),
  rating SMALLINT CHECK (rating IN (-1, 0, 1)),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_benchmark_results_run
  ON agent_benchmark_results(run_id, created_at ASC);
