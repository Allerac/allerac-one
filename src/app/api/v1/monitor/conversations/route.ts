import { apiAuthError, apiData, apiInternalError } from '../../_lib/responses';
import { listMonitorConversations } from '@/app/lib/v1-traces';
import { requireMonitorAdmin, UUID } from '../_lib';
import { isPrivateOrMisconfigured } from '@/app/lib/v2-private-units';
import { fetchUnitBridgeMonitorConversations } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_MONITOR_MESSAGE,
  auditControlPlaneRemoteCall,
  remoteFailureResponse,
  resolveRemoteBridgeAccess,
  unenrolledMessage,
  unreachableMessage,
} from '@/app/lib/control-plane-bridge-routing';
import { apiError } from '../../_lib/responses';

export const dynamic = 'force-dynamic';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    if (isPrivateOrMisconfigured()) {
      return apiData({ conversations: [], privateMode: true });
    }
    const q = new URL(request.url).searchParams;

    // V2.1 Batch 2: remote Unit Monitor via the Control Plane Bridge (never falls back to the local DB).
    const remoteDomain = q.get('domain');
    if (remoteDomain) {
      const access = await resolveRemoteBridgeAccess(remoteDomain);
      if (access.kind === 'remote') {
        const adminRef = admin.id;
        if (access.state === 'private') {
          return apiData({ conversations: [], privateMode: true, bridge: { state: 'private', message: PRIVATE_MONITOR_MESSAGE } });
        }
        if (access.state === 'unenrolled') {
          return apiError('bridge_not_connected', unenrolledMessage(access.unit), 409);
        }
        const apiKeyId = q.get('apiKeyId');
        const from = q.get('from');
        const to = q.get('to');
        const remote = await fetchUnitBridgeMonitorConversations(access.unit, adminRef, {
          domain: access.unit,
          apiKeyId: apiKeyId && UUID.test(apiKeyId) ? apiKeyId : null,
          flaggedOnly: q.get('flagged') === '1',
          errorsOnly: q.get('errors') === '1',
          from: from && DATE_RE.test(from) ? from : null,
          to: to && DATE_RE.test(to) ? to : null,
          limit: Number(q.get('limit')) || 50,
        });
        if (remote.ok) {
          await auditControlPlaneRemoteCall({ adminRef, scope: 'bridge:read', operation: 'GET monitor/conversations', target: access.unit, outcome: 'ok', httpStatus: 200 });
          return apiData({ conversations: remote.data.conversations, bridge: { state: 'live' } });
        }
        if (remote.kind === 'forbidden') {
          await auditControlPlaneRemoteCall({ adminRef, scope: 'bridge:read', operation: 'GET monitor/conversations', target: access.unit, outcome: 'denied', httpStatus: 403 });
          return apiData({ conversations: [], privateMode: true, bridge: { state: 'private', message: PRIVATE_MONITOR_MESSAGE } });
        }
        const failure = remoteFailureResponse(access.unit, remote.kind, remote.message, remote.status);
        await auditControlPlaneRemoteCall({ adminRef, scope: 'bridge:read', operation: 'GET monitor/conversations', target: access.unit, outcome: 'error', httpStatus: failure.status });
        if (remote.kind === 'unenrolled') return apiError('bridge_not_connected', unenrolledMessage(access.unit), 409);
        return apiError(failure.code, remote.kind === 'unreachable' || remote.kind === 'unknown_unit' ? unreachableMessage(access.unit) : failure.message, failure.status);
      }
    }
    const apiKeyId = q.get('apiKeyId');
    const from = q.get('from');
    const to = q.get('to');
    const conversations = await listMonitorConversations({
      domain: q.get('domain'),
      apiKeyId: apiKeyId && UUID.test(apiKeyId) ? apiKeyId : null,
      flaggedOnly: q.get('flagged') === '1',
      errorsOnly: q.get('errors') === '1',
      from: from && DATE_RE.test(from) ? from : null,
      to: to && DATE_RE.test(to) ? to : null,
      limit: Number(q.get('limit')) || 50,
    });
    return apiData({ conversations });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET monitor conversations failed', error);
  }
}
