import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { rollbackTo } from '@/app/lib/v1-releases';
import { requireReleaseAdmin } from '../_lib';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

const rollbackSchema = z.object({ releaseId: z.string().uuid() });

export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    const parsed = rollbackSchema.safeParse(await request.json());
    if (!parsed.success) return apiError('validation_error', 'Invalid rollback payload', 400, parsed.error.flatten());
    const release = await rollbackTo(domain, parsed.data.releaseId, admin.id);
    if (!release) return apiError('not_found', 'Release not found', 404);
    return apiData({ release });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST rollback failed', error);
  }
}
