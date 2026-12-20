/** @jest-environment node */
/**
 * V1 S7: knowledge revisions, draft knowledge, deletion tombstones and local
 * re-index jobs (decisions D3.2 and D5), behind ALLERAC_V1_KNOWLEDGE_ENABLED.
 * Database checks run against the throwaway local PostgreSQL when
 * V1_TEST_DATABASE_URL is set.
 */
import {
  ensureKnowledgeState,
  isKnowledgeEnabled,
  searchableRevision,
  stageDraftVersion,
  tombstoneSource,
} from '@/app/lib/v1-knowledge';

const dbUrl = process.env.V1_TEST_DATABASE_URL;
const saved = {
  knowledge: process.env.ALLERAC_V1_KNOWLEDGE_ENABLED,
  releases: process.env.ALLERAC_V1_RELEASES_ENABLED,
};

afterEach(() => {
  for (const [key, value] of [['ALLERAC_V1_KNOWLEDGE_ENABLED', saved.knowledge], ['ALLERAC_V1_RELEASES_ENABLED', saved.releases]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('knowledge flag', () => {
  it('is off unless exactly "true"', () => {
    expect(isKnowledgeEnabled({})).toBe(false);
    expect(isKnowledgeEnabled({ ALLERAC_V1_KNOWLEDGE_ENABLED: '1' })).toBe(false);
    expect(isKnowledgeEnabled({ ALLERAC_V1_KNOWLEDGE_ENABLED: 'true' })).toBe(true);
  });

  it('resolves no revision while off', async () => {
    delete process.env.ALLERAC_V1_KNOWLEDGE_ENABLED;
    expect(await searchableRevision('openworld')).toBeNull();
  });
});

const describeDb = dbUrl ? describe : describe.skip;
const DOMAIN = 'openworld';
const vec = (seed: number) => `[${Array.from({ length: 768 }, (_, i) => (i === seed ? 1 : 0)).join(',')}]`;

describeDb('knowledge revisions on the local database', () => {
  type P = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, string>> }>; end: () => Promise<void> };
  let pool: P;
  let releases: typeof import('@/app/lib/v1-releases');
  let knowledge: typeof import('@/app/lib/v1-knowledge');
  let user: string;

  const cleanup = async () => {
    await pool.query(`DELETE FROM documents WHERE filename LIKE 's7-test-%'`);
    await pool.query(`DELETE FROM agent_knowledge_state WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`UPDATE agent_config_releases SET knowledge_revision_id = NULL WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM knowledge_revisions WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM knowledge_source_tombstones WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_state WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_release_events WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_releases WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_drafts WHERE domain_slug = $1`, [DOMAIN]);
  };

  async function document(name: string, seed: number): Promise<string> {
    const id = (await pool.query(
      `INSERT INTO documents (filename, file_type, file_size, uploaded_by, status, domain_slug, source_type)
       VALUES ($1, 'text/plain', 10, $2, 'completed', $3, 'upload') RETURNING id`,
      [name, user, DOMAIN],
    )).rows[0].id;
    await pool.query(
      `INSERT INTO document_chunks (document_id, chunk_index, content, embedding) VALUES ($1, 0, $2, $3::vector)`,
      [id, `${name} content`, vec(seed)],
    );
    return id;
  }

  const revisionDocs = async (revision: string | null) => (await pool.query(
    `SELECT d.filename, c.content FROM knowledge_revision_items i
     JOIN documents d ON d.id = i.document_id
     JOIN knowledge_document_version_chunks c ON c.version_id = i.version_id
     WHERE i.revision_id = $1 AND d.filename LIKE 's7-test-%' ORDER BY d.filename`,
    [revision],
  )).rows.map((r) => `${r.filename}:${r.content}`);

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    pool = (await import('@/app/clients/db')).default as never;
    releases = await import('@/app/lib/v1-releases');
    knowledge = await import('@/app/lib/v1-knowledge');
    user = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
  });
  afterAll(async () => { await cleanup(); });

  beforeEach(async () => {
    process.env.ALLERAC_V1_RELEASES_ENABLED = 'true';
    process.env.ALLERAC_V1_KNOWLEDGE_ENABLED = 'true';
    await cleanup();
  });

  it('does nothing for a domain without an active release', async () => {
    expect(await ensureKnowledgeState(DOMAIN)).toBeNull();
  });

  it('snapshots current knowledge, keeps updates in the draft, publishes them and honours deletion on rollback', async () => {
    const a = await document('s7-test-a', 1);
    await releases.saveDraft(DOMAIN, 'S7 instructions', (await releases.getDraft(DOMAIN)).revision, user);
    const first = await releases.publishDraft(DOMAIN, user);

    const draft = await ensureKnowledgeState(DOMAIN);
    expect(draft).not.toBeNull();
    const publishedRev = async () => (await pool.query(
      `SELECT r.knowledge_revision_id AS id FROM agent_config_state s JOIN agent_config_releases r ON r.id = s.active_release_id WHERE s.domain_slug = $1`,
      [DOMAIN],
    )).rows[0].id;
    expect(await revisionDocs(await publishedRev())).toEqual(['s7-test-a:s7-test-a content']);

    // Public answers search the published revision.
    expect(await knowledge.searchableRevision(DOMAIN)).toBe(await publishedRev());

    // A new source and an update land in the draft only.
    const b = await document('s7-test-b', 2);
    await pool.query('DELETE FROM document_chunks WHERE document_id = $1', [b]);
    expect(await stageDraftVersion(b, DOMAIN, [{ chunkIndex: 0, content: 'b content', embedding: vec(2), tokenCount: 2 }], 'upload')).toBe(true);
    await stageDraftVersion(a, DOMAIN, [{ chunkIndex: 0, content: 'a updated', embedding: vec(3), tokenCount: 2 }], 'crawler');
    const draftNow = (await pool.query('SELECT draft_revision_id FROM agent_knowledge_state WHERE domain_slug = $1', [DOMAIN])).rows[0].draft_revision_id;
    expect(await revisionDocs(draftNow)).toEqual(['s7-test-a:a updated', 's7-test-b:b content']);
    expect(await revisionDocs(await publishedRev())).toEqual(['s7-test-a:s7-test-a content']);

    // Preview searches the draft.
    const previewRevision = await releases.runWithReleaseContext({ previewInstructions: 'x', releaseId: null }, () => knowledge.searchableRevision(DOMAIN));
    expect(previewRevision).toBe(draftNow);

    // Publishing unchanged instructions still publishes the changed knowledge.
    const second = await releases.publishDraft(DOMAIN, user);
    expect(second.id).not.toBe(first.id);
    expect(await revisionDocs(await publishedRev())).toEqual(['s7-test-a:a updated', 's7-test-b:b content']);

    // Deleting a source, then rolling back, does not restore it.
    expect(await tombstoneSource(a, user)).toBe(true);
    await pool.query('DELETE FROM documents WHERE id = $1', [a]);
    await releases.rollbackTo(DOMAIN, first.id, user);
    const searchable = await knowledge.searchableRevision(DOMAIN);
    const visible = (await pool.query(
      `SELECT d.filename FROM knowledge_revision_items i JOIN documents d ON d.id = i.document_id
       WHERE i.revision_id = $1 AND NOT EXISTS (SELECT 1 FROM knowledge_source_tombstones t WHERE t.document_id = i.document_id) AND d.filename LIKE 's7-test-%'`,
      [searchable],
    )).rows.map((r) => r.filename);
    expect(visible).toEqual([]);
    const tomb = await pool.query('SELECT 1 FROM knowledge_source_tombstones WHERE document_id = $1', [a]);
    expect(tomb.rows.length).toBe(1);
  });

  it('leaves knowledge alone while the knowledge flag is off', async () => {
    await document('s7-test-off', 4);
    await releases.saveDraft(DOMAIN, 'S7 off', (await releases.getDraft(DOMAIN)).revision, user);
    delete process.env.ALLERAC_V1_KNOWLEDGE_ENABLED;
    const release = await releases.publishDraft(DOMAIN, user);
    const row = (await pool.query('SELECT knowledge_revision_id FROM agent_config_releases WHERE id = $1', [release.id])).rows[0];
    expect(row.knowledge_revision_id).toBeNull();
    expect((await pool.query('SELECT 1 FROM agent_knowledge_state WHERE domain_slug = $1', [DOMAIN])).rows.length).toBe(0);
  });
});

jest.mock('@/app/services/rag/embedding.service', () => {
  const vector = () => Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
  class EmbeddingService {
    async generateEmbedding() { return { embedding: vector(), tokenCount: 1 }; }
    async generateEmbeddingsBatch(texts: string[]) { return texts.map(() => ({ embedding: vector(), tokenCount: 1 })); }
    getMetadata() { return { provider: 'ollama', model: 'embeddinggemma', dimensions: 768, version: 'ollama:embeddinggemma:v1' }; }
  }
  return { EmbeddingService };
});

describeDb('crawler updates on the local database', () => {
  type P = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, string>> }>; end: () => Promise<void> };
  let pool: P;
  let user: string;
  let runId: string;
  const SOURCE = 's7-test-crawler';

  const cleanup = async () => {
    await pool.query(`DELETE FROM crawler_runs WHERE source_id = $1`, [SOURCE]);
    await pool.query(`DELETE FROM crawler_documents WHERE source_id = $1`, [SOURCE]);
    await pool.query(`DELETE FROM crawler_sources WHERE id = $1`, [SOURCE]);
    await pool.query(`DELETE FROM documents WHERE filename LIKE 's7-crawl-%'`);
    await pool.query(`DELETE FROM agent_knowledge_state WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`UPDATE agent_config_releases SET knowledge_revision_id = NULL WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM knowledge_revisions WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM knowledge_source_tombstones WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_state WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_release_events WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_releases WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_drafts WHERE domain_slug = $1`, [DOMAIN]);
  };

  const hash = (n: number) => 'sha256:' + String(n).padStart(64, '0');
  let batchNo = 0;
  async function ingest(content: string, n: number) {
    const { CrawlerService } = await import('@/app/services/crawler/crawler.service');
    batchNo += 1;
    const key = `s7-test-batch-${Date.now()}-${batchNo}`;
    return new CrawlerService().ingest(user, runId, key, {
      schemaVersion: '1.0', runId, batchId: `b${batchNo}`, idempotencyKey: key, finalBatch: false,
      documents: [{
        schemaVersion: '1.0', sourceId: SOURCE, externalId: 'page-1', canonicalUrl: 'https://example.com/page-1',
        title: 's7-crawl-page', content, contentHash: hash(n), contentType: 'text/plain', language: 'en',
        retrievedAt: new Date().toISOString(), attribution: { name: 'Example', url: 'https://example.com/' }, metadata: {},
      }],
    } as never);
  }

  const docId = async () => (await pool.query(`SELECT document_id FROM crawler_documents WHERE source_id = $1`, [SOURCE])).rows[0].document_id;
  const live = async () => (await pool.query(`SELECT content FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index`, [await docId()])).rows.map((r) => r.content).join(' ');
  const inRevision = async (which: 'draft' | 'published') => {
    const rev = which === 'draft'
      ? (await pool.query('SELECT draft_revision_id AS id FROM agent_knowledge_state WHERE domain_slug = $1', [DOMAIN])).rows[0]?.id
      : (await pool.query(`SELECT r.knowledge_revision_id AS id FROM agent_config_state s JOIN agent_config_releases r ON r.id = s.active_release_id WHERE s.domain_slug = $1`, [DOMAIN])).rows[0]?.id;
    return (await pool.query(
      `SELECT c.content FROM knowledge_revision_items i JOIN knowledge_document_version_chunks c ON c.version_id = i.version_id
       WHERE i.revision_id = $1 AND i.document_id = $2 ORDER BY c.chunk_index`,
      [rev ?? null, await docId()],
    )).rows.map((r) => r.content).join(' ');
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    pool = (await import('@/app/clients/db')).default as never;
    user = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
  });
  afterAll(async () => { await cleanup(); });

  beforeEach(async () => {
    process.env.ALLERAC_V1_RELEASES_ENABLED = 'true';
    await cleanup();
    await pool.query(
      `INSERT INTO crawler_sources (id, name, owner_id, domain_slug, start_urls, allowed_domains) VALUES ($1, 'S7 test', $2, $3, '["https://example.com/"]', '["example.com"]')`,
      [SOURCE, user, DOMAIN],
    );
  });

  async function managed() {
    const releases = await import('@/app/lib/v1-releases');
    await releases.saveDraft(DOMAIN, 'S7 crawler instructions', (await releases.getDraft(DOMAIN)).revision, user);
    await releases.publishDraft(DOMAIN, user);
    await ensureKnowledgeState(DOMAIN);
  }

  async function startRun() {
    runId = (await pool.query(
      `INSERT INTO crawler_runs (source_id, requested_by, status) VALUES ($1, $2, 'crawling') RETURNING id`,
      [SOURCE, user],
    )).rows[0].id;
  }

  it('puts a crawler update into the draft revision and leaves live and published content unchanged', async () => {
    process.env.ALLERAC_V1_KNOWLEDGE_ENABLED = 'true';
    await startRun();
    expect(await ingest('Original crawled text about harbours.', 1)).toMatchObject({ accepted: 1 });
    await managed();
    expect(await inRevision('published')).toContain('Original crawled text');

    expect(await ingest('Updated crawled text about lighthouses.', 2)).toMatchObject({ accepted: 1 });
    expect(await live()).toContain('Original crawled text');
    expect(await inRevision('published')).toContain('Original crawled text');
    expect(await inRevision('draft')).toContain('Updated crawled text');
    const stored = (await pool.query(`SELECT content_hash FROM crawler_documents WHERE source_id = $1`, [SOURCE])).rows[0].content_hash;
    expect(stored).toBe(hash(2));
    expect(await ingest('Updated crawled text about lighthouses.', 2)).toMatchObject({ unchanged: 1 });
  });

  it('updates live content as today while the knowledge flag is off', async () => {
    delete process.env.ALLERAC_V1_KNOWLEDGE_ENABLED;
    await startRun();
    expect(await ingest('Original crawled text about harbours.', 1)).toMatchObject({ accepted: 1 });
    expect(await ingest('Updated crawled text about lighthouses.', 2)).toMatchObject({ accepted: 1 });
    expect(await live()).toContain('Updated crawled text');
    expect((await pool.query('SELECT 1 FROM agent_knowledge_state WHERE domain_slug = $1', [DOMAIN])).rows.length).toBe(0);
  });
});

describeDb('releases created before S7', () => {
  type P = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, string>> }>; end: () => Promise<void> };
  let pool: P;
  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    pool = (await import('@/app/clients/db')).default as never;
  });
  afterAll(async () => { await pool.end(); });

  it('gets the baseline revision on first use to live chunks until knowledge is first used, then gets the baseline revision', async () => {
    process.env.ALLERAC_V1_RELEASES_ENABLED = 'true';
    process.env.ALLERAC_V1_KNOWLEDGE_ENABLED = 'true';
    await pool.query(`DELETE FROM agent_knowledge_state WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`UPDATE agent_config_releases SET knowledge_revision_id = NULL WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM knowledge_revisions WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_state WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_release_events WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_releases WHERE domain_slug = $1`, [DOMAIN]);
    // A release as S5 created it: no knowledge revision.
    const rel = (await pool.query(
      `INSERT INTO agent_config_releases (domain_slug, version, instructions) VALUES ($1, 1, 'old release') RETURNING id`,
      [DOMAIN],
    )).rows[0].id;
    await pool.query(`INSERT INTO agent_config_state (domain_slug, active_release_id) VALUES ($1, $2)`, [DOMAIN, rel]);
    const releases = await import('@/app/lib/v1-releases');
    const searched = await releases.runWithReleaseContext({ releaseId: rel }, () => searchableRevision(DOMAIN));
    const attached = (await pool.query('SELECT knowledge_revision_id FROM agent_config_releases WHERE id = $1', [rel])).rows[0].knowledge_revision_id;
    expect(attached).not.toBeNull();
    expect(searched).toBe(attached);
    await pool.query(`DELETE FROM agent_knowledge_state WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`UPDATE agent_config_releases SET knowledge_revision_id = NULL WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM knowledge_revisions WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_state WHERE domain_slug = $1`, [DOMAIN]);
    await pool.query(`DELETE FROM agent_config_releases WHERE domain_slug = $1`, [DOMAIN]);
  });
});
