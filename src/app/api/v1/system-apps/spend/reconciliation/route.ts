import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../_lib/responses';
import { addReconciliationAdjustment } from '@/app/lib/v1-system-apps';
import { requireSystemAppsAdmin } from '../../_guard';

export const dynamic = 'force-dynamic';

const schema = z.object({
  periodMonth: z.string().regex(/^\d{4}-\d{2}$/),
  provider: z.string().min(1).max(64),
  domainSlug: z.string().max(64).nullable().optional(),
  recordedUsd: z.number().min(0).max(1_000_000),
  billedUsd: z.number().min(0).max(1_000_000),
  note: z.string().max(500).nullable().optional(),
});

/** Records a separate reconciliation adjustment row (never overwrites tokens_usage). */
export async function POST(request: Request): Promise<Response> {
  try {
    const admin = await requireSystemAppsAdmin();
    if (admin instanceof Response) return admin;
    const parsed = schema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return apiError('validation_error', 'Invalid reconciliation adjustment', 400);
    const adjustment = await addReconciliationAdjustment({ ...parsed.data, userId: admin.id });
    return apiData({ adjustment }, { status: 201 });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST spend reconciliation failed', error);
  }
}
