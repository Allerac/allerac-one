/**
 * V1 knowledge revisions, draft knowledge, deletion tombstones and local
 * re-index jobs (decisions D3.2 and D5).
 *
 * Off unless ALLERAC_V1_KNOWLEDGE_ENABLED is exactly "true". When off, nothing
 * here reads or writes the database and documents, crawler ingestion and
 * retrieval behave as today.
 *
 * A domain is knowledge-managed once it has an active configuration release
 * (ALLERAC_V1_RELEASES_ENABLED) or an existing knowledge state. For such a
 * domain:
 * - the first use snapshots the current document chunks into revision 1, used
 *   by the active release and copied to the draft;
 * - uploads and crawler updates add a new document version to the draft
 *   revision only; live document_chunks are left alone;
 * - publish freezes the draft revision on the new release and starts a new
 *   draft as a copy;
 * - retrieval reads the revision of the release used by the answer (the draft
 *   revision for an admin preview), minus deleted sources;
 * - deleting a source writes a tombstone, so no rollback brings it back.
 */

import { createHash } from 'crypto';
import pool from '@/app/clients/db';
import { currentReleaseContext, isReleasesEnabled } from '@/app/lib/v1-releases';

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }> };

export function isKnowledgeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_KNOWLEDGE_ENABLED === 'true';
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function lockDomain(client: Queryable, domain: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agent_knowledge:${domain}`]);
}

async function activeReleaseId(db: Queryable, domain: string): Promise<string | null> {
  if (!isReleasesEnabled()) return null;
  const row = (await db.query('SELECT active_release_id FROM agent_config_state WHERE domain_slug = $1', [domain])).rows[0];
  return row?.active_release_id ? String(row.active_release_id) : null;
}

async function copyRevision(client: Queryable, revisionId: string, domain: string): Promise<string> {
  const created = (await client.query(
    'INSERT INTO knowledge_revisions (domain_slug) VALUES ($1) RETURNING id',
    [domain],
  )).rows[0];
  await client.query(
    `INSERT INTO knowledge_revision_items (revision_id, document_id, version_id, disabled)
     SELECT $1, document_id, version_id, disabled FROM knowledge_revision_items WHERE revision_id = $2`,
    [created.id, revisionId],
  );
  return String(created.id);
}

/**
 * Returns the draft revision of a knowledge-managed domain, creating the
 * baseline snapshot on first use. Null when the flag is off or the domain is
 * not managed. Pass an open transaction client to join its lock.
 */
export async function ensureKnowledgeState(domain: string, tx?: Queryable): Promise<string | null> {
  if (!isKnowledgeEnabled() || !domain) return null;
  if (!(await activeReleaseId(tx ?? pool, domain))) return null;
  const existing = (await (tx ?? pool).query('SELECT draft_revision_id FROM agent_knowledge_state WHERE domain_slug = $1', [domain])).rows[0];
  if (existing?.draft_revision_id) return String(existing.draft_revision_id);

  const own = !tx;
  const client = tx ?? await pool.connect() as unknown as Queryable & { release: () => void };
  try {
    if (own) await client.query('BEGIN');
    await lockDomain(client, domain);
    const state = (await client.query('SELECT draft_revision_id FROM agent_knowledge_state WHERE domain_slug = $1 FOR UPDATE', [domain])).rows[0];
    if (state?.draft_revision_id) {
      if (own) await client.query('COMMIT');
      return String(state.draft_revision_id);
    }
    const baseline = String((await client.query(
      'INSERT INTO knowledge_revisions (domain_slug) VALUES ($1) RETURNING id',
      [domain],
    )).rows[0].id);
    const docs = (await client.query(
      `SELECT d.id, d.filename, d.source_type FROM documents d
       WHERE d.domain_slug = $1 AND d.status = 'completed' AND d.source_type <> 'note'
         AND EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)`,
      [domain],
    )).rows;
    for (const doc of docs) {
      const version = String((await client.query(
        `INSERT INTO knowledge_document_versions (document_id, domain_slug, filename, source)
         VALUES ($1, $2, $3, 'snapshot') RETURNING id`,
        [doc.id, domain, doc.filename],
      )).rows[0].id);
      await client.query(
        `INSERT INTO knowledge_document_version_chunks (version_id, chunk_index, content, embedding, token_count, metadata)
         SELECT $1, chunk_index, content, embedding, token_count, metadata FROM document_chunks WHERE document_id = $2
         ON CONFLICT DO NOTHING`,
        [version, doc.id],
      );
      await client.query(
        'INSERT INTO knowledge_revision_items (revision_id, document_id, version_id) VALUES ($1, $2, $3)',
        [baseline, doc.id, version],
      );
    }
    const release = await activeReleaseId(client, domain);
    if (release) {
      await client.query(
        'UPDATE agent_config_releases SET knowledge_revision_id = $2 WHERE id = $1 AND knowledge_revision_id IS NULL',
        [release, baseline],
      );
    }
    const draft = await copyRevision(client, baseline, domain);
    await client.query(
      `INSERT INTO agent_knowledge_state (domain_slug, draft_revision_id, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (domain_slug) DO UPDATE SET draft_revision_id = EXCLUDED.draft_revision_id, updated_at = NOW()`,
      [domain, draft],
    );
    if (own) await client.query('COMMIT');
    return draft;
  } catch (error) {
    if (own) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    if (own) (client as unknown as { release: () => void }).release();
  }
}

export async function isKnowledgeManaged(domain: string | null | undefined): Promise<boolean> {
  if (!isKnowledgeEnabled() || !domain) return false;
  try {
    return (await ensureKnowledgeState(domain)) !== null;
  } catch (error) {
    console.error('[v1-knowledge] Could not read the knowledge state of "%s":', domain, error);
    return false;
  }
}

export interface DraftChunk {
  chunkIndex: number;
  content: string;
  embedding: string;
  tokenCount: number | null;
  metadata?: unknown;
}

/**
 * Adds a document version with precomputed chunks to the draft revision.
 * Returns false when the domain is not knowledge-managed.
 */
export async function stageDraftVersion(
  documentId: string,
  domain: string,
  chunks: DraftChunk[],
  source: 'upload' | 'crawler',
): Promise<boolean> {
  const draft = await ensureKnowledgeState(domain);
  if (!draft) return false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockDomain(client, domain);
    const doc = (await client.query('SELECT filename FROM documents WHERE id = $1', [documentId])).rows[0];
    const hash = sha256(chunks.map((c) => c.content).join('\n'));
    const current = (await client.query(
      `SELECT v.id, v.content_hash FROM knowledge_revision_items i
       JOIN knowledge_document_versions v ON v.id = i.version_id
       WHERE i.revision_id = $1 AND i.document_id = $2`,
      [draft, documentId],
    )).rows[0];
    if (current?.content_hash === hash) {
      await client.query('COMMIT');
      return true;
    }
    const version = String((await client.query(
      `INSERT INTO knowledge_document_versions (document_id, domain_slug, content_hash, filename, source)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [documentId, domain, hash, doc?.filename ?? null, source],
    )).rows[0].id);
    for (const chunk of chunks) {
      await client.query(
        `INSERT INTO knowledge_document_version_chunks (version_id, chunk_index, content, embedding, token_count, metadata)
         VALUES ($1, $2, $3, $4::vector, $5, $6)`,
        [version, chunk.chunkIndex, chunk.content, chunk.embedding, chunk.tokenCount, chunk.metadata ? JSON.stringify(chunk.metadata) : null],
      );
    }
    await client.query(
      `INSERT INTO knowledge_revision_items (revision_id, document_id, version_id) VALUES ($1, $2, $3)
       ON CONFLICT (revision_id, document_id) DO UPDATE SET version_id = EXCLUDED.version_id`,
      [draft, documentId, version],
    );
    await client.query('UPDATE agent_knowledge_state SET updated_at = NOW() WHERE domain_slug = $1', [domain]);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Private Units V2: stages a document into both the draft revision AND the
 * active release's knowledge revision so newly uploaded files are searchable
 * immediately without waiting for an admin Publish.
 */
