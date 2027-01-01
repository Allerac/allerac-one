import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { unmanageDomain } from '@/app/lib/v1-releases';
import { resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import { requireReleaseAdmin } from '../_lib';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

/** Rolls back a Unit migration by disabling managed releases for this domain. */
export async function POST(_request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    if ((await resolveRemoteBridgeAccess(domain)).kind === 'remote') {
      return apiError('remote_unit_unsupported', 'Unmanaging releases must be performed directly on the Unit.', 409);
    }
    const result = await unmanageDomain(domain, admin.id);
    return apiData(result);
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST unmanage failed', error);
  }
}
