import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import { requireMonitorAdmin } from '../../_lib';
import { executeAgentBenchmark, listBenchmarkRuns } from '@/app/lib/v1-benchmark';

export const dynamic = 'force-dynamic';
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const runSchema = z.object({
  domain: z.string().regex(DOMAIN_RE),
  mode: z.enum(['draft', 'published']).default('draft'),
});

export async function GET(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const domain = new URL(request.url).searchParams.get('domain') ?? '';
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
    if ((await resolveRemoteBridgeAccess(domain)).kind === 'remote') {
      return apiError('remote_unit_unsupported', 'Benchmarks of a remote Unit are not available through the Control Plane Bridge.', 409);
    }
    return apiData({ runs: await listBenchmarkRuns(domain) });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('GET benchmark runs failed', e);
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const parsed = runSchema.safeParse(await request.json().catch(() => null));
    if (parsed.success && (await resolveRemoteBridgeAccess(parsed.data.domain)).kind === 'remote') {
      return apiError('remote_unit_unsupported', 'Benchmarks of a remote Unit are not available through the Control Plane Bridge.', 409);
    }
    if (!parsed.success) return apiError('validation_error', 'Invalid benchmark run payload', 400, parsed.error.flatten());
    const run = await executeAgentBenchmark(parsed.data.domain, parsed.data.mode, admin.id);
    return apiData({ run }, { status: 201 });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('POST benchmark run failed', e);
  }
}
