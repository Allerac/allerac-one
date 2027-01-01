import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireMonitorAdmin, UUID } from '../../../_lib';
import { rateBenchmarkResult } from '@/app/lib/v1-benchmark';

export const dynamic = 'force-dynamic';
const patchSchema = z.object({ rating: z.union([z.literal(-1), z.literal(0), z.literal(1)]) });

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const { id } = await ctx.params;
    if (!UUID.test(id)) return apiError('validation_error', 'Invalid result id', 400);
    const parsed = patchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid rating', 400, parsed.error.flatten());
    const ok = await rateBenchmarkResult(id, parsed.data.rating);
    if (!ok) return apiError('not_found', 'Result not found', 404);
    return apiData({ updated: true });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('PATCH benchmark result failed', e);
  }
}
