import { apiAuthError, apiData, apiInternalError } from '../../../../../_lib/responses';
import { enqueueReindex, latestReindexJob, runReindexJobs } from '@/app/lib/v1-knowledge';
import {
  enqueueUnitBridgeKnowledgeReindex,
  fetchUnitBridgeKnowledge,
} from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_KNOWLEDGE_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { requireKnowledgeAdmin } from '../_guard';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../../_bridge';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:read',
      operation: 'GET /api/v1/manage/agents/:domain/knowledge/reindex',
      adminRef,
      privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await fetchUnitBridgeKnowledge(gate.unit, domain, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:read',
          operation: 'GET /api/v1/manage/agents/:domain/knowledge/reindex',
          adminRef,
          privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
        });
      }
      return apiData({ reindex: remote.data.knowledge.reindex });
    }

    return apiData({ reindex: await latestReindexJob(domain) });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET reindex failed', error);
  }
}

/** Queues a local re-index of the agent's knowledge and starts working on it. */
export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'POST /api/v1/manage/agents/:domain/knowledge/reindex',
      adminRef,
      privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await enqueueUnitBridgeKnowledgeReindex(gate.unit, domain, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'POST /api/v1/manage/agents/:domain/knowledge/reindex',
          adminRef,
          privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'POST /api/v1/manage/agents/:domain/knowledge/reindex',
        target: domain,
        outcome: 'ok',
        httpStatus: 202,
      });
      return apiData({ reindex: remote.data.reindex }, { status: 202 });
    }

    const job = await enqueueReindex(domain, admin.id);
    void runReindexJobs();
    return apiData({ reindex: job }, { status: 202 });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST reindex failed', error);
  }
}
