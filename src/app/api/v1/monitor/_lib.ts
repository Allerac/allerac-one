import { requireSessionAdmin } from '../_lib/auth';
import { apiError } from '../_lib/responses';
import { isTracesEnabled } from '@/app/lib/v1-traces';

/** Session admins only. 404 while ALLERAC_V1_TRACES_ENABLED is not "true". */
export async function requireMonitorAdmin(): Promise<{ id: string } | Response> {
  if (!isTracesEnabled()) return apiError('not_found', 'Not found', 404);
  const admin = await requireSessionAdmin();
  return { id: admin.id };
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
