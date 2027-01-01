-- Migration 170: V1 knowledge revisions, tombstones and local re-index jobs
-- (decisions D3.2 and D5). Additive only. Used only when
-- ALLERAC_V1_KNOWLEDGE_ENABLED=true.
--
-- A knowledge revision lists the document versions an agent can search.
-- Document versions keep their own chunks, so a crawler update or a new upload
-- can live in the draft revision while the published revision keeps the old
-- content. Live document_chunks are never changed by these tables.

CREATE TABLE IF NOT EXISTS knowledge_document_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  domain_slug TEXT,
  content_hash TEXT,
  filename TEXT,
  source TEXT NOT NULL DEFAULT 'snapshot' CHECK (source IN ('snapshot', 'upload', 'crawler', 'note')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_document_versions_document
  ON knowledge_document_versions(document_id, created_at);

CREATE TABLE IF NOT EXISTS knowledge_document_version_chunks (
  version_id UUID NOT NULL REFERENCES knowledge_document_versions(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding vector(768),
  token_count INTEGER,
  metadata JSONB,
  PRIMARY KEY (version_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS knowledge_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_slug TEXT NOT NULL REFERENCES domains(slug) ON DELETE CASCADE,
  status VARCHAR(16) NOT NULL DEFAULT 'ready' CHECK (status IN ('building', 'ready', 'error')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_revisions_domain ON knowledge_revisions(domain_slug, created_at);

CREATE TABLE IF NOT EXISTS knowledge_revision_items (
  revision_id UUID NOT NULL REFERENCES knowledge_revisions(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id UUID NOT NULL REFERENCES knowledge_document_versions(id) ON DELETE CASCADE,
  PRIMARY KEY (revision_id, document_id)
);

-- One knowledge state per managed domain: the draft revision.
CREATE TABLE IF NOT EXISTS agent_knowledge_state (
  domain_slug TEXT PRIMARY KEY REFERENCES domains(slug) ON DELETE CASCADE,
  draft_revision_id UUID REFERENCES knowledge_revisions(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE agent_config_releases
  ADD COLUMN IF NOT EXISTS knowledge_revision_id UUID REFERENCES knowledge_revisions(id) ON DELETE SET NULL;

-- Deletion always wins: a tombstoned source is excluded from every revision,
-- including revisions restored by a rollback. No foreign key, so the tombstone
-- survives the deletion of the document row.
CREATE TABLE IF NOT EXISTS knowledge_source_tombstones (
  domain_slug TEXT NOT NULL,
  document_id UUID NOT NULL,
  deleted_by UUID REFERENCES users(id) ON DELETE SET NULL,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (domain_slug, document_id)
);

-- Persisted, restart-safe re-embedding of one domain with the local model.
CREATE TABLE IF NOT EXISTS knowledge_reindex_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_slug TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'error')),
  target_provider TEXT,
  target_model TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  processed INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_knowledge_reindex_jobs_domain ON knowledge_reindex_jobs(domain_slug, created_at DESC);
