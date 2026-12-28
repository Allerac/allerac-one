import { apiAuthError, apiData, apiInternalError } from '../../../../_lib/responses';
import { getActiveRelease, getDraft, listReleases } from '@/app/lib/v1-releases';
import { fetchUnitBridgeConfigure } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_CONFIGURE_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { requireReleaseAdmin } from '../_lib';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../_bridge';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:read',
      operation: 'GET /api/v1/manage/agents/:domain/releases',
      adminRef,
      privateMessage: PRIVATE_CONFIGURE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await fetchUnitBridgeConfigure(gate.unit, domain, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:read',
          operation: 'GET /api/v1/manage/agents/:domain/releases',
          adminRef,
          privateMessage: PRIVATE_CONFIGURE_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:read',
        operation: 'GET /api/v1/manage/agents/:domain/releases',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({
        draft: remote.data.draft,
        active: remote.data.active,
        releases: remote.data.releases,
      });
    }

    const [draft, active, releases] = await Promise.all([getDraft(domain), getActiveRelease(domain), listReleases(domain)]);
    return apiData({ draft, active, releases });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET releases failed', error);
  }
}