export async function stageLiveDocumentImmediately(
  documentId: string,
  source: 'upload' | 'crawler',
): Promise<boolean> {
  if (!isKnowledgeEnabled()) return false;
  const doc = (await pool.query('SELECT domain_slug, status, filename FROM documents WHERE id = $1', [documentId])).rows[0];
  if (!doc?.domain_slug || doc.status !== 'completed') return false;
  const domain = String(doc.domain_slug);
  const draft = await ensureKnowledgeState(domain);
  if (!draft) return false;
  const rows = (await pool.query(
    'SELECT chunk_index, content, embedding::text AS embedding, token_count, metadata FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index',
    [documentId],
  )).rows;
  if (rows.length === 0) return false;

  const chunks: DraftChunk[] = rows.map((r) => ({
    chunkIndex: Number(r.chunk_index),
    content: String(r.content),
    embedding: String(r.embedding),
    tokenCount: r.token_count == null ? null : Number(r.token_count),
    metadata: r.metadata,
  }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockDomain(client, domain);
    const hash = sha256(chunks.map((c) => c.content).join('\n'));
    const version = String((await client.query(
      `INSERT INTO knowledge_document_versions (document_id, domain_slug, content_hash, filename, source)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [documentId, domain, hash, doc.filename ?? null, source],
    )).rows[0].id);

    for (const chunk of chunks) {
      await client.query(
        `INSERT INTO knowledge_document_version_chunks (version_id, chunk_index, content, embedding, token_count, metadata)
         VALUES ($1, $2, $3, $4::vector, $5, $6)`,
        [version, chunk.chunkIndex, chunk.content, chunk.embedding, chunk.tokenCount, chunk.metadata ? JSON.stringify(chunk.metadata) : null],
      );
    }

    await client.query(
      `INSERT INTO knowledge_revision_items (revision_id, document_id, version_id) VALUES ($1, $2, $3)
       ON CONFLICT (revision_id, document_id) DO UPDATE SET version_id = EXCLUDED.version_id, disabled = FALSE`,
      [draft, documentId, version],
    );

    const activeRev = (await client.query(
      `SELECT r.knowledge_revision_id AS id FROM agent_config_state s
       JOIN agent_config_releases r ON r.id = s.active_release_id WHERE s.domain_slug = $1`,
      [domain],
    )).rows[0]?.id;
    if (activeRev && String(activeRev) !== draft) {
      await client.query(
        `INSERT INTO knowledge_revision_items (revision_id, document_id, version_id) VALUES ($1, $2, $3)
         ON CONFLICT (revision_id, document_id) DO UPDATE SET version_id = EXCLUDED.version_id, disabled = FALSE`,
        [String(activeRev), documentId, version],
      );
    }

    await client.query('UPDATE agent_knowledge_state SET updated_at = NOW() WHERE domain_slug = $1', [domain]);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Copies the live chunks of a document into the draft revision. */
export async function stageLiveDocumentInDraft(documentId: string, source: 'upload' | 'crawler'): Promise<boolean> {
  if (!isKnowledgeEnabled()) return false;
  const doc = (await pool.query('SELECT domain_slug, status FROM documents WHERE id = $1', [documentId])).rows[0];
  if (!doc?.domain_slug || doc.status !== 'completed') return false;
  const rows = (await pool.query(
    'SELECT chunk_index, content, embedding::text AS embedding, token_count, metadata FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index',
    [documentId],
  )).rows;
  if (rows.length === 0) return false;
  return stageDraftVersion(documentId, String(doc.domain_slug), rows.map((r) => ({
    chunkIndex: Number(r.chunk_index),
    content: String(r.content),
    embedding: String(r.embedding),
    tokenCount: r.token_count == null ? null : Number(r.token_count),
    metadata: r.metadata,
  })), source);
}

/** Marks a source deleted for its domain. Returns false when not managed. */
export async function tombstoneSource(documentId: string, userId: string | null): Promise<boolean> {
  if (!isKnowledgeEnabled()) return false;
  const doc = (await pool.query('SELECT domain_slug FROM documents WHERE id = $1', [documentId])).rows[0];
  const domain = doc?.domain_slug ? String(doc.domain_slug) : null;
  if (!domain || !(await ensureKnowledgeState(domain))) return false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockDomain(client, domain);
    await client.query(
      `INSERT INTO knowledge_source_tombstones (domain_slug, document_id, deleted_by) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [domain, documentId, userId],
    );
    await client.query(
      `DELETE FROM knowledge_revision_items i USING agent_knowledge_state s
       WHERE s.domain_slug = $1 AND i.revision_id = s.draft_revision_id AND i.document_id = $2`,
      [domain, documentId],
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Publish hook, inside the publish transaction after the release row exists.
 * Freezes the draft revision on the release and starts the next draft as a copy.
 */
export async function attachKnowledgeOnPublish(client: Queryable, domain: string, releaseId: string): Promise<void> {
  if (!isKnowledgeEnabled()) return;
  const draft = await ensureKnowledgeState(domain, client);
  if (!draft) return;
  await client.query('UPDATE agent_config_releases SET knowledge_revision_id = $2 WHERE id = $1', [releaseId, draft]);
  const next = await copyRevision(client, draft, domain);
  await client.query('UPDATE agent_knowledge_state SET draft_revision_id = $2, updated_at = NOW() WHERE domain_slug = $1', [domain, next]);
}

/** True when the draft revision differs from the active release revision. */
export async function draftKnowledgeChanged(client: Queryable, domain: string): Promise<boolean> {
  if (!isKnowledgeEnabled()) return false;
  const draft = await ensureKnowledgeState(domain, client);
  if (!draft) return false;
  const active = (await client.query(
    `SELECT r.knowledge_revision_id AS id FROM agent_config_state s
     JOIN agent_config_releases r ON r.id = s.active_release_id WHERE s.domain_slug = $1`,
    [domain],
  )).rows[0];
  if (!active) return false;
  if (!active.id) return false;
  const diff = await client.query(
    `SELECT 1 FROM (
       (SELECT document_id, version_id, disabled FROM knowledge_revision_items WHERE revision_id = $1
        EXCEPT SELECT document_id, version_id, disabled FROM knowledge_revision_items WHERE revision_id = $2)
       UNION ALL
       (SELECT document_id, version_id, disabled FROM knowledge_revision_items WHERE revision_id = $2
        EXCEPT SELECT document_id, version_id, disabled FROM knowledge_revision_items WHERE revision_id = $1)
     ) x LIMIT 1`,
    [draft, active.id],
  );
  return diff.rows.length > 0;
}

/**
 * The revision an answer searches for this domain, or null to search live
 * chunks as today.
 */
export async function searchableRevision(domain: string | null | undefined): Promise<string | null> {
  if (!isKnowledgeEnabled() || !domain) return null;
  try {
    const draft = await ensureKnowledgeState(domain);
    if (!draft) return null;
    const context = currentReleaseContext();
    if (context && typeof context.previewInstructions === 'string') return draft;
    if (context?.releaseId) {
      const row = (await pool.query('SELECT knowledge_revision_id FROM agent_config_releases WHERE id = $1', [context.releaseId])).rows[0];
      if (row?.knowledge_revision_id) return String(row.knowledge_revision_id);
    }
    const active = (await pool.query(
      `SELECT r.knowledge_revision_id AS id FROM agent_config_state s
       JOIN agent_config_releases r ON r.id = s.active_release_id WHERE s.domain_slug = $1`,
      [domain],
    )).rows[0];
    return active?.id ? String(active.id) : null;
  } catch (error) {
    console.error('[v1-knowledge] Could not resolve the knowledge revision of "%s":', domain, error);
    return null;
  }
}

export interface KnowledgeSourceRow {
  documentId: string;
  filename: string;
  sourceType: string;
  status: string;
  fileSize: number | null;
  uploadedAt: string | null;
  inPublished: boolean;
  inDraft: boolean;
  disabledInPublished: boolean;
  disabledInDraft: boolean;
  draftChanged: boolean;
  deleted: boolean;
}

/** Disables or re-enables a source in the draft revision without deleting it. Deletion always wins. */
export async function setKnowledgeSourceDisabled(
  domain: string,
  documentId: string,
  disabled: boolean,
): Promise<boolean> {
  if (!isKnowledgeEnabled()) return false;
  const draft = await ensureKnowledgeState(domain);
  if (!draft) return false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockDomain(client, domain);
    const tomb = await client.query(
      'SELECT 1 FROM knowledge_source_tombstones WHERE domain_slug = $1 AND document_id = $2',
      [domain, documentId],
    );
    if (tomb.rows.length > 0) {
      await client.query('ROLLBACK');
      return false;
    }
    const upd = await client.query(
      'UPDATE knowledge_revision_items SET disabled = $3 WHERE revision_id = $1 AND document_id = $2 RETURNING document_id',
      [draft, documentId, disabled],
    );
    if (upd.rows.length === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query('UPDATE agent_knowledge_state SET updated_at = NOW() WHERE domain_slug = $1', [domain]);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

export async function listKnowledgeSources(domain: string): Promise<{ managed: boolean; draftRevisionId: string | null; publishedRevisionId: string | null; sources: KnowledgeSourceRow[] }> {
  const draft = await ensureKnowledgeState(domain);
  const published = draft ? (await pool.query(
    `SELECT r.knowledge_revision_id AS id FROM agent_config_state s
     JOIN agent_config_releases r ON r.id = s.active_release_id WHERE s.domain_slug = $1`,
    [domain],
  )).rows[0]?.id ?? null : null;
  const result = await pool.query(
    `SELECT d.id, d.filename, d.source_type, d.status, d.file_size, d.uploaded_at,
            EXISTS (SELECT 1 FROM knowledge_revision_items i WHERE i.revision_id = $2 AND i.document_id = d.id) AS in_published,
            EXISTS (SELECT 1 FROM knowledge_revision_items i WHERE i.revision_id = $3 AND i.document_id = d.id) AS in_draft,
            COALESCE((SELECT i.disabled FROM knowledge_revision_items i WHERE i.revision_id = $2 AND i.document_id = d.id), FALSE) AS disabled_in_published,
            COALESCE((SELECT i.disabled FROM knowledge_revision_items i WHERE i.revision_id = $3 AND i.document_id = d.id), FALSE) AS disabled_in_draft,
            (
              (SELECT i.version_id FROM knowledge_revision_items i WHERE i.revision_id = $3 AND i.document_id = d.id)
                IS DISTINCT FROM (SELECT i.version_id FROM knowledge_revision_items i WHERE i.revision_id = $2 AND i.document_id = d.id)
              OR
              COALESCE((SELECT i.disabled FROM knowledge_revision_items i WHERE i.revision_id = $3 AND i.document_id = d.id), FALSE)
                IS DISTINCT FROM COALESCE((SELECT i.disabled FROM knowledge_revision_items i WHERE i.revision_id = $2 AND i.document_id = d.id), FALSE)
            ) AS draft_changed,
            EXISTS (SELECT 1 FROM knowledge_source_tombstones t WHERE t.domain_slug = $1 AND t.document_id = d.id) AS deleted
     FROM documents d
     WHERE d.domain_slug = $1 AND d.source_type <> 'note'
     ORDER BY d.uploaded_at DESC`,
    [domain, published, draft],
  );
  return {
    managed: draft !== null,
    draftRevisionId: draft,
    publishedRevisionId: published ? String(published) : null,
    sources: result.rows.map((r) => ({
      documentId: String(r.id),
      filename: String(r.filename ?? ''),
      sourceType: String(r.source_type ?? ''),
      status: String(r.status ?? ''),
      fileSize: r.file_size == null ? null : Number(r.file_size),
      uploadedAt: iso(r.uploaded_at),
      inPublished: r.in_published === true,
      inDraft: r.in_draft === true,
      disabledInPublished: r.disabled_in_published === true,
      disabledInDraft: r.disabled_in_draft === true,
      draftChanged: draft !== null && r.draft_changed === true,
      deleted: r.deleted === true,
    })),
  };
}

/** Retrieval test against one revision: nearest chunks, no answer generated. */
export async function retrievalTest(revisionId: string, domain: string, embedding: string, limit = 5) {
  const result = await pool.query(
    `SELECT c.version_id, i.document_id, c.chunk_index, c.content, v.filename,
            1 - (c.embedding <=> $1::vector) AS similarity
     FROM knowledge_revision_items i
     JOIN knowledge_document_versions v ON v.id = i.version_id
     JOIN knowledge_document_version_chunks c ON c.version_id = i.version_id
     WHERE i.revision_id = $2 AND NOT i.disabled AND c.embedding IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM knowledge_source_tombstones t WHERE t.domain_slug = $3 AND t.document_id = i.document_id)
     ORDER BY c.embedding <=> $1::vector
     LIMIT $4`,
    [embedding, revisionId, domain, limit],
  );
  return result.rows.map((r) => ({
    documentId: String(r.document_id),
    filename: String(r.filename ?? ''),
    chunkIndex: Number(r.chunk_index),
    content: String(r.content ?? '').slice(0, 500),
    similarity: Number(Number(r.similarity).toFixed(4)),
  }));
}

// Local re-index ------------------------------------------------------------

export interface ReindexJob {
  id: string;
  domainSlug: string;
  status: string;
  total: number;
  processed: number;
  failed: number;
  error: string | null;
  targetModel: string | null;
  updatedAt: string | null;
}

function mapJob(r: Record<string, unknown>): ReindexJob {
  return {
    id: String(r.id),
    domainSlug: String(r.domain_slug),
    status: String(r.status),
    total: Number(r.total) || 0,
    processed: Number(r.processed) || 0,
    failed: Number(r.failed) || 0,
    error: r.error == null ? null : String(r.error),
    targetModel: r.target_model == null ? null : String(r.target_model),
    updatedAt: iso(r.updated_at),
  };
}

/** Queues a re-index of one domain, or returns the job already pending or running. */
export async function enqueueReindex(domain: string, userId: string | null): Promise<ReindexJob> {
  const open = (await pool.query(
    `SELECT * FROM knowledge_reindex_jobs WHERE domain_slug = $1 AND status IN ('pending', 'running') ORDER BY created_at DESC LIMIT 1`,
    [domain],
  )).rows[0];
  if (open) return mapJob(open);
  const { configuredEmbeddingProvider, configuredEmbeddingModel } = await import('@/app/services/rag/embedding.service');
  const row = (await pool.query(
    `INSERT INTO knowledge_reindex_jobs (domain_slug, target_provider, target_model, requested_by) VALUES ($1, $2, $3, $4) RETURNING *`,
    [domain, configuredEmbeddingProvider(), configuredEmbeddingModel(), userId],
  )).rows[0];
  return mapJob(row);
}

export async function latestReindexJob(domain: string): Promise<ReindexJob | null> {
  const row = (await pool.query(
    'SELECT * FROM knowledge_reindex_jobs WHERE domain_slug = $1 ORDER BY created_at DESC LIMIT 1',
    [domain],
  )).rows[0];
  return row ? mapJob(row) : null;
}

const REINDEX_BATCH = 8;

/**
 * Works through open re-index jobs. Progress is counted from the rows still
 * missing the target embedding version, so a job interrupted by a restart
 * continues where it stopped. Never throws.
 */
export async function runReindexJobs(): Promise<void> {
  if (!isKnowledgeEnabled()) return;
  try {
    const { EmbeddingService, configuredEmbeddingProvider } = await import('@/app/services/rag/embedding.service');
    if (configuredEmbeddingProvider() !== 'ollama') {
      await pool.query(
        `UPDATE knowledge_reindex_jobs SET status = 'error', error = 'Local embeddings require EMBEDDING_PROVIDER=ollama', finished_at = NOW(), updated_at = NOW()
         WHERE status IN ('pending', 'running')`,
      );
      return;
    }
    const jobs = (await pool.query(
      `SELECT id, domain_slug FROM knowledge_reindex_jobs WHERE status IN ('pending', 'running') ORDER BY created_at`,
    )).rows;
    if (jobs.length === 0) return;
    const embedder = new EmbeddingService();
    const version = embedder.getMetadata().version;
    for (const job of jobs) {
      const domain = String(job.domain_slug);
      await pool.query(`UPDATE knowledge_reindex_jobs SET status = 'running', updated_at = NOW() WHERE id = $1`, [job.id]);
      try {
        // Live chunks of the domain, then version chunks of its revisions.
        const live = (await pool.query(
          `SELECT c.id::text AS id, c.content FROM document_chunks c JOIN documents d ON d.id = c.document_id
           WHERE d.domain_slug = $1 AND COALESCE(c.metadata->>'embedding_version', '') <> $2
           ORDER BY c.id LIMIT $3`,
          [domain, version, REINDEX_BATCH],
        )).rows;
        const versions = live.length > 0 ? [] : (await pool.query(
          `SELECT c.version_id::text || ':' || c.chunk_index AS id, c.version_id, c.chunk_index, c.content
           FROM knowledge_document_version_chunks c JOIN knowledge_document_versions v ON v.id = c.version_id
           WHERE v.domain_slug = $1 AND COALESCE(c.metadata->>'embedding_version', '') <> $2
           ORDER BY c.version_id, c.chunk_index LIMIT $3`,
          [domain, version, REINDEX_BATCH],
        )).rows;
        const batch = live.length > 0 ? live : versions;
        if (batch.length > 0) {
          const embeddings = await embedder.generateEmbeddingsBatch(batch.map((r) => String(r.content)));
          for (const [i, row] of batch.entries()) {
            const vector = `[${embeddings[i].embedding.join(',')}]`;
            if (live.length > 0) {
              await pool.query(
                `UPDATE document_chunks SET embedding = $2::vector,
                   metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('embedding_version', $3::text)
                 WHERE id = $1::uuid`,
                [row.id, vector, version],
              );
            } else {
              await pool.query(
                `UPDATE knowledge_document_version_chunks SET embedding = $3::vector,
                   metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('embedding_version', $4::text)
                 WHERE version_id = $1::uuid AND chunk_index = $2`,
                [row.version_id, row.chunk_index, vector, version],
              );
            }
          }
        }
        const remaining = Number((await pool.query(
          `SELECT (SELECT COUNT(*) FROM document_chunks c JOIN documents d ON d.id = c.document_id
                   WHERE d.domain_slug = $1 AND COALESCE(c.metadata->>'embedding_version', '') <> $2)
                + (SELECT COUNT(*) FROM knowledge_document_version_chunks c JOIN knowledge_document_versions v ON v.id = c.version_id
                   WHERE v.domain_slug = $1 AND COALESCE(c.metadata->>'embedding_version', '') <> $2) AS n`,
          [domain, version],
        )).rows[0].n);
        const total = Number((await pool.query(
          `SELECT (SELECT COUNT(*) FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.domain_slug = $1)
                + (SELECT COUNT(*) FROM knowledge_document_version_chunks c JOIN knowledge_document_versions v ON v.id = c.version_id WHERE v.domain_slug = $1) AS n`,
          [domain],
        )).rows[0].n);
        if (remaining === 0) {
          await pool.query(
            `UPDATE knowledge_reindex_jobs SET status = 'done', total = $2, processed = $2, finished_at = NOW(), updated_at = NOW() WHERE id = $1`,
            [job.id, total],
          );
        } else {
          await pool.query(
            `UPDATE knowledge_reindex_jobs SET total = $2, processed = $3, updated_at = NOW() WHERE id = $1`,
            [job.id, total, total - remaining],
          );
        }
      } catch (error) {
        await pool.query(
          `UPDATE knowledge_reindex_jobs SET status = 'error', error = $2, finished_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [job.id, error instanceof Error ? error.message.slice(0, 500) : 'Re-index failed'],
        );
      }
    }
  } catch (error) {
    console.error('[v1-knowledge] Re-index run failed:', error);
  }
}

let reindexTimer: ReturnType<typeof setInterval> | null = null;

/** Starts the re-index worker. No-op while the flag is off. */
export function startReindexWorker(): void {
  if (!isKnowledgeEnabled() || reindexTimer) return;
  const tick = () => { void runReindexJobs(); };
  setTimeout(tick, 30_000).unref?.();
  reindexTimer = setInterval(tick, 15_000);
  reindexTimer.unref?.();
}
