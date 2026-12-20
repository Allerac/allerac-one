import { apiAuthError, apiData, apiInternalError } from '../../_lib/responses';
import { getModelsOverview } from '@/app/lib/v1-system-apps';
import { requireSystemAppsAdmin } from '../_guard';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  try {
    const admin = await requireSystemAppsAdmin();
    if (admin instanceof Response) return admin;
    return apiData({ models: await getModelsOverview() });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET models overview failed', error);
  }
}
