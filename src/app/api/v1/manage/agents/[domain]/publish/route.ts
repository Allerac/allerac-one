import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { DraftConflictError, PublishValidationError, publishDraft } from '@/app/lib/v1-releases';
import { publishUnitBridgeDraft } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_PUBLISH_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { requireReleaseAdmin } from '../_lib';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../_bridge';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

const publishSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(120).optional().nullable(),
  expectedRevision: z.number().int().min(0).optional().nullable(),
  baseRevision: z.number().int().min(0).optional().nullable(),
  note: z.string().max(500).optional().nullable(),
});

export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'POST /api/v1/manage/agents/:domain/publish',
      adminRef,
      privateMessage: PRIVATE_PUBLISH_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;

    const text = await request.text();
    let raw: unknown = {};
    if (text) {
      try {
        raw = JSON.parse(text);
      } catch {
        return apiError('validation_error', 'Invalid publish payload', 400);
      }
    }
    const parsed = publishSchema.safeParse(raw);
    if (!parsed.success) return apiError('validation_error', 'Invalid publish payload', 400, parsed.error.flatten());

    const expectedRevision = parsed.data.expectedRevision ?? parsed.data.baseRevision ?? null;

    if (gate.kind === 'live') {
      const remote = await publishUnitBridgeDraft(gate.unit, adminRef, {
        domain,
        expectedRevision,
        idempotencyKey: parsed.data.idempotencyKey ?? null,
        note: parsed.data.note ?? null,
      });
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'POST /api/v1/manage/agents/:domain/publish',
          adminRef,
          privateMessage: PRIVATE_PUBLISH_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'POST /api/v1/manage/agents/:domain/publish',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ release: remote.data.release });
    }

    const release = await publishDraft(domain, admin.id, {
      idempotencyKey: parsed.data.idempotencyKey ?? null,
      expectedRevision,
      note: parsed.data.note ?? null,
    });
    return apiData({ release });
  } catch (error) {
    if (error instanceof DraftConflictError) {
      return apiError('draft_conflict', error.message, 409, { draft: error.current });
    }
    if (error instanceof PublishValidationError) {
      return apiError('validation_error', error.message, 400);
    }
    if (error instanceof Error && error.message.includes('no instructions')) {
      return apiError('validation_error', error.message, 400);
    }
    return apiAuthError(error) ?? apiInternalError('POST publish failed', error);
  }
}
