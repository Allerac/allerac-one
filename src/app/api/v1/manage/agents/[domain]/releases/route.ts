import { apiAuthError, apiData, apiInternalError } from '../../../../_lib/responses';
import { getActiveRelease, getDraft, listReleases } from '@/app/lib/v1-releases';
import { requireReleaseAdmin } from '../_lib';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

export async function GET(_request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    const [draft, active, releases] = await Promise.all([getDraft(domain), getActiveRelease(domain), listReleases(domain)]);
    return apiData({ draft, active, releases });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET releases failed', error);
  }
}
