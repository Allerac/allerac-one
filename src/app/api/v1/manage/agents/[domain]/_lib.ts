import { requireSessionAdmin } from '../../../_lib/auth';
import { apiError } from '../../../_lib/responses';
import { isReleasesEnabled } from '@/app/lib/v1-releases';

const DOMAIN = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/**
 * Session admins only: API keys, public or control-plane, cannot edit drafts
 * here yet. 404 while ALLERAC_V1_RELEASES_ENABLED is not "true".
 */
export async function requireReleaseAdmin(domain: string): Promise<{ id: string; email?: string } | Response> {
  if (!isReleasesEnabled()) return apiError('not_found', 'Not found', 404);
  const admin = await requireSessionAdmin();
  if (!DOMAIN.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
  return { id: admin.id, email: admin.email };
}
