/** @jest-environment node */
jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: {
    query: jest.fn(),
    connect: jest.fn(),
  },
}));

jest.mock('@/app/lib/v1-knowledge', () => ({
  searchableRevision: jest.fn(),
  isKnowledgeEnabled: jest.fn(() => true),
  tombstoneSource: jest.fn(),
  stageLiveDocumentImmediately: jest.fn(),
}));

jest.mock('@/app/lib/v1-releases', () => ({
  ensureInitialPrivateRelease: jest.fn(async () => true),
  isReleasesEnabled: jest.fn(() => true),
}));

jest.mock('@/app/lib/auth-session', () => {
  class UnauthorizedError extends Error {}
  class ForbiddenError extends Error {}
  return {
    UnauthorizedError,
    ForbiddenError,
    requireCurrentUser: jest.fn(),
    authenticationErrorResponse: jest.fn((err: unknown) => {
      if (err instanceof UnauthorizedError) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (err instanceof ForbiddenError) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      return null;
    }),
  };
});

jest.mock('@/modules/registry', () => ({
  isDomainEnabled: jest.fn(() => true),
}));

import pool from '@/app/clients/db';
import { searchableRevision } from '@/app/lib/v1-knowledge';
import { ensureInitialPrivateRelease } from '@/app/lib/v1-releases';
import { requireCurrentUser } from '@/app/lib/auth-session';
import { KnowledgeSearchService } from '@/app/services/knowledge/knowledge-search.service';
import { VectorSearchService } from '@/app/services/rag/vector-search.service';
import {
  deletePrivateKnowledgeDocument,
  PRIVATE_KNOWLEDGE_MAX_FILE_BYTES,
  uploadPrivateKnowledgeDocument,
  validatePrivateKnowledgeFile,
} from '@/app/services/private/private-knowledge.service';
import { GET as listKnowledgeRoute, POST as uploadKnowledgeRoute } from '@/app/api/v1/private/knowledge/route';
import { DELETE as deleteKnowledgeRoute } from '@/app/api/v1/private/knowledge/[id]/route';

const mockPool = pool as unknown as { query: jest.Mock; connect: jest.Mock };
const mockSearchableRevision = searchableRevision as jest.Mock;
const mockEnsureInitialPrivateRelease = ensureInitialPrivateRelease as jest.Mock;
const mockRequireCurrentUser = requireCurrentUser as jest.Mock;

const DOC_UUID = '11111111-1111-4111-8111-111111111111';
const MEMBER_A = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', is_admin: false };
const MEMBER_B = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', is_admin: false };
const ADMIN = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', is_admin: true };

const savedEnv = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...savedEnv };
  process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = 'true';
  process.env.ALLERAC_UNIT_MODE = 'private';
  process.env.ALLERAC_UNIT_DOMAIN = 'teamunit';
});

afterAll(() => {
  process.env = savedEnv;
});

describe('V2 Private Units — shared Unit knowledge search (Batch 3)', () => {
  it('KnowledgeSearchService with sharedUnitScope searches by domain + active revision without uploaded_by filter and excludes notes/memories/tombstones', async () => {
    mockSearchableRevision.mockResolvedValue('22222222-2222-4222-8222-222222222222');
    mockPool.query.mockResolvedValue({
      rows: [
        {
          document_id: DOC_UUID,
          content: 'Shared onboarding guide uploaded by Member A',
          similarity: 0.88,
          source_type: 'upload',
          filename: 'onboarding.md',
          domain_slug: 'teamunit',
          created_at: new Date().toISOString(),
          note_id: null,
          note_title: null,
          note_updated_at: null,
        },
      ],
    });

    const service = new KnowledgeSearchService({
      generateEmbedding: jest.fn(async () => ({ embedding: [0.1, 0.2, 0.3], model: 'nomic-embed-text', tokenCount: 3 })),
    });

    const result = await service.search(MEMBER_B, 'onboarding', {
      domainSlug: 'teamunit',
      sourceTypes: ['document', 'note', 'memory'],
      sharedUnitScope: true,
    });

    expect(result.semanticAvailable).toBe(true);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].title).toBe('onboarding.md');

    // Only one query (chunk search); no memory queries even though caller requested memory/note.
    expect(mockPool.query).toHaveBeenCalledTimes(1);
    const [sql, params] = mockPool.query.mock.calls[0];
    expect(sql).not.toContain('d.uploaded_by = $2');
    expect(sql).toContain('d.domain_slug = $5');
    expect(sql).toContain('knowledge_source_tombstones');
    expect(sql).not.toContain("WHERE ld.source_type = 'note'");
    expect(params[2]).toEqual(['upload', 'crawler']);
  });

  it('KnowledgeSearchService without sharedUnitScope preserves public-mode uploaded_by filter', async () => {
    mockSearchableRevision.mockResolvedValue(null);
    mockPool.query.mockResolvedValue({ rows: [] });

    const service = new KnowledgeSearchService({
      generateEmbedding: jest.fn(async () => ({ embedding: [0.1, 0.2], model: 'nomic-embed-text', tokenCount: 2 })),
    });

    await service.search(MEMBER_B, 'handbook', {
      domainSlug: 'publicunit',
      sourceTypes: ['document'],
    });

    const [sql] = mockPool.query.mock.calls[0];
    expect(sql).toContain('WHERE d.uploaded_by = $2');
  });

  it('VectorSearchService with sharedUnitScope searches by domain + active revision without uploaded_by filter', async () => {
    mockSearchableRevision.mockResolvedValue('33333333-3333-4333-8333-333333333333');
    mockPool.query.mockResolvedValue({
      rows: [
        {
          chunk_id: 'v1',
          document_id: DOC_UUID,
          content: 'Shared policy',
          distance: 0.15,
          metadata: {},
          document_filename: 'policy.pdf',
        },
      ],
    });

    const vectorService = new VectorSearchService({
      generateEmbedding: jest.fn(async () => ({ embedding: [0.5, 0.5], model: 'nomic-embed-text' })),
    } as never);

    const hits = await vectorService.searchSimilarChunks('policy', MEMBER_B.id, {
      domainSlug: 'teamunit',
      sharedUnitScope: true,
    });

    expect(hits).toHaveLength(1);
    expect(hits[0].documentFilename).toBe('policy.pdf');
    const [sql, params] = mockPool.query.mock.calls[0];
    expect(sql).not.toContain('d.uploaded_by');
    expect(sql).toContain('d.domain_slug = $2');
    expect(sql).toContain("d.source_type IN ('upload', 'crawler')");
    expect(sql).toContain('knowledge_source_tombstones');
    expect(params[1]).toBe('teamunit');
  });
});

