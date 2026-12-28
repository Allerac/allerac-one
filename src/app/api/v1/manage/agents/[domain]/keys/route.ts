import { resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';
import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { createAgentPublicApiKey, listAgentPublicApiKeys } from '@/app/lib/v1-agent-page';

export const dynamic = 'force-dynamic';
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const createSchema = z.object({ name: z.string().trim().min(1).max(100) });

export async function GET(_request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  if (!isV1UiEnabled()) return apiError('not_found', 'Not found', 404);
  try {
    await requireSessionAdmin();
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
    // V2.1 Batch 2: never list this installation's local keys under a remote Unit's name.
    if ((await resolveRemoteBridgeAccess(domain)).kind === 'remote') return apiData({ apiKeys: [] });
    return apiData({ apiKeys: await listAgentPublicApiKeys(domain) });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('GET agent keys failed', e);
  }
}

export async function POST(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  if (!isV1UiEnabled()) return apiError('not_found', 'Not found', 404);
  try {
    await requireSessionAdmin();
    const { domain } = await ctx.params;
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
    if ((await resolveRemoteBridgeAccess(domain)).kind === 'remote') {
      return apiError('remote_unit_unsupported', 'API keys of a remote Unit cannot be created from the Control Plane yet.', 409);
    }
    const parsed = createSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid API key payload', 400, parsed.error.flatten());
    const created = await createAgentPublicApiKey(domain, parsed.data.name);
    return apiData(created, { status: 201 });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('POST agent key failed', e);
  }
}
