import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';
import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { createAgentPublicApiKey, listAgentPublicApiKeys } from '@/app/lib/v1-agent-page';
import { createUnitBridgeKey, fetchUnitBridgeKeys } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_PUBLISH_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../_bridge';

export const dynamic = 'force-dynamic';
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const createSchema = z.object({ name: z.string().trim().min(1).max(100) });

export async function GET(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  if (!isV1UiEnabled()) return apiError('not_found', 'Not found', 404);
  try {
    const user = await requireSessionAdmin();
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);

    const adminRef = user.email || user.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:read',
      operation: 'GET /api/v1/manage/agents/:domain/keys',
      adminRef,
      privateMessage: PRIVATE_PUBLISH_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await fetchUnitBridgeKeys(gate.unit, domain, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:read',
          operation: 'GET /api/v1/manage/agents/:domain/keys',
          adminRef,
          privateMessage: PRIVATE_PUBLISH_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:read',
        operation: 'GET /api/v1/manage/agents/:domain/keys',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ apiKeys: remote.data.apiKeys });
    }

    return apiData({ apiKeys: await listAgentPublicApiKeys(domain) });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('GET agent keys failed', e);
  }
}

export async function POST(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  if (!isV1UiEnabled()) return apiError('not_found', 'Not found', 404);
  try {
    const user = await requireSessionAdmin();
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);

    const adminRef = user.email || user.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'POST /api/v1/manage/agents/:domain/keys',
      adminRef,
      privateMessage: PRIVATE_PUBLISH_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;

    const parsed = createSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid API key payload', 400, parsed.error.flatten());

    if (gate.kind === 'live') {
      const remote = await createUnitBridgeKey(gate.unit, adminRef, {
        domain,
        name: parsed.data.name,
      });
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'POST /api/v1/manage/agents/:domain/keys',
          adminRef,
          privateMessage: PRIVATE_PUBLISH_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'POST /api/v1/manage/agents/:domain/keys',
        target: domain,
        outcome: 'ok',
        httpStatus: 201,
      });
      const res = apiData(remote.data, { status: 201 });
      res.headers.set('Cache-Control', 'no-store');
      res.headers.set('Referrer-Policy', 'no-referrer');
      return res;
    }

    const created = await createAgentPublicApiKey(domain, parsed.data.name);
    const res = apiData(created, { status: 201 });
    res.headers.set('Cache-Control', 'no-store');
    res.headers.set('Referrer-Policy', 'no-referrer');
    return res;
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('POST agent key failed', e);
  }
}