describe('V2 Private Units — collaborative knowledge upload & delete (Batch 3)', () => {
  it('validates allowed extensions (.txt, .md, .pdf) and 20 MB size limit', () => {
    expect(validatePrivateKnowledgeFile({ name: 'notes.txt', size: 100 }).ok).toBe(true);
    expect(validatePrivateKnowledgeFile({ name: 'README.MD', size: 100 }).ok).toBe(true);
    expect(validatePrivateKnowledgeFile({ name: 'spec.pdf', size: 1024 }).ok).toBe(true);

    const badExt = validatePrivateKnowledgeFile({ name: 'script.html', size: 100 });
    expect(badExt.ok).toBe(false);
    if (!badExt.ok) expect(badExt.status).toBe(400);

    const empty = validatePrivateKnowledgeFile({ name: 'empty.txt', size: 0 });
    expect(empty.ok).toBe(false);

    const huge = validatePrivateKnowledgeFile({ name: 'huge.pdf', size: PRIVATE_KNOWLEDGE_MAX_FILE_BYTES + 1 });
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.status).toBe(413);
  });

  it('rejects uploads when per-member document count or storage quota is exceeded', async () => {
    process.env.PRIVATE_KNOWLEDGE_MAX_DOCS_PER_MEMBER = '2';
    mockPool.query.mockResolvedValueOnce({ rows: [{ doc_count: 2, total_bytes: 500 }] });

    const file = new File(['hello world'], 'guide.txt', { type: 'text/plain' });
    const countResult = await uploadPrivateKnowledgeDocument(MEMBER_A, file, { domain: 'teamunit' });
    expect(countResult.status).toBe('error');
    if (countResult.status === 'error') {
      expect(countResult.httpStatus).toBe(429);
      expect(countResult.code).toBe('quota_exceeded');
    }

    process.env.PRIVATE_KNOWLEDGE_MAX_DOCS_PER_MEMBER = '50';
    process.env.PRIVATE_KNOWLEDGE_MAX_BYTES_PER_MEMBER = '100';
    mockPool.query.mockResolvedValueOnce({ rows: [{ doc_count: 1, total_bytes: 95 }] });

    const bytesResult = await uploadPrivateKnowledgeDocument(MEMBER_A, file, { domain: 'teamunit' });
    expect(bytesResult.status).toBe('error');
    if (bytesResult.status === 'error') {
      expect(bytesResult.httpStatus).toBe(413);
      expect(bytesResult.code).toBe('quota_exceeded');
    }
  });

  it('bootstraps initial release, indexes immediately, and writes audit event on upload', async () => {
    mockPool.query
      .mockResolvedValueOnce({ rows: [{ doc_count: 0, total_bytes: 0 }] }) // quota check
      .mockResolvedValueOnce({ rows: [] }) // audit insert
      .mockResolvedValueOnce({
        rows: [
          {
            id: DOC_UUID,
            filename: 'handbook.md',
            file_type: 'md',
            file_size: 24,
            uploaded_by: MEMBER_A.id,
            uploaded_at: new Date().toISOString(),
            uploader_name: 'Alice',
            uploader_email: 'alice@example.com',
          },
        ],
      }); // listPrivateKnowledgeDocuments

    const docService = {
      extractTextFromFile: jest.fn(async () => 'Team handbook content'),
      createDocumentRecord: jest.fn(async () => DOC_UUID),
      processDocumentContent: jest.fn(async () => undefined),
    };

    const file = new File(['Team handbook content'], 'handbook.md', { type: 'text/markdown' });
    const res = await uploadPrivateKnowledgeDocument(MEMBER_A, file, {
      domain: 'teamunit',
      documentService: docService,
    });

    expect(res.status).toBe('ok');
    expect(mockEnsureInitialPrivateRelease).toHaveBeenCalledWith('teamunit', MEMBER_A.id);
    expect(docService.createDocumentRecord).toHaveBeenCalledWith(file, MEMBER_A.id, 'teamunit');
    expect(docService.processDocumentContent).toHaveBeenCalledWith(DOC_UUID, 'Team handbook content');
    expect(mockPool.query.mock.calls[1][0]).toContain('INSERT INTO unit_member_audit');
    expect(mockPool.query.mock.calls[1][1][2]).toBe('knowledge_uploaded');
  });

  it('enforces delete permissions: member deletes own doc, gets forbidden on others, admin deletes any with real actor audited', async () => {
    const deleteDocument = jest.fn(async () => undefined);

    // Member B trying to delete Member A's doc -> forbidden
    mockPool.query.mockResolvedValueOnce({
      rows: [{ id: DOC_UUID, filename: 'secret.md', uploaded_by: MEMBER_A.id }],
    });
    const forbidden = await deletePrivateKnowledgeDocument(MEMBER_B, DOC_UUID, {
      domain: 'teamunit',
      documentService: { deleteDocument },
    });
    expect(forbidden).toEqual({ status: 'forbidden' });
    expect(deleteDocument).not.toHaveBeenCalled();

    // Member A deleting own doc -> ok
    mockPool.query
      .mockResolvedValueOnce({
        rows: [{ id: DOC_UUID, filename: 'secret.md', uploaded_by: MEMBER_A.id }],
      })
      .mockResolvedValueOnce({ rows: [] }); // audit
    const ownOk = await deletePrivateKnowledgeDocument(MEMBER_A, DOC_UUID, {
      domain: 'teamunit',
      documentService: { deleteDocument },
    });
    expect(ownOk).toEqual({ status: 'ok' });
    expect(deleteDocument).toHaveBeenCalledWith(DOC_UUID, MEMBER_A.id, { actorId: MEMBER_A.id });

    // Admin deleting Member A's doc -> ok, passes owner id to deleteDocument and admin.id as actorId
    deleteDocument.mockClear();
    mockPool.query
      .mockResolvedValueOnce({
        rows: [{ id: DOC_UUID, filename: 'secret.md', uploaded_by: MEMBER_A.id }],
      })
      .mockResolvedValueOnce({ rows: [] }); // audit
    const adminOk = await deletePrivateKnowledgeDocument(ADMIN, DOC_UUID, {
      domain: 'teamunit',
      documentService: { deleteDocument },
    });
    expect(adminOk).toEqual({ status: 'ok' });
    expect(deleteDocument).toHaveBeenCalledWith(DOC_UUID, MEMBER_A.id, { actorId: ADMIN.id });
    const auditCall = mockPool.query.mock.calls[mockPool.query.mock.calls.length - 1];
    expect(auditCall[0]).toContain('INSERT INTO unit_member_audit');
    expect(auditCall[1][0]).toBe(ADMIN.id);
    expect(auditCall[1][1]).toBe(MEMBER_A.id);
    expect(auditCall[1][2]).toBe('knowledge_deleted');
  });

  it('returns 404 in public mode and 403 on cross-origin mutations for /api/v1/private/knowledge*', async () => {
    process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = 'false';
    process.env.ALLERAC_UNIT_MODE = 'public';

    const getRes = await listKnowledgeRoute();
    expect(getRes.status).toBe(404);

    const postRes = await uploadKnowledgeRoute(new Request('http://localhost/api/v1/private/knowledge', { method: 'POST' }));
    expect(postRes.status).toBe(404);

    const delRes = await deleteKnowledgeRoute(
      new Request(`http://localhost/api/v1/private/knowledge/${DOC_UUID}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: DOC_UUID }) },
    );
    expect(delRes.status).toBe(404);

    // Private mode cross-origin rejection
    process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = 'true';
    process.env.ALLERAC_UNIT_MODE = 'private';
    mockRequireCurrentUser.mockResolvedValue(MEMBER_A);

    const csrfDel = await deleteKnowledgeRoute(
      new Request(`http://localhost/api/v1/private/knowledge/${DOC_UUID}`, {
        method: 'DELETE',
        headers: { Origin: 'https://evil.example' },
      }),
      { params: Promise.resolve({ id: DOC_UUID }) },
    );
    expect(csrfDel.status).toBe(403);
  });
});
