import { apiAuthError, apiData, apiError, apiInternalError } from '../../../_lib/responses';
import { getMonitorConversation } from '@/app/lib/v1-traces';
import { requireMonitorAdmin, UUID } from '../../_lib';
import { isPrivateOrMisconfigured } from '@/app/lib/v2-private-units';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    if (isPrivateOrMisconfigured()) {
      return apiError('NOT_FOUND', 'Conversation not found', 404);
    }
    const { id } = await context.params;
    if (!UUID.test(id)) return apiError('validation_error', 'Invalid conversation id', 400);
    const detail = await getMonitorConversation(id);
    if (!detail) return apiError('not_found', 'Conversation not found', 404);
    return apiData(detail);
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET monitor conversation failed', error);
  }
}
