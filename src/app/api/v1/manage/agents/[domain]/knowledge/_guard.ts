import { apiError } from '../../../../_lib/responses';
import { requireSessionAdmin } from '../../../../_lib/auth';
import { isKnowledgeEnabled } from '@/app/lib/v1-knowledge';

const DOMAIN = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** Session admins only. 404 while ALLERAC_V1_KNOWLEDGE_ENABLED is not "true". */
export async function requireKnowledgeAdmin(domain: string): Promise<{ id: string; email?: string } | Response> {
  if (!isKnowledgeEnabled()) return apiError('not_found', 'Not found', 404);
  const admin = await requireSessionAdmin();
  if (!DOMAIN.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
  return { id: admin.id, email: admin.email };
}
