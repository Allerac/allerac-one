import { z } from 'zod';
import pool from '@/app/clients/db';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../../../_lib/responses';
import { DocumentService } from '@/app/services/rag/document.service';
import { EmbeddingService } from '@/app/services/rag/embedding.service';
import { listKnowledgeSources, setKnowledgeSourceDisabled } from '@/app/lib/v1-knowledge';
import {
  deleteUnitBridgeKnowledge,
  setUnitBridgeKnowledgeDisabled,
} from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_KNOWLEDGE_MESSAGE,
  auditControlPlaneRemoteCall,
} from '@/app/lib/control-plane-bridge-routing';
import { requireKnowledgeAdmin } from '../../_guard';
import { bridgeFailureToResponse, checkRemoteManageAccess } from '../../../_bridge';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string; id: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const patchSchema = z.object({ disabled: z.boolean() });

/** Disables or re-enables a source in the draft revision without deleting it. Deletion always wins. */
export async function PATCH(request: Request, context: Context): Promise<Response> {
  try {
    const { domain, id } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;
    if (!UUID.test(id)) return apiError('validation_error', 'Invalid source id', 400);

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'PATCH /api/v1/manage/agents/:domain/knowledge/sources/:id',
      adminRef,
      privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;

    const parsed = patchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid payload', 400, parsed.error.flatten());

    if (gate.kind === 'live') {
      const remote = await setUnitBridgeKnowledgeDisabled(gate.unit, adminRef, {
        domain,
        sourceId: id,
        disabled: parsed.data.disabled,
      });
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'PATCH /api/v1/manage/agents/:domain/knowledge/sources/:id',
          adminRef,
          privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
          notFoundMessage: 'Source not found in draft (or already deleted)',
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'PATCH /api/v1/manage/agents/:domain/knowledge/sources/:id',
        target: `${domain}:${id}`,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ knowledge: remote.data.knowledge });
    }

    const ok = await setKnowledgeSourceDisabled(domain, id, parsed.data.disabled);
    if (!ok) return apiError('not_found', 'Source not found in draft (or already deleted)', 404);
    return apiData({ knowledge: await listKnowledgeSources(domain) });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('PATCH knowledge source failed', error);
  }
}

/** Deletes a source. Deletion always wins: no rollback restores it. */
export async function DELETE(request: Request, context: Context): Promise<Response> {
  try {
    const { domain, id } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;
    if (!UUID.test(id)) return apiError('validation_error', 'Invalid source id', 400);

    const adminRef = admin.email || admin.id;
    const gate = await checkRemoteManageAccess(domain, request, {
      scope: 'bridge:write',
      operation: 'DELETE /api/v1/manage/agents/:domain/knowledge/sources/:id',
      adminRef,
      privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
    });
    if (gate.kind === 'response') return gate.response;

    if (gate.kind === 'live') {
      const remote = await deleteUnitBridgeKnowledge(gate.unit, domain, id, adminRef);
      if (!remote.ok) {
        return bridgeFailureToResponse(gate.unit, remote, {
          scope: 'bridge:write',
          operation: 'DELETE /api/v1/manage/agents/:domain/knowledge/sources/:id',
          adminRef,
          privateMessage: PRIVATE_KNOWLEDGE_MESSAGE,
          notFoundMessage: 'Source not found',
        });
      }
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'DELETE /api/v1/manage/agents/:domain/knowledge/sources/:id',
        target: `${domain}:${id}`,
        outcome: 'ok',
        httpStatus: 200,
      });
      return apiData({ knowledge: remote.data.knowledge });
    }

    const doc = (await pool.query(
      `SELECT uploaded_by FROM documents WHERE id = $1 AND domain_slug = $2 AND source_type <> 'note'`,
      [id, domain],
    )).rows[0];
    if (!doc) return apiError('not_found', 'Source not found', 404);
    await new DocumentService(new EmbeddingService()).deleteDocument(id, doc.uploaded_by);
    return apiData({ knowledge: await listKnowledgeSources(domain) });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('DELETE knowledge source failed', error);
  }
}
