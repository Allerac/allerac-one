import { apiAuthError, apiData, apiInternalError } from '../../_lib/responses';
import { listMonitorConversations } from '@/app/lib/v1-traces';
import { requireMonitorAdmin, UUID } from '../_lib';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const q = new URL(request.url).searchParams;
    const apiKeyId = q.get('apiKeyId');
    const conversations = await listMonitorConversations({
      domain: q.get('domain'),
      apiKeyId: apiKeyId && UUID.test(apiKeyId) ? apiKeyId : null,
      flaggedOnly: q.get('flagged') === '1',
      errorsOnly: q.get('errors') === '1',
      limit: Number(q.get('limit')) || 50,
    });
    return apiData({ conversations });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET monitor conversations failed', error);
  }
}
