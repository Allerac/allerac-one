import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireApiUser } from '@/app/api/v1/_lib/auth';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { getAgentPause, isAgentPauseEnabled, setAgentPause } from '@/app/lib/v1-agent-page';

const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const bodySchema = z.object({
  paused: z.boolean(),
  customMessage: z.string().max(2000).nullable().optional(),
});

function enabled(): boolean {
  return isV1UiEnabled() || isAgentPauseEnabled();
}

export async function GET(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  if (!enabled()) return apiError('not_found', 'Not found', 404);
  try {
    const user = await requireApiUser('manage:read', request);
    if (!user.isAdmin) return apiError('forbidden', 'Admin access required', 403);
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
    return apiData({ pause: await getAgentPause(domain) });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('GET /api/v1/manage/agents/:domain/pause failed', e);
  }
}

export async function PUT(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  if (!enabled()) return apiError('not_found', 'Not found', 404);
  try {
    const user = await requireApiUser('manage:write', request);
    if (!user.isAdmin) return apiError('forbidden', 'Admin access required', 403);
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid payload', 400, parsed.error.flatten());
    const pause = await setAgentPause(domain, parsed.data.paused, parsed.data.customMessage ?? null, user.id);
    return apiData({ pause });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('PUT /api/v1/manage/agents/:domain/pause failed', e);
  }
}
