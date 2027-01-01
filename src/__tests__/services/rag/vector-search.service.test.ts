import pool from '@/app/clients/db';
import { VectorSearchService } from '@/app/services/rag/vector-search.service';
import type { EmbeddingService } from '@/app/services/rag/embedding.service';

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: { query: jest.fn() },
}));

jest.mock('@/app/lib/v1-knowledge', () => ({
  searchableRevision: jest.fn(async () => null),
}));

describe('VectorSearchService log hygiene', () => {
  const mockQuery = (pool as unknown as { query: jest.Mock }).query;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('logs only safe metadata (queryLength, domainSlug) and never raw query text', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const embeddingService = {
      generateEmbedding: jest.fn(async () => ({ embedding: [0.1, 0.2, 0.3] })),
    } as unknown as EmbeddingService;

    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          chunk_id: 'c1',
          document_id: 'd1',
          content: 'Safe chunk',
          distance: 0.2,
          metadata: {},
          document_filename: 'faq.md',
        },
      ],
    });

    const service = new VectorSearchService(embeddingService);
    const sensitiveQuery = 'My SSN is 123-45-6789 and email is secret@example.com';

    const results = await service.searchSimilarChunks(sensitiveQuery, 'user-1', {
      domainSlug: 'alleracweb',
      limit: 3,
    });

    expect(results).toHaveLength(1);

    const allLogOutput = logSpy.mock.calls.map((args) => JSON.stringify(args)).join('\n');
    expect(allLogOutput).not.toContain('123-45-6789');
    expect(allLogOutput).not.toContain('secret@example.com');
    expect(allLogOutput).not.toContain('My SSN');

    expect(logSpy).toHaveBeenCalledWith(
      '[RAG] searchSimilarChunks:',
      expect.objectContaining({
        queryLength: sensitiveQuery.length,
        domainSlug: 'alleracweb',
        userId: 'user-1',
        limit: 3,
      }),
    );

    logSpy.mockRestore();
  });
});
