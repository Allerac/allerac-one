import { requireApiPrincipal } from '../../_lib/auth';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../_lib/responses';
import { readBuildInfo } from '@/app/lib/build-info';
import {
  adminRefFromRequest,
  currentControlPlaneKeyId,
  isControlPlaneEnabled,
  runWithControlPlaneKey,
  isControlPlaneKind,
  writeControlPlaneAudit,
} from '@/app/lib/v1-control-plane';

export const dynamic = 'force-dynamic';

/**
 * V1 management path: live status of this Unit for main's control plane.
 * Only a control-plane principal key with manage:status may call it.
 * 404 while ALLERAC_V1_CONTROL_PLANE_ENABLED is not "true".
 */
export async function GET(request: Request): Promise<Response> {
  return runWithControlPlaneKey(() => handleStatus(request));
}

async function handleStatus(request: Request): Promise<Response> {
  if (!isControlPlaneEnabled()) return apiError('not_found', 'Not found', 404);
  // The management path accepts control-plane keys only, never a browser session.
  if (!request.headers.get('authorization')?.toLowerCase().startsWith('bearer ')) {
    return apiError('unauthorized', 'Unauthorized', 401);
  }
  const adminRef = adminRefFromRequest(request);
  const requestId = request.headers.get('x-request-id');
  let principalId: string | null = null;
  try {
    const principal = await requireApiPrincipal('manage:status', request);
    if (principal.type !== 'service' || !isControlPlaneKind(principal.principal.kind)) {
      await writeControlPlaneAudit({
        principalId: principal.type === 'service' ? principal.principal.id : null,
        keyId: currentControlPlaneKeyId(),
        adminRef,
        scope: 'manage:status',
        operation: 'status',
        outcome: 'denied',
        httpStatus: 403,
        requestId,
      });
      return apiError('forbidden', 'Only a control-plane principal may use the management path.', 403);
    }
    principalId = principal.principal.id;
    const buildInfo = await readBuildInfo();
    await writeControlPlaneAudit({
      principalId,
      keyId: currentControlPlaneKeyId(),
      adminRef,
      scope: 'manage:status',
      operation: 'status',
      outcome: 'ok',
      httpStatus: 200,
      requestId,
    });
    return apiData({
      status: 'ok',
      release: buildInfo.release,
      commit: buildInfo.commit,
      builtAt: buildInfo.date,
      principal: { id: principal.principal.id, name: principal.principal.name },
    }, { headers: { 'Cache-Control': 'no-store, max-age=0' } });
  } catch (error: unknown) {
    const authError = apiAuthError(error);
    if (authError) {
      await writeControlPlaneAudit({
        principalId,
        keyId: currentControlPlaneKeyId(),
        adminRef,
        scope: 'manage:status',
        operation: 'status',
        outcome: 'denied',
        httpStatus: authError.status,
        requestId,
      });
      return authError;
    }
    return apiInternalError('GET /api/v1/manage/status failed', error);
  }
}
