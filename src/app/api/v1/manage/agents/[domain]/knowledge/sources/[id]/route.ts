import { z } from 'zod';
import pool from '@/app/clients/db';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../../../_lib/responses';
import { DocumentService } from '@/app/services/rag/document.service';
import { EmbeddingService } from '@/app/services/rag/embedding.service';
import { listKnowledgeSources, setKnowledgeSourceDisabled } from '@/app/lib/v1-knowledge';
import { requireKnowledgeAdmin } from '../../_guard';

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
    const parsed = patchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid payload', 400, parsed.error.flatten());
    const ok = await setKnowledgeSourceDisabled(domain, id, parsed.data.disabled);
    if (!ok) return apiError('not_found', 'Source not found in draft (or already deleted)', 404);
    return apiData({ knowledge: await listKnowledgeSources(domain) });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('PATCH knowledge source failed', error);
  }
}

/** Deletes a source. Deletion always wins: no rollback restores it. */
export async function DELETE(_request: Request, context: Context): Promise<Response> {
  try {
    const { domain, id } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;
    if (!UUID.test(id)) return apiError('validation_error', 'Invalid source id', 400);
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
