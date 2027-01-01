import { apiAuthError, apiInternalError } from '../../../_lib/responses';
import { exportSpendCsv } from '@/app/lib/v1-system-apps';
import { requireSystemAppsAdmin } from '../../_guard';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  try {
    const admin = await requireSystemAppsAdmin();
    if (admin instanceof Response) return admin;
    const month = new URL(request.url).searchParams.get('month');
    const { filename, csv } = await exportSpendCsv(month);
    return new Response(csv, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${filename}"`,
        'cache-control': 'no-store',
      },
    });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET spend export failed', error);
  }
}
