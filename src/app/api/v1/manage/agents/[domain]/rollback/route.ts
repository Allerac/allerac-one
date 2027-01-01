import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { rollbackTo } from '@/app/lib/v1-releases';
import { rollbackUnitBridgeRelease } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_PUBLISH_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { requireReleaseAdmin } from '../_lib';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../_bridge';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

const rollbackSchema = z.object({ releaseId: z.string().uuid() });

export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'POST /api/v1/manage/agents/:domain/rollback',
      adminRef,
      privateMessage: PRIVATE_PUBLISH_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;

    const parsed = rollbackSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid rollback payload', 400, parsed.error.flatten());

    if (gate.kind === 'live') {
      const remote = await rollbackUnitBridgeRelease(gate.unit, adminRef, {
        domain,
        releaseId: parsed.data.releaseId,
      });
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'POST /api/v1/manage/agents/:domain/rollback',
          adminRef,
          privateMessage: PRIVATE_PUBLISH_MESSAGE,
          notFoundMessage: 'Release not found',
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'POST /api/v1/manage/agents/:domain/rollback',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ release: remote.data.release });
    }

    const release = await rollbackTo(domain, parsed.data.releaseId, admin.id);
    if (!release) return apiError('not_found', 'Release not found', 404);
    return apiData({ release });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST rollback failed', error);
  }
}
