import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { importSkillAsRelease } from '@/app/lib/v1-releases';
import { resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import { requireReleaseAdmin } from '../_lib';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

/** Imports the domain's current skill text as release 1 (idempotent). */
export async function POST(_request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    if ((await resolveRemoteBridgeAccess(domain)).kind === 'remote') {
      return apiError('remote_unit_unsupported', 'Importing local skills is not supported for remote Units.', 409);
    }
    const release = await importSkillAsRelease(domain, admin.id);
    return apiData({ release });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('No skill instructions found')) {
      return apiError('validation_error', error.message, 400);
    }
    return apiAuthError(error) ?? apiInternalError('POST import release failed', error);
  }
}
