import {
  authenticationErrorResponse,
  requireCurrentAdmin,
} from '@/app/lib/auth-session';
import { isPrivateUnit } from '@/app/lib/v2-private-units';
import { listPrivateMembersOverview } from '@/app/services/private/private-invites.service';
import { SENSITIVE_LINK_HEADERS } from './_helpers';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  try {
    await requireCurrentAdmin();
    const overview = await listPrivateMembersOverview();
    return Response.json(overview, { headers: SENSITIVE_LINK_HEADERS });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateMembers] GET failed:', error instanceof Error ? error.message : 'Unknown error');
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}
