import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import { requireMonitorAdmin } from '../../_lib';
import { addBenchmarkQuestion, listBenchmarkQuestions } from '@/app/lib/v1-benchmark';

export const dynamic = 'force-dynamic';
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const createSchema = z.object({
  domain: z.string().regex(DOMAIN_RE),
  question: z.string().trim().min(1).max(4000),
  expectedNotes: z.string().max(4000).nullable().optional(),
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
    return apiData({ questions: await listBenchmarkQuestions(domain) });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('GET benchmark questions failed', e);
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const parsed = createSchema.safeParse(await request.json().catch(() => null));
    if (parsed.success && (await resolveRemoteBridgeAccess(parsed.data.domain)).kind === 'remote') {
      return apiError('remote_unit_unsupported', 'Benchmarks of a remote Unit are not available through the Control Plane Bridge.', 409);
    }
    if (!parsed.success) return apiError('validation_error', 'Invalid question payload', 400, parsed.error.flatten());
    const question = await addBenchmarkQuestion(parsed.data.domain, parsed.data.question, parsed.data.expectedNotes ?? null, admin.id);
    return apiData({ question }, { status: 201 });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('POST benchmark question failed', e);
  }
}
