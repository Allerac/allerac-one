import { apiError } from '@/app/api/v1/_lib/responses';
import type { BridgeErrorKind } from '@/app/lib/control-plane-bridge-client';
import {
  auditControlPlaneRemoteCall,
  remoteFailureResponse,
  resolveRemoteBridgeAccess,
} from '@/app/lib/control-plane-bridge-routing';
import { isSameOriginRequest } from '@/app/lib/v2-private-units';

export type RemoteManageGate =
  | { kind: 'local' }
  | { kind: 'live'; unit: string }
  | { kind: 'response'; response: Response };

export async function checkRemoteManageAccess(
  domain: string,
  request: Request,
  options: {
    scope: 'bridge:read' | 'bridge:write';
    operation: string;
    adminRef: string;
    privateMessage: string;
  },
): Promise<RemoteManageGate> {
  const access = await resolveRemoteBridgeAccess(domain);
  if (access.kind !== 'remote') return { kind: 'local' };

  const deny = async (status: number, code: string, message: string) => {
    await auditControlPlaneRemoteCall({
      adminRef: options.adminRef,
      scope: options.scope,
      operation: options.operation,
      target: domain,
      outcome: status >= 500 ? 'error' : 'denied',
      httpStatus: status,
    });
    return { kind: 'response' as const, response: apiError(code, message, status) };
  };

  if (options.scope === 'bridge:write' && !isSameOriginRequest(request)) {
    return deny(403, 'forbidden', 'Cross-origin request rejected');
  }
  if (access.state === 'private') {
    return deny(403, 'private_unit', options.privateMessage);
  }
  if (access.state === 'unenrolled') {
    return deny(409, 'bridge_not_connected', access.message);
  }
  if (access.state === 'unreachable') {
    return deny(502, 'unit_unreachable', access.message);
  }
  return { kind: 'live', unit: access.unit };
}

export async function bridgeFailureToResponse(
  unit: string,
  result: { kind: BridgeErrorKind; status?: number; code?: string; message: string; details?: unknown },
  options: {
    scope: 'bridge:read' | 'bridge:write';
    operation: string;
    adminRef: string;
    privateMessage: string;
    notFoundMessage?: string;
  },
): Promise<Response> {
  const mapped = remoteFailureResponse(unit, result.kind, result.message, result.status, {
    privateMessage: options.privateMessage,
    notFoundMessage: options.notFoundMessage,
    code: result.code,
  });
  await auditControlPlaneRemoteCall({
    adminRef: options.adminRef,
    scope: options.scope,
    operation: options.operation,
    target: unit,
    outcome: mapped.status >= 500 ? 'error' : 'denied',
    httpStatus: mapped.status,
  });
  return apiError(mapped.code, mapped.message, mapped.status, result.details);
}
