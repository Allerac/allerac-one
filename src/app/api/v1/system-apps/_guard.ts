import { requireSessionAdmin } from '../_lib/auth';
import { apiError } from '../_lib/responses';
import { isSystemAppsEnabled } from '@/app/lib/v1-system-apps';

/** Session admins only. 404 while ALLERAC_V1_SYSTEM_APPS_ENABLED is not "true". */
export async function requireSystemAppsAdmin(): Promise<{ id: string } | Response> {
  if (!isSystemAppsEnabled()) return apiError('not_found', 'Not found', 404);
  const admin = await requireSessionAdmin();
  return { id: admin.id };
}
