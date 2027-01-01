/**
 * Chat auto-RAG context. With KNOWLEDGE_UNIFIED_RAG on (default) it injects
 * the top notes, documents and memories of the conversation's domain from the
 * unified knowledge search; otherwise, for public domains, or when the
 * unified search fails or has no embeddings, it uses the previous
 * document-chunk search unchanged.
 *
 * Public domains never get memories: their conversations come from website
 * visitors on a shared service account.
 */

import pool from '@/app/clients/db';
import { EmbeddingService } from '@/app/services/rag/embedding.service';
import { VectorSearchService } from '@/app/services/rag/vector-search.service';
import { isUnifiedRagEnabled } from './knowledge-flags';
import { formatKnowledgeContext, getKnowledgeSearchService } from './knowledge-search.service';

export const CHAT_RAG_LIMIT = 5;
export const CHAT_RAG_MIN_SIMILARITY = 0.3;
const NO_CONTEXT = 'No relevant documents found in the knowledge base.';

export interface ChatKnowledgeContextInput {
  userId: string;
  isAdmin?: boolean;
  query: string;
  /** Conversation domain, already authorized by the chat route. Null searches accessible domains. */
  domainSlug: string | null;
  /** Bot scope (multi-bot PR 3): shared rows, the notes vault, and whether memories are read at all. */
  includeShared?: boolean;
  includeNotes?: boolean;
  memories?: boolean;
  publicDomain?: boolean;
  /** Private Units V2.0: restrict unified RAG strictly to uploaded documents (no notes, no memories). */
  documentsOnly?: boolean;
  /** Private Units V2.0: search all Unit documents by domain + active revision regardless of uploader. */
  sharedUnitScope?: boolean;
  /** Career public chat only: published documents from an admin or the Control Plane admin bridge. */
  careerPublishedOnly?: boolean;
}

export async function loadChatKnowledgeContext(input: ChatKnowledgeContextInput): Promise<string> {
  if (isUnifiedRagEnabled() && !input.publicDomain && !input.careerPublishedOnly) {
    try {
      const result = await getKnowledgeSearchService().search(
        { id: input.userId, is_admin: input.isAdmin === true },
        input.query,
        {
          domainSlug: input.domainSlug,
          includeShared: input.includeShared,
          includeNotes: input.includeNotes,
          ...(input.sharedUnitScope === true ? { sharedUnitScope: true } : {}),
          ...(input.documentsOnly === true
            ? { sourceTypes: ['document'] }
            : input.memories === false
              ? { sourceTypes: ['note', 'document'] }
              : {}),
          limit: CHAT_RAG_LIMIT,
          minSimilarity: CHAT_RAG_MIN_SIMILARITY,
        },
      );
      if (result.semanticAvailable) {
        return result.hits.length > 0 ? formatKnowledgeContext(result.hits) : NO_CONTEXT;
      }
    } catch (error) {
      console.warn('[KnowledgeRAG] Unified search failed, using document search:', error instanceof Error ? error.message : error);
    }
  }
  const vectorService = new VectorSearchService(new EmbeddingService());
  if (input.documentsOnly === true) {
    return loadDocumentsOnlyFallbackContext(vectorService, input);
  }
  return vectorService.getRelevantContext(input.query, input.userId, { domainSlug: input.domainSlug });
}

/**
 * Legacy document-chunk fallback restricted to real documents. Notes are stored
 * in the documents table with source_type = 'note', and search_document_chunks
 * does not exclude them, so with documentsOnly the hits are re-checked against
 * documents.source_type and anything that is not 'upload' or 'crawler' (notes,
 * unknown or missing rows) is dropped. Fails closed to no context on lookup errors.
 */
async function loadDocumentsOnlyFallbackContext(
  vectorService: VectorSearchService,
  input: ChatKnowledgeContextInput,
): Promise<string> {
  const careerOnly = input.careerPublishedOnly === true;
  const results = await vectorService.searchSimilarChunks(input.query, input.userId, {
    domainSlug: input.domainSlug,
    ...(input.sharedUnitScope === true ? { sharedUnitScope: true } : {}),
    ...(careerOnly ? { requireRevision: true } : {}),
  });
  if (results.length === 0) return NO_CONTEXT;

  let allowedIds: Set<string>;
  try {
    const documentIds = [...new Set(results.map((result) => result.documentId))];
    const rows = careerOnly
      ? await pool.query(
        `SELECT d.id, d.source_type
         FROM documents d
         JOIN users u ON u.id = d.uploaded_by
         WHERE d.id = ANY($1::uuid[])
           AND d.domain_slug = 'career'
           AND d.status = 'completed'
           AND d.source_type IN ('upload', 'crawler')
           AND NOT EXISTS (SELECT 1 FROM knowledge_source_tombstones t WHERE t.document_id = d.id)
           AND (
             u.is_admin = true
             OR (u.is_service_account = true AND u.email = 'control-plane-test@service.allerac.invalid')
           )`,
        [documentIds],
      )
      : await pool.query(
        'SELECT id, source_type FROM documents WHERE id = ANY($1::uuid[])',
        [documentIds],
      );
    allowedIds = new Set(
      rows.rows
        .filter((row: { source_type?: string | null }) => row.source_type === 'upload' || row.source_type === 'crawler')
        .map((row: { id: string }) => String(row.id)),
    );
  } catch (error) {
    console.warn('[KnowledgeRAG] Document source check failed, dropping fallback context:', error instanceof Error ? error.message : error);
    return NO_CONTEXT;
  }
  const documents = results.filter((result) => allowedIds.has(String(result.documentId)));
  if (documents.length === 0) return NO_CONTEXT;

  const contextParts = documents.map((result, index) => {
    return `[Document ${index + 1}: ${result.documentFilename || 'Unknown'} (Relevance: ${(result.similarity * 100).toFixed(1)}%)]
${result.content}`;
  });

  const instruction = careerOnly
    ? "Please use the above context to answer the user's question. If the context doesn't contain relevant information, say that you do not know."
    : "Please use the above context to answer the user's question. If the context doesn't contain relevant information, acknowledge that and use your general knowledge.";

  return `RELEVANT KNOWLEDGE BASE CONTEXT:

${contextParts.join('\n\n---\n\n')}

${instruction}`;
}
