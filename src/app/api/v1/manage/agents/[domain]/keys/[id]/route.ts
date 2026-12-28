import { resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { revokeAgentPublicApiKey } from '@/app/lib/v1-agent-page';

export const dynamic = 'force-dynamic';
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(
  _request: Request,
  ctx: { params: Promise<{ domain: string; id: string }> },
): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  if (!isV1UiEnabled()) return apiError('not_found', 'Not found', 404);
  try {
    await requireSessionAdmin();
    const { domain, id } = await ctx.params;
    if (!DOMAIN_RE.test(domain) || !UUID_RE.test(id)) return apiError('validation_error', 'Invalid parameters', 400);
    if ((await resolveRemoteBridgeAccess(domain)).kind === 'remote') {
      return apiError('remote_unit_unsupported', 'API keys of a remote Unit cannot be revoked from the Control Plane yet.', 409);
    }
    const revoked = await revokeAgentPublicApiKey(domain, id);
    if (!revoked) return apiError('not_found', 'Agent API key not found', 404);
    return apiData({ revoked: true });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('DELETE agent key failed', e);
  }
}
