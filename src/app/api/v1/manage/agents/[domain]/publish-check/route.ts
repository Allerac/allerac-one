import pool from '@/app/clients/db';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireApiUser } from '@/app/api/v1/_lib/auth';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { loadV1DesktopData } from '@/app/lib/v1-desktop';
import { getAgentPause } from '@/app/lib/v1-agent-page';
import { resolveChatModel } from '@/app/services/llm/chat-model-resolver';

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
    const user = await requireApiUser('manage:read', request);
    if (!user.isAdmin) return apiError('forbidden', 'Admin access required', 403);
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);

    const checks: CheckItem[] = [];

    // 1. Unit / inventory status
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

    // 2. Model configured
    try {
      const m = await resolveChatModel({ userId: user.id, domainSlug: domain });
      checks.push({ name: 'Model configured', ok: true, detail: `${m.modelId} (${m.provider})` });
    } catch (e) {
      checks.push({ name: 'Model configured', ok: false, detail: e instanceof Error ? e.message : 'No model configured' });
    }

    // 3. RAG / Knowledge store reachable
    try {
      const r = await pool.query('SELECT COUNT(*) AS n FROM rag_documents WHERE domain_slug = $1', [domain]);
      checks.push({ name: 'RAG store reachable', ok: true, detail: `${Number(r.rows[0]?.n ?? 0)} document(s) indexed` });
    } catch (e) {
      checks.push({ name: 'RAG store reachable', ok: false, detail: e instanceof Error ? e.message : 'RAG query failed' });
    }

    // 4. Pause state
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
