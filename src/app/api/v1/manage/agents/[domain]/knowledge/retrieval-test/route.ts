import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../../_lib/responses';
import { EmbeddingService } from '@/app/services/rag/embedding.service';
import { ensureKnowledgeState, listKnowledgeSources, retrievalTest } from '@/app/lib/v1-knowledge';
import { runUnitBridgeKnowledgeRetrievalTest } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_KNOWLEDGE_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { requireKnowledgeAdmin } from '../_guard';
import { EMBEDDINGS_UNAVAILABLE_MESSAGE, isServiceUnavailableError } from '@/app/lib/v1-unavailable';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../../_bridge';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

const schema = z.object({ query: z.string().min(1).max(2000), revision: z.enum(['draft', 'published']).default('draft') });

/** Shows which chunks the agent would find for a question, without generating an answer. */
export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'POST /api/v1/manage/agents/:domain/knowledge/retrieval-test',
      adminRef,
      privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;

    const parsed = schema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return apiError('validation_error', 'Invalid retrieval test', 400);

    if (gate.kind === 'live') {
      const remote = await runUnitBridgeKnowledgeRetrievalTest(gate.unit, adminRef, {
        domain,
        query: parsed.data.query,
        revision: parsed.data.revision,
      });
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'POST /api/v1/manage/agents/:domain/knowledge/retrieval-test',
          adminRef,
          privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'POST /api/v1/manage/agents/:domain/knowledge/retrieval-test',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData(remote.data);
    }

    const draft = await ensureKnowledgeState(domain);
    if (!draft) return apiError('not_managed', 'This agent has no managed knowledge yet.', 409);
    const list = await listKnowledgeSources(domain);
    const revision = parsed.data.revision === 'draft' ? draft : list.publishedRevisionId;
    if (!revision) return apiData({ revision: parsed.data.revision, hits: [] });
    const { embedding } = await new EmbeddingService().generateEmbedding(parsed.data.query);
    const hits = await retrievalTest(revision, domain, `[${embedding.join(',')}]`, 5);
    return apiData({ revision: parsed.data.revision, revisionId: revision, hits });
  } catch (error) {
    const authError = apiAuthError(error);
    if (authError) return authError;
    if (isServiceUnavailableError(error)) {
      console.error('[ControlApi] POST retrieval test failed: embeddings service unreachable');
      return apiError('embeddings_unavailable', EMBEDDINGS_UNAVAILABLE_MESSAGE, 503);
    }
    return apiInternalError('POST retrieval test failed', error);
  }
}
