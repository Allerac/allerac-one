/** @jest-environment node */
/**
 * V1 S9: Second Unit (allerac-web) migration and rollback rehearsal on the
 * throwaway local PostgreSQL (decision D5, S0 alleracWeb fixture).
 */
import fixtures from './fixtures/public-api-clients.json';
import {
  currentSkillInstructions,
  getActiveRelease,
  getDraft,
  importSkillAsRelease,
  isManagedDomain,
  listReleases,
  publishDraft,
  resolveReleaseInstructions,
  rollbackTo,
  saveDraft,
  unmanageDomain,
} from '@/app/lib/v1-releases';
import { ensureKnowledgeState, searchableRevision, stageDraftVersion } from '@/app/lib/v1-knowledge';

const dbUrl = process.env.V1_TEST_DATABASE_URL;
const DOMAIN = fixtures.alleracWeb.domainSlug;
const saved = {
  releases: process.env.ALLERAC_V1_RELEASES_ENABLED,
  knowledge: process.env.ALLERAC_V1_KNOWLEDGE_ENABLED,
};

afterEach(() => {
  for (const [k, v] of [
    ['ALLERAC_V1_RELEASES_ENABLED', saved.releases],
    ['ALLERAC_V1_KNOWLEDGE_ENABLED', saved.knowledge],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('S9 allerac-web fixture', () => {
  it('targets the alleracweb public domain from S0', () => {
    expect(DOMAIN).toBe('alleracweb');
    expect(fixtures.alleracWeb.createConversation.body.domainSlug).toBe('alleracweb');
    expect(fixtures.alleracWeb.sendMessage.body.locale).toBe('es');
  });
});

const describeDb = dbUrl ? describe : describe.skip;
const vec = (seed: number) => `[${Array.from({ length: 768 }, (_, i) => (i === seed ? 1 : 0)).join(',')}]`;

describeDb('S9 allerac-web migration and rollback rehearsal', () => {
  type P = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, string>> }>; end: () => Promise<void> };
  let pool: P;
  let user: string;

  const cleanup = async () => {
    await pool.query("DELETE FROM documents WHERE filename LIKE 's9-alleracweb-%'");
    await pool.query('DELETE FROM agent_knowledge_state WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('UPDATE agent_config_releases SET knowledge_revision_id = NULL WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('DELETE FROM knowledge_revisions WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('DELETE FROM knowledge_source_tombstones WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('DELETE FROM agent_config_state WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('DELETE FROM agent_config_release_events WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('DELETE FROM agent_config_releases WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('DELETE FROM agent_config_drafts WHERE domain_slug = $1', [DOMAIN]);
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    pool = (await import('@/app/clients/db')).default as never;
    user = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
  });

  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  beforeEach(async () => {
    process.env.ALLERAC_V1_RELEASES_ENABLED = 'true';
    process.env.ALLERAC_V1_KNOWLEDGE_ENABLED = 'true';
    await cleanup();
  });

  it('imports alleracweb skill as release 1, exercises releases & knowledge, then unmanages cleanly back to skill-file mode', async () => {
    const skillText = await currentSkillInstructions(DOMAIN);
    expect(skillText.length).toBeGreaterThan(20);
    expect(await isManagedDomain(DOMAIN)).toBe(false);

    // 1. Migrate: import current skill text as release 1 (idempotent)
    const r1 = await importSkillAsRelease(DOMAIN, user);
    expect(r1.version).toBe(1);
    expect(r1.instructions).toBe(skillText);
    expect(r1.active).toBe(true);
    expect(await isManagedDomain(DOMAIN)).toBe(true);
    expect((await importSkillAsRelease(DOMAIN, user)).id).toBe(r1.id);

    // 2. Draft -> publish v2 -> rollback to v1
    const draft = await getDraft(DOMAIN);
    await saveDraft(DOMAIN, 'S9 REHEARSAL v2 instructions for alleracweb.', draft.revision, user);
    const r2 = await publishDraft(DOMAIN, user);
    expect(r2.version).toBe(2);
    expect(await resolveReleaseInstructions(DOMAIN)).toBe('S9 REHEARSAL v2 instructions for alleracweb.');
    await rollbackTo(DOMAIN, r1.id, user);
    expect(await resolveReleaseInstructions(DOMAIN)).toBe(skillText);

    // 3. Knowledge revision staged in draft
    const docId = (await pool.query(
      `INSERT INTO documents (filename, file_type, file_size, uploaded_by, status, domain_slug, source_type)
       VALUES ('s9-alleracweb-doc.txt', 'text/plain', 30, $1, 'completed', $2, 'upload') RETURNING id`,
      [user, DOMAIN],
    )).rows[0].id;
    expect(await ensureKnowledgeState(DOMAIN)).not.toBeNull();
    expect(await stageDraftVersion(docId, DOMAIN, [{ chunkIndex: 0, content: 'S9 alleracweb draft doc', embedding: vec(5), tokenCount: 5 }], 'upload')).toBe(true);
    expect(await searchableRevision(DOMAIN)).not.toBeNull();

    // 4. Roll back the migration (unmanage): returns completely to skill-file & live-chunks behavior
    const un = await unmanageDomain(DOMAIN, user);
    expect(un.unmanaged).toBe(true);
    expect(await isManagedDomain(DOMAIN)).toBe(false);
    expect(await getActiveRelease(DOMAIN)).toBeNull();
    expect(await resolveReleaseInstructions(DOMAIN)).toBeNull();
    expect(await ensureKnowledgeState(DOMAIN)).toBeNull();
    expect(await searchableRevision(DOMAIN)).toBeNull();
    // Immutable history preserved
    expect((await listReleases(DOMAIN)).length).toBe(2);
  });
});
