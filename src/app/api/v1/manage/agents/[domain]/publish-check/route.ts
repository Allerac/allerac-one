import pool from '@/app/clients/db';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { loadV1DesktopData } from '@/app/lib/v1-desktop';
import { getAgentPause } from '@/app/lib/v1-agent-page';
import { resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import { runUnitBridgePublishCheck } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_PUBLISH_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../_bridge';

export const dynamic = 'force-dynamic';

const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

interface CheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

/** End-to-end readiness check for the Publish tab (no paid LLM calls). */
export async function POST(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  if (!isV1UiEnabled()) return apiError('not_found', 'Not found', 404);
  try {
    const user = await requireSessionAdmin();
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);

    const adminRef = user.email || user.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'POST /api/v1/manage/agents/:domain/publish-check',
      adminRef,
      privateMessage: PRIVATE_PUBLISH_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await runUnitBridgePublishCheck(gate.unit, domain, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'POST /api/v1/manage/agents/:domain/publish-check',
          adminRef,
          privateMessage: PRIVATE_PUBLISH_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'POST /api/v1/manage/agents/:domain/publish-check',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData(remote.data);
    }

    const checks: CheckItem[] = [];

    const desktop = await loadV1DesktopData();
    const agent = [...desktop.agents, ...(desktop.main ? [desktop.main] : [])].find((a) => a.name === domain);
    if (agent) {
      checks.push({
        name: 'Unit responds',
        ok: agent.status === 'running' && agent.reachable,
        detail: `status=${agent.status}, reachable=${agent.reachable}${agent.hostname ? `, host=${agent.hostname}` : ''}`,
      });
    } else {
      checks.push({ name: 'Unit responds', ok: true, detail: 'Running on local Allerac One instance' });
    }

    try {
      const m = await resolveChatModel({ userId: user.id, domainSlug: domain });
      checks.push({ name: 'Model configured', ok: true, detail: `${m.modelId} (${m.provider})` });
    } catch (e) {
      checks.push({ name: 'Model configured', ok: false, detail: e instanceof Error ? e.message : 'No model configured' });
    }

    try {
      const r = await pool.query(
        `SELECT COUNT(*) AS n,
                COUNT(*) FILTER (
                  WHERE d.status = 'completed'
                    AND EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)
                ) AS indexed
         FROM documents d
         WHERE d.domain_slug = $1 AND COALESCE(d.source_type, '') <> 'note'`,
        [domain],
      );
      const total = Number(r.rows[0]?.n ?? 0);
      const indexed = Number(r.rows[0]?.indexed ?? 0);
      checks.push({
        name: 'RAG store reachable',
        ok: true,
        detail: `${indexed} document(s) indexed${total !== indexed ? ` (${total} source(s) in Knowledge)` : ''}`,
      });
    } catch (e) {
      checks.push({ name: 'RAG store reachable', ok: false, detail: e instanceof Error ? e.message : 'RAG query failed' });
    }

    const pause = await getAgentPause(domain);
    checks.push({
      name: 'Public traffic active',
      ok: !pause.paused,
      detail: pause.paused ? 'Agent is currently paused' : 'Accepting public requests',
    });

    return apiData({ ok: checks.every((c) => c.ok), checks });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('POST publish-check failed', e);
  }
}
