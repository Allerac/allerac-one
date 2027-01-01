import { apiAuthError, apiData, apiInternalError } from '../../_lib/responses';
import { getSpendDrilldown, getSpendSummary } from '@/app/lib/v1-system-apps';
import { requireSystemAppsAdmin } from '../_guard';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  try {
    const admin = await requireSystemAppsAdmin();
    if (admin instanceof Response) return admin;
    const url = new URL(request.url);
    const month = url.searchParams.get('month');
    const domain = url.searchParams.get('domain');
    if (domain) {
      return apiData({ drilldown: await getSpendDrilldown(domain, month) });
    }
    return apiData({ spend: await getSpendSummary({ month, adminRef: admin.id }) });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET spend failed', error);
  }
}
