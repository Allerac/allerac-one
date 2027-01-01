import { apiAuthError, apiData, apiError, apiInternalError } from '../../../_lib/responses';
import { getMonitorConversation } from '@/app/lib/v1-traces';
import { requireMonitorAdmin, UUID } from '../../_lib';
import { isPrivateOrMisconfigured } from '@/app/lib/v2-private-units';
import { fetchUnitBridgeMonitorConversation } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_MONITOR_MESSAGE,
  auditControlPlaneRemoteCall,
  remoteFailureResponse,
  resolveRemoteBridgeAccess,
  unenrolledMessage,
} from '@/app/lib/control-plane-bridge-routing';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    if (isPrivateOrMisconfigured()) {
      return apiError('NOT_FOUND', 'Conversation not found', 404);
    }
    const { id } = await context.params;
    if (!UUID.test(id)) return apiError('validation_error', 'Invalid conversation id', 400);

    // V2.1 Batch 2: the Monitor UI passes ?domain=<unit>; remote Units are served by their own bridge.
    const remoteDomain = new URL(request.url).searchParams.get('domain');
    if (remoteDomain) {
      const access = await resolveRemoteBridgeAccess(remoteDomain);
      if (access.kind === 'remote') {
        const adminRef = admin.id;
        if (access.state === 'private') return apiError('private_unit', PRIVATE_MONITOR_MESSAGE, 403);
        if (access.state === 'unenrolled') return apiError('bridge_not_connected', unenrolledMessage(access.unit), 409);
        const remote = await fetchUnitBridgeMonitorConversation(access.unit, id, adminRef, { domain: access.unit });
        if (remote.ok) {
          await auditControlPlaneRemoteCall({ adminRef, scope: 'bridge:read', operation: 'GET monitor/conversations/:id', target: access.unit, outcome: 'ok', httpStatus: 200 });
          return apiData(remote.data);
        }
        const failure = remoteFailureResponse(access.unit, remote.kind, remote.message, remote.status);
        await auditControlPlaneRemoteCall({ adminRef, scope: 'bridge:read', operation: 'GET monitor/conversations/:id', target: access.unit, outcome: failure.status === 403 ? 'denied' : 'error', httpStatus: failure.status });
        return apiError(failure.code, failure.message, failure.status);
      }
    }

    const detail = await getMonitorConversation(id);
    if (!detail) return apiError('not_found', 'Conversation not found', 404);
    return apiData(detail);
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET monitor conversation failed', error);
  }
}
