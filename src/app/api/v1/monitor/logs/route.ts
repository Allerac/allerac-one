/**
 * GET /api/v1/monitor/logs?domain=<domain> — SSE stream of technical logs
 * filtered for a single agent/unit. Reuses logBuffer without modifying /api/logs.
 * Admins only; 404 while ALLERAC_V1_TRACES_ENABLED is off.
 */

import { apiAuthError, apiError, apiInternalError } from '../../_lib/responses';
import { requireMonitorAdmin } from '../_lib';
import { logBuffer } from '@/lib/logger';
import type { LogEntry } from '@/lib/logger-shared';
import { resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';

export const dynamic = 'force-dynamic';
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export function matchesAgentLog(entry: LogEntry, domain: string): boolean {
  const needles = [domain.toLowerCase()];
  const normalized = domain.replace(/-/g, '').toLowerCase();
  if (normalized && normalized !== needles[0]) needles.push(normalized);
  const haystack = `${entry.context ?? ''} ${entry.message ?? ''}`.toLowerCase();
  return needles.some((n) => haystack.includes(n));
}

export async function GET(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const domain = new URL(request.url).searchParams.get('domain') ?? '';
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
    if ((await resolveRemoteBridgeAccess(domain)).kind === 'remote') {
      return apiError('remote_unit_unsupported', 'Technical logs of a remote Unit are not available through the Control Plane Bridge.', 409);
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        const history = logBuffer.getAll().filter((e) => matchesAgentLog(e, domain));
        for (const entry of history) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(entry)}\n\n`));
        }

        const onEntry = (entry: LogEntry) => {
          if (!matchesAgentLog(entry, domain)) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(entry)}\n\n`));
          } catch {
            logBuffer.off('entry', onEntry);
          }
        };
        logBuffer.on('entry', onEntry);

        const keepalive = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          } catch {
            clearInterval(keepalive);
          }
        }, 20_000);

        request.signal.addEventListener('abort', () => {
          logBuffer.off('entry', onEntry);
          clearInterval(keepalive);
          try { controller.close(); } catch { /* already closed */ }
        });
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET monitor logs failed', error);
  }
}
