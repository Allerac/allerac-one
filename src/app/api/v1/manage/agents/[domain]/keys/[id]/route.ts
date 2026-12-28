import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { revokeAgentPublicApiKey } from '@/app/lib/v1-agent-page';
import { revokeUnitBridgeKey } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_PUBLISH_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../../_bridge';

export const dynamic = 'force-dynamic';
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(
  request: Request,
  ctx: { params: Promise<{ domain: string; id: string }> },
): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  if (!isV1UiEnabled()) return apiError('not_found', 'Not found', 404);
  try {
    const user = await requireSessionAdmin();
    const { domain, id } = await ctx.params;
    if (!DOMAIN_RE.test(domain) || !UUID_RE.test(id)) return apiError('validation_error', 'Invalid parameters', 400);

    const adminRef = user.email || user.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'DELETE /api/v1/manage/agents/:domain/keys/:id',
      adminRef,
      privateMessage: PRIVATE_PUBLISH_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await revokeUnitBridgeKey(gate.unit, domain, id, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'DELETE /api/v1/manage/agents/:domain/keys/:id',
          adminRef,
          privateMessage: PRIVATE_PUBLISH_MESSAGE,
          notFoundMessage: 'API key not found',
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'DELETE /api/v1/manage/agents/:domain/keys/:id',
        target: `${domain}:${id}`,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ revoked: true });
    }

    const ok = await revokeAgentPublicApiKey(domain, id);
    if (!ok) return apiError('not_found', 'API key not found', 404);
    return apiData({ revoked: true });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('DELETE agent key failed', e);
  }
}
