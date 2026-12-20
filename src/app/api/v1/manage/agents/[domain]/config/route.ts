import { apiAuthError, apiData, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireReleaseAdmin } from '../_lib';
import { loadAgentConfigData } from '@/app/lib/v1-agent-page';

export const dynamic = 'force-dynamic';

/** Read-only Configure metadata (skillId, tool catalog, available models, budget). Draft edits go through PUT /draft. */
export async function GET(_request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  try {
    const { domain } = await ctx.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    return apiData({ config: await loadAgentConfigData(domain, admin.id) });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('GET agent config failed', e);
  }
}
