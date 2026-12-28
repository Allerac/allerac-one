import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { DraftConflictError, getDraft, saveDraft } from '@/app/lib/v1-releases';
import { fetchUnitBridgeConfigure, saveUnitBridgeConfigure } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_CONFIGURE_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { requireReleaseAdmin } from '../_lib';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../_bridge';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

const saveSchema = z.object({
  instructions: z.string().max(200_000),
  baseRevision: z.number().int().min(0),
  tools: z.record(z.string(), z.boolean()).optional(),
  rules: z.object({
    forbiddenTopics: z.string().max(4000).optional(),
    language: z.string().max(100).optional(),
    piinoProtection: z.boolean().optional(),
    dontKnowMessage: z.string().max(2000).optional(),
    ragOnly: z.boolean().optional(),
  }).optional(),
  model: z.object({
    primaryModelId: z.string().min(1).max(200).nullable().optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    maxTokens: z.number().int().min(64).max(128000).nullable().optional(),
  }).optional(),
});

export async function GET(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:read',
      operation: 'GET /api/v1/manage/agents/:domain/draft',
      adminRef,
      privateMessage: PRIVATE_CONFIGURE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;
    if (gate.kind === 'live') {
      const remote = await fetchUnitBridgeConfigure(gate.unit, domain, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:read',
          operation: 'GET /api/v1/manage/agents/:domain/draft',
          adminRef,
          privateMessage: PRIVATE_CONFIGURE_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:read',
        operation: 'GET /api/v1/manage/agents/:domain/draft',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ draft: remote.data.draft });
    }

    return apiData({ draft: await getDraft(domain) });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET draft failed', error);
  }
}

export async function PUT(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'PUT /api/v1/manage/agents/:domain/draft',
      adminRef,
      privateMessage: PRIVATE_CONFIGURE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;

    const parsed = saveSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid draft payload', 400, parsed.error.flatten());

    if (gate.kind === 'live') {
      const remote = await saveUnitBridgeConfigure(gate.unit, adminRef, {
        domain,
        instructions: parsed.data.instructions,
        baseRevision: parsed.data.baseRevision,
        tools: parsed.data.tools,
        rules: parsed.data.rules,
        model: parsed.data.model,
      });
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'PUT /api/v1/manage/agents/:domain/draft',
          adminRef,
          privateMessage: PRIVATE_CONFIGURE_MESSAGE,
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'PUT /api/v1/manage/agents/:domain/draft',
        target: domain,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ draft: remote.data.draft });
    }

    const draft = await saveDraft(domain, parsed.data.instructions, parsed.data.baseRevision, admin.id, {
      tools: parsed.data.tools,
      rules: parsed.data.rules,
      model: parsed.data.model,
    });
    return apiData({ draft });
  } catch (error) {
    if (error instanceof DraftConflictError) {
      return apiError('draft_conflict', error.message, 409, { draft: error.current });
    }
    return apiAuthError(error) ?? apiInternalError('PUT draft failed', error);
  }
}
