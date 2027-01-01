import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireMonitorAdmin, UUID } from '../../../_lib';
import { deleteBenchmarkQuestion } from '@/app/lib/v1-benchmark';

export const dynamic = 'force-dynamic';

export async function DELETE(_request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const { id } = await ctx.params;
    if (!UUID.test(id)) return apiError('validation_error', 'Invalid question id', 400);
    const deleted = await deleteBenchmarkQuestion(id);
    if (!deleted) return apiError('not_found', 'Question not found', 404);
    return apiData({ deleted: true });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('DELETE benchmark question failed', e);
  }
}
