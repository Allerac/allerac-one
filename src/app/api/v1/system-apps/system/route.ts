import { apiAuthError, apiData, apiInternalError } from '../../_lib/responses';
import { getSystemOverview } from '@/app/lib/v1-system-apps';
import { requireSystemAppsAdmin } from '../_guard';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  try {
    const admin = await requireSystemAppsAdmin();
    if (admin instanceof Response) return admin;
    return apiData({ system: await getSystemOverview() });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET system overview failed', error);
  }
}
