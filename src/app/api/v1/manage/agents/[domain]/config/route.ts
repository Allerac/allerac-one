import { apiAuthError, apiData, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireReleaseAdmin } from '../_lib';
import { loadAgentConfigData } from '@/app/lib/v1-agent-page';
import { fetchUnitBridgeConfigure } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_CONFIGURE_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../_bridge';

export const dynamic = 'force-dynamic';

/** Read-only Configure metadata (skillId, tool catalog, available models, budget). Draft edits go through PUT /draft. */
export async function GET(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  try {
    const { domain } = await ctx.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:read',
      operation: 'GET /api/v1/manage/agents/:domain/config',
      adminRef,
      privateMessage: PRIVATE_CONFIGURE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await fetchUnitBridgeConfigure(gate.unit, domain, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:read',
          operation: 'GET /api/v1/manage/agents/:domain/config',
          adminRef,
          privateMessage: PRIVATE_CONFIGURE_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:read',
        operation: 'GET /api/v1/manage/agents/:domain/config',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ config: remote.data.config });
    }

    return apiData({ config: await loadAgentConfigData(domain) });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('GET agent config failed', e);
  }
}
