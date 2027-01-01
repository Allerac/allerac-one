import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../_lib/responses';
import { getSpendSummary, setAgentMonthlyBudget } from '@/app/lib/v1-system-apps';
import { requireSystemAppsAdmin } from '../../_guard';

export const dynamic = 'force-dynamic';

const schema = z.object({
  domainSlug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  monthlySpendUsd: z.number().min(0).max(1_000_000).nullable(),
});

export async function PUT(request: Request): Promise<Response> {
  try {
    const admin = await requireSystemAppsAdmin();
    if (admin instanceof Response) return admin;
    const parsed = schema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return apiError('validation_error', 'Invalid budget payload', 400);
    await setAgentMonthlyBudget(parsed.data.domainSlug, parsed.data.monthlySpendUsd);
    return apiData({ spend: await getSpendSummary() });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('PUT spend budget failed', error);
  }
}
