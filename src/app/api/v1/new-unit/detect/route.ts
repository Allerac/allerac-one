import { apiAuthError, apiData, apiError } from '@/app/api/v1/_lib/responses';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { isV1NewUnitEnabled, isV1UiEnabled } from '@/app/lib/v1-ui';
import { detectUnit, NewUnitDetectValidationError } from '@/app/lib/v1-new-unit-detect';

const OPTIONAL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,30}$/;

/** Admin session only, read-only. 404 while V1 UI or New unit flag is off. */
export async function POST(request: Request): Promise<Response> {
  try {
    if (!isV1UiEnabled() || !isV1NewUnitEnabled()) {
      return apiError('not_found', 'Not found', 404);
    }
    await requireSessionAdmin();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError('validation_error', 'Invalid JSON body', 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return apiError('validation_error', 'Invalid JSON body', 400);
    }

    const hostname = (body as { hostname?: unknown }).hostname;
    if (typeof hostname !== 'string' || hostname.trim().length === 0) {
      return apiError('validation_error', 'hostname is required', 400);
    }

    const rawSlug = (body as { slug?: unknown }).slug;
    let slug: string | undefined;
    if (rawSlug !== undefined && rawSlug !== null && rawSlug !== '') {
      if (typeof rawSlug !== 'string' || !OPTIONAL_SLUG_RE.test(rawSlug)) {
        return apiError('validation_error', 'Invalid slug', 400);
      }
      slug = rawSlug;
    }

    const result = await detectUnit({ hostname, slug });
    return apiData(result);
  } catch (error) {
    const auth = apiAuthError(error);
    if (auth) return auth;
    if (error instanceof NewUnitDetectValidationError) {
      return apiError('validation_error', error.message, 400);
    }
    console.error('[NewUnit] detect failed');
    return apiError('internal_error', 'Internal server error', 500);
  }
}
