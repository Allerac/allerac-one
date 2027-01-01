import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';
import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../_lib/responses';
import { flagMessage } from '@/app/lib/v1-traces';
import { requireMonitorAdmin } from '../_lib';
import { resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';

export const dynamic = 'force-dynamic';

const flagSchema = z.object({
  messageId: z.string().uuid(),
  note: z.string().max(2000).optional().nullable(),
  /** Optional UI hint naming the /agents/<unit> page; used to refuse writes against remote Units. */
  domain: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/).optional(),
});

export async function POST(request: Request): Promise<Response> {
  try {
    const blocked = privateUnitBlockedResponse(403, 'Flags are disabled in private mode');
    if (blocked) return blocked;
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const parsed = flagSchema.safeParse(await request.json());
    if (!parsed.success) return apiError('validation_error', 'Invalid flag payload', 400, parsed.error.flatten());
    if (parsed.data.domain) {
      const access = await resolveRemoteBridgeAccess(parsed.data.domain);
      if (access.kind === 'remote') {
        return apiError('remote_unit_unsupported', 'Flagging answers of a remote Unit from the Control Plane is not available yet. Flag it on the Unit itself.', 409);
      }
    }
    const flag = await flagMessage(parsed.data.messageId, parsed.data.note ?? null, admin.id);
    if (!flag) return apiError('not_found', 'Assistant message not found', 404);
    return apiData({ flag }, { status: 201 });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST monitor flag failed', error);
  }
}
