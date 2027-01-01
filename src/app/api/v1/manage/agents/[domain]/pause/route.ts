import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { getAgentPause, isAgentPauseEnabled, setAgentPause } from '@/app/lib/v1-agent-page';
import { fetchUnitBridgePause, setUnitBridgePause } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_PAUSE_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../_bridge';

const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const bodySchema = z.object({
  paused: z.boolean(),
  customMessage: z.string().max(2000).nullable().optional(),
});

function enabled(): boolean {
  return isV1UiEnabled() || isAgentPauseEnabled();
}

export async function GET(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  if (!enabled()) return apiError('not_found', 'Not found', 404);
  try {
    const user = await requireSessionAdmin();
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);

    const adminRef = user.email || user.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:read',
      operation: 'GET /api/v1/manage/agents/:domain/pause',
      adminRef,
      privateMessage: PRIVATE_PAUSE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await fetchUnitBridgePause(gate.unit, domain, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:read',
          operation: 'GET /api/v1/manage/agents/:domain/pause',
          adminRef,
          privateMessage: PRIVATE_PAUSE_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:read',
        operation: 'GET /api/v1/manage/agents/:domain/pause',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ pause: remote.data.pause });
    }

    return apiData({ pause: await getAgentPause(domain) });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('GET /api/v1/manage/agents/:domain/pause failed', e);
  }
}

export async function PUT(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  if (!enabled()) return apiError('not_found', 'Not found', 404);
  try {
    const user = await requireSessionAdmin();
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid payload', 400, parsed.error.flatten());

    const adminRef = user.email || user.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'PUT /api/v1/manage/agents/:domain/pause',
      adminRef,
      privateMessage: PRIVATE_PAUSE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await setUnitBridgePause(gate.unit, adminRef, {
        domain,
        paused: parsed.data.paused,
        customMessage: parsed.data.customMessage ?? null,
      });
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'PUT /api/v1/manage/agents/:domain/pause',
          adminRef,
          privateMessage: PRIVATE_PAUSE_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'PUT /api/v1/manage/agents/:domain/pause',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ pause: remote.data.pause });
    }

    const pause = await setAgentPause(domain, parsed.data.paused, parsed.data.customMessage ?? null, user.id);
    return apiData({ pause });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('PUT /api/v1/manage/agents/:domain/pause failed', e);
  }
}
