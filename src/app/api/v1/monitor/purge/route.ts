import { apiAuthError, apiData, apiInternalError } from '../../_lib/responses';
import { runConversationPurge } from '@/app/lib/v1-traces';
import { requireMonitorAdmin } from '../_lib';

export const dynamic = 'force-dynamic';

/** Runs the retention purge now (still at most once a day unless forced). */
export async function POST(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const force = new URL(request.url).searchParams.get('force') === '1';
    return apiData({ purge: await runConversationPurge({ force }) });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST monitor purge failed', error);
  }
}
