import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../_lib/responses';
import { getIntegrationsOverview, setOptionalIntegrationEnabled } from '@/app/lib/v1-system-apps';
import { requireSystemAppsAdmin } from '../_guard';

export const dynamic = 'force-dynamic';

const schema = z.object({
  provider: z.string().min(1).max(64),
  enabled: z.boolean(),
});

export async function GET(): Promise<Response> {
  try {
    const admin = await requireSystemAppsAdmin();
    if (admin instanceof Response) return admin;
    return apiData({ integrations: await getIntegrationsOverview() });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET integrations failed', error);
  }
}

export async function PUT(request: Request): Promise<Response> {
  try {
    const admin = await requireSystemAppsAdmin();
    if (admin instanceof Response) return admin;
    const parsed = schema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return apiError('validation_error', 'Invalid integration toggle', 400);
    const ok = await setOptionalIntegrationEnabled(parsed.data.provider, parsed.data.enabled, admin.id);
    if (!ok) return apiError('validation_error', 'Unknown optional integration', 400);
    return apiData({ integrations: await getIntegrationsOverview() });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('PUT integration toggle failed', error);
  }
}
