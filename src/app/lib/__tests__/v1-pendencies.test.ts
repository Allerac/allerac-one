/** @jest-environment node */

import pool from '@/app/clients/db';
import { GET as getMonitorLogs, matchesAgentLog } from '@/app/api/v1/monitor/logs/route';
import { GET as getBenchQuestions, POST as postBenchQuestion } from '@/app/api/v1/monitor/benchmark/questions/route';
import { GET as getBenchRuns } from '@/app/api/v1/monitor/benchmark/runs/route';
import { addBenchmarkQuestion, deleteBenchmarkQuestion, listBenchmarkQuestions } from '@/app/lib/v1-benchmark';
import { listMonitorConversations } from '@/app/lib/v1-traces';
import {
  listKnowledgeSources,
  retrievalTest,
  setKnowledgeSourceDisabled,
  stageDraftVersion,
  tombstoneSource,
} from '@/app/lib/v1-knowledge';
import { getDraft, publishDraft, saveDraft, unmanageDomain } from '@/app/lib/v1-releases';

describe('V1 pendencies — flags off & pure helpers', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.ALLERAC_V1_TRACES_ENABLED;
    delete process.env.ALLERAC_V1_KNOWLEDGE_ENABLED;
    delete process.env.ALLERAC_V1_RELEASES_ENABLED;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  test('per-agent logs and benchmark endpoints return 404 when traces flag is off', async () => {
    expect((await getMonitorLogs(new Request('http://localhost/api/v1/monitor/logs?domain=alleracweb'))).status).toBe(404);
    expect((await getBenchQuestions(new Request('http://localhost/api/v1/monitor/benchmark/questions?domain=alleracweb'))).status).toBe(404);
    expect((await postBenchQuestion(new Request('http://localhost/api/v1/monitor/benchmark/questions', { method: 'POST', body: JSON.stringify({ domain: 'alleracweb', question: 'Hi?' }) }))).status).toBe(404);
    expect((await getBenchRuns(new Request('http://localhost/api/v1/monitor/benchmark/runs?domain=alleracweb'))).status).toBe(404);
  });

  test('matchesAgentLog matches both hyphenated and normalized domain slugs', () => {
    expect(matchesAgentLog({ id: 1, ts: '12:00:00.000', level: 'info', context: 'ChatRoute', message: 'alleracweb answered' }, 'allerac-web')).toBe(true);
    expect(matchesAgentLog({ id: 2, ts: '12:00:01.000', level: 'info', context: 'ChatRoute', message: 'openworld answered' }, 'alleracweb')).toBe(false);
  });
});

const DB_URL = process.env.V1_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb('V1 pendencies — DB integration (throwaway PostgreSQL)', () => {
  const domain = 'alleracweb';
  const savedEnv = { ...process.env };
  let adminUserId: string;
  let testDocId: string | null = null;
  let testQuestionId: string | null = null;

  beforeAll(async () => {
    process.env.ALLERAC_V1_TRACES_ENABLED = 'true';
    process.env.ALLERAC_V1_RELEASES_ENABLED = 'true';
    process.env.ALLERAC_V1_KNOWLEDGE_ENABLED = 'true';
    const u = await pool.query('SELECT id FROM users WHERE is_admin = TRUE ORDER BY created_at ASC LIMIT 1');
    adminUserId = String(u.rows[0].id);
  });

  afterAll(async () => {
    process.env = { ...savedEnv };
    if (testQuestionId) await deleteBenchmarkQuestion(testQuestionId).catch(() => {});
    if (testDocId) {
      await pool.query('DELETE FROM knowledge_source_tombstones WHERE document_id = $1', [testDocId]).catch(() => {});
      await pool.query('DELETE FROM knowledge_revision_items WHERE document_id = $1', [testDocId]).catch(() => {});
      await pool.query('DELETE FROM knowledge_document_versions WHERE document_id = $1', [testDocId]).catch(() => {});
      await pool.query('DELETE FROM documents WHERE id = $1', [testDocId]).catch(() => {});
    }
    await unmanageDomain(domain, adminUserId).catch(() => {});
    await pool.end();
  });

  test('benchmark reference questions CRUD round-trips', async () => {
    const q = await addBenchmarkQuestion(domain, 'What does Allerac build?', 'Mentions custom AI agents', adminUserId);
    testQuestionId = q.id;
    const list = await listBenchmarkQuestions(domain);
    expect(list.some((x) => x.id === q.id && x.question === 'What does Allerac build?')).toBe(true);
    expect(await deleteBenchmarkQuestion(q.id)).toBe(true);
    testQuestionId = null;
  });

  test('Monitor conversations date filter filters by from/to dates', async () => {
    const future = await listMonitorConversations({ domain, from: '2099-01-01', to: '2099-01-02' });
    expect(future).toHaveLength(0);
    const broad = await listMonitorConversations({ domain, from: '2020-01-01', to: '2099-12-31' });
    expect(Array.isArray(broad)).toBe(true);
  });

  test('Knowledge source disable excludes source from retrieval without deleting, and deletion still wins', async () => {
    // Ensure domain is managed with an active release so knowledge revisions are active.
    const d0 = await getDraft(domain);
    const d1 = await saveDraft(domain, 'Benchmark test instructions', d0.revision, adminUserId);
    await publishDraft(domain, adminUserId, { expectedRevision: d1.revision });

    const docRow = (await pool.query(
      `INSERT INTO documents (filename, file_type, file_size, uploaded_by, domain_slug, status, source_type)
       VALUES ('disable-test.txt', 'text/plain', 42, $1, $2, 'completed', 'upload')
       RETURNING id`,
      [adminUserId, domain],
    )).rows[0];
    testDocId = String(docRow.id);

    const vec = '[' + Array(768).fill(0.01).join(',') + ']';
    await stageDraftVersion(testDocId, domain, [{
      chunkIndex: 0,
      content: 'Unique disable-test knowledge snippet',
      embedding: vec,
      tokenCount: 6,
      metadata: null,
    }], 'upload');

    const before = await listKnowledgeSources(domain);
    const draftRevId = before.draftRevisionId!;
    const hitsBefore = await retrievalTest(draftRevId, domain, vec, 10);
    expect(hitsBefore.some((h) => h.documentId === testDocId)).toBe(true);

    // Disable without deleting: excluded from retrieval, still present in list!
    expect(await setKnowledgeSourceDisabled(domain, testDocId, true)).toBe(true);
    const afterDisable = await listKnowledgeSources(domain);
    const row = afterDisable.sources.find((s) => s.documentId === testDocId);
    expect(row?.disabledInDraft).toBe(true);
    expect(row?.deleted).toBe(false);
    const hitsDisabled = await retrievalTest(draftRevId, domain, vec, 10);
    expect(hitsDisabled.some((h) => h.documentId === testDocId)).toBe(false);

    // Re-enable in draft: retrievable again.
    expect(await setKnowledgeSourceDisabled(domain, testDocId, false)).toBe(true);
    const hitsReenabled = await retrievalTest(draftRevId, domain, vec, 10);
    expect(hitsReenabled.some((h) => h.documentId === testDocId)).toBe(true);

    // Deletion always wins: once tombstoned, cannot be re-enabled.
    expect(await tombstoneSource(testDocId, adminUserId)).toBe(true);
    expect(await setKnowledgeSourceDisabled(domain, testDocId, false)).toBe(false);
  });
});
