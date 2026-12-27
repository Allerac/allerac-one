import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';
import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../_lib/responses';
import { flagMessage } from '@/app/lib/v1-traces';
import { requireMonitorAdmin } from '../_lib';

export const dynamic = 'force-dynamic';

const flagSchema = z.object({ messageId: z.string().uuid(), note: z.string().max(2000).optional().nullable() });

export async function POST(request: Request): Promise<Response> {
  try {
    const blocked = privateUnitBlockedResponse(403, 'Flags are disabled in private mode');
    if (blocked) return blocked;
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const parsed = flagSchema.safeParse(await request.json());
    if (!parsed.success) return apiError('validation_error', 'Invalid flag payload', 400, parsed.error.flatten());
    const flag = await flagMessage(parsed.data.messageId, parsed.data.note ?? null, admin.id);
    if (!flag) return apiError('not_found', 'Assistant message not found', 404);
    return apiData({ flag }, { status: 201 });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST monitor flag failed', error);
  }
}
