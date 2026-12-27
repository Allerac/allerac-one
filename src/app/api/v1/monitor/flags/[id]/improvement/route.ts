import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { sendFlagToImprovementChat } from '@/app/lib/v1-traces';
import { requireMonitorAdmin, UUID } from '../../../_lib';
import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';

export const dynamic = 'force-dynamic';

export async function POST(_request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const blocked = privateUnitBlockedResponse(403, 'Flags are disabled in private mode');
    if (blocked) return blocked;
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const { id } = await context.params;
    if (!UUID.test(id)) return apiError('validation_error', 'Invalid flag id', 400);
    const sent = await sendFlagToImprovementChat(id, admin.id);
    if (!sent) return apiError('not_found', 'Flag or domain skill not found', 404);
    return apiData({ sent: true, skillId: sent.skillId });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST flag improvement failed', error);
  }
}
