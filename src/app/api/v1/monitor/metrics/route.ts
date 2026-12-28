import { apiAuthError, apiData, apiError, apiInternalError } from '../../_lib/responses';
import { requireMonitorAdmin } from '../_lib';
import { computeMonitorMetrics } from '@/app/lib/v1-monitor-metrics';
import { fetchUnitBridgeMonitorMetrics } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_MONITOR_MESSAGE,
  remoteFailureResponse,
  resolveRemoteBridgeAccess,
  unenrolledMessage,
} from '@/app/lib/control-plane-bridge-routing';

export const dynamic = 'force-dynamic';
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Simple per-agent Monitor metrics (conversations, spend, latency, errors, flags). Admins only; 404 while traces flag is off. */
export async function GET(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const q = new URL(request.url).searchParams;
    const domain = q.get('domain') ?? '';
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);

    const rawFrom = q.get('from');
    const rawTo = q.get('to');
    if (rawFrom && !DATE_RE.test(rawFrom)) {
      return apiError('validation_error', 'Invalid from date (expected YYYY-MM-DD)', 400);
    }
    if (rawTo && !DATE_RE.test(rawTo)) {
      return apiError('validation_error', 'Invalid to date (expected YYYY-MM-DD)', 400);
    }
    if (rawFrom && rawTo && rawFrom > rawTo) {
      return apiError('validation_error', 'from date must be on or before to date', 400);
    }

    // V2.1 Batch 2: remote Unit metrics via the Control Plane Bridge (public Units only).
    const access = await resolveRemoteBridgeAccess(domain);
    if (access.kind === 'remote') {
      if (access.state === 'private') return apiError('private_unit', PRIVATE_MONITOR_MESSAGE, 403);
      if (access.state === 'unenrolled') return apiError('bridge_not_connected', unenrolledMessage(access.unit), 409);
      const remote = await fetchUnitBridgeMonitorMetrics(access.unit, admin.id, {
        domain: access.unit,
        from: rawFrom,
        to: rawTo,
        days: q.get('days'),
      });
      if (remote.ok) return apiData({ metrics: remote.data.metrics });
      const failure = remoteFailureResponse(access.unit, remote.kind, remote.message, remote.status);
      return apiError(failure.code, failure.message, failure.status);
    }

    const metrics = await computeMonitorMetrics({ domain, rawFrom, rawTo, daysParam: q.get('days') });
    return apiData({ metrics });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET monitor metrics failed', error);
  }
}
