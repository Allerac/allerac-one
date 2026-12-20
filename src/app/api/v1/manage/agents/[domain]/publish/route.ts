import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { DraftConflictError, publishDraft } from '@/app/lib/v1-releases';
import { requireReleaseAdmin } from '../_lib';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

const publishSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(120).optional().nullable(),
  expectedRevision: z.number().int().min(0).optional().nullable(),
  note: z.string().max(500).optional().nullable(),
});

export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    const text = await request.text();
    const parsed = publishSchema.safeParse(text ? JSON.parse(text) : {});
    if (!parsed.success) return apiError('validation_error', 'Invalid publish payload', 400, parsed.error.flatten());
    const release = await publishDraft(domain, admin.id, parsed.data);
    return apiData({ release });
  } catch (error) {
    if (error instanceof DraftConflictError) {
      return apiError('draft_conflict', error.message, 409, { draft: error.current });
    }
    if (error instanceof Error && error.message.includes('no instructions')) {
      return apiError('validation_error', error.message, 400);
    }
    return apiAuthError(error) ?? apiInternalError('POST publish failed', error);
  }
}
