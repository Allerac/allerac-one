import { apiAuthError, apiData, apiInternalError } from '../../_lib/responses';
import { listMonitorConversations } from '@/app/lib/v1-traces';
import { requireMonitorAdmin, UUID } from '../_lib';
import { isPrivateOrMisconfigured } from '@/app/lib/v2-private-units';

export const dynamic = 'force-dynamic';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    if (isPrivateOrMisconfigured()) {
      return apiData({ conversations: [], privateMode: true });
    }
    const q = new URL(request.url).searchParams;
    const apiKeyId = q.get('apiKeyId');
    const from = q.get('from');
    const to = q.get('to');
    const conversations = await listMonitorConversations({
      domain: q.get('domain'),
      apiKeyId: apiKeyId && UUID.test(apiKeyId) ? apiKeyId : null,
      flaggedOnly: q.get('flagged') === '1',
      errorsOnly: q.get('errors') === '1',
      from: from && DATE_RE.test(from) ? from : null,
      to: to && DATE_RE.test(to) ? to : null,
      limit: Number(q.get('limit')) || 50,
    });
    return apiData({ conversations });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET monitor conversations failed', error);
  }
}
