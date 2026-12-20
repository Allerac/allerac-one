import { apiAuthError, apiData, apiInternalError } from '../../../../../_lib/responses';
import { enqueueReindex, latestReindexJob, runReindexJobs } from '@/app/lib/v1-knowledge';
import { requireKnowledgeAdmin } from '../_guard';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

export async function GET(_request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;
    return apiData({ reindex: await latestReindexJob(domain) });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET reindex failed', error);
  }
}

/** Queues a local re-index of the agent's knowledge and starts working on it. */
export async function POST(_request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;
    const job = await enqueueReindex(domain, admin.id);
    void runReindexJobs();
    return apiData({ reindex: job }, { status: 202 });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST reindex failed', error);
  }
}
