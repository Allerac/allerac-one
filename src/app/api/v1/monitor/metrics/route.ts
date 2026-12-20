import pool from '@/app/clients/db';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../_lib/responses';
import { requireMonitorAdmin } from '../_lib';
import { serverTimeZone } from '@/app/lib/v1-budget';

export const dynamic = 'force-dynamic';
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** Simple per-agent Monitor metrics (conversations, spend, latency, errors, flags). Admins only; 404 while traces flag is off. */
export async function GET(request: Request): Promise<Response> {
  try {
    const admin = await requireMonitorAdmin();
    if (admin instanceof Response) return admin;
    const q = new URL(request.url).searchParams;
    const domain = q.get('domain') ?? '';
    if (!DOMAIN_RE.test(domain)) return apiError('validation_error', 'Invalid domain', 400);
    const days = Math.min(30, Math.max(1, Number(q.get('days')) || 7));
    const tz = serverTimeZone();

    const [convSummary, spendSummary, traceSummary, flagSummary, dailyConv, dailySpend, dailyTrace] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS n FROM chat_conversations
         WHERE domain_slug = $1 AND created_at >= NOW() - make_interval(days => $2)`,
        [domain, days],
      ),
      pool.query(
        `SELECT
           COALESCE(SUM(estimated_cost_usd) FILTER (WHERE timestamp >= NOW() - make_interval(days => $2)), 0) AS spend_window,
           COALESCE(SUM(estimated_cost_usd) FILTER (WHERE timestamp >= NOW() - interval '30 days'), 0) AS spend_30d
         FROM tokens_usage WHERE domain_slug = $1`,
        [domain, days],
      ),
      pool.query(
        `SELECT
           COUNT(*) AS total,
           COUNT(*) FILTER (WHERE error IS NOT NULL) AS errs,
           AVG(duration_ms) AS avg_ms,
           PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE duration_ms IS NOT NULL) AS p95_ms
         FROM message_traces
         WHERE domain_slug = $1 AND created_at >= NOW() - make_interval(days => $2)`,
        [domain, days],
      ),
      pool.query(
        `SELECT COUNT(*) AS n FROM message_flags f
         JOIN chat_conversations c ON c.id = f.conversation_id
         WHERE c.domain_slug = $1 AND f.created_at >= NOW() - make_interval(days => $2)`,
        [domain, days],
      ),
      pool.query(
        `SELECT to_char(created_at AT TIME ZONE $3, 'YYYY-MM-DD') AS day, COUNT(*) AS n
         FROM chat_conversations
         WHERE domain_slug = $1 AND created_at >= NOW() - make_interval(days => $2)
         GROUP BY 1 ORDER BY 1`,
        [domain, days, tz],
      ),
      pool.query(
        `SELECT to_char(timestamp AT TIME ZONE $3, 'YYYY-MM-DD') AS day, COALESCE(SUM(estimated_cost_usd), 0) AS usd
         FROM tokens_usage
         WHERE domain_slug = $1 AND timestamp >= NOW() - make_interval(days => $2)
         GROUP BY 1 ORDER BY 1`,
        [domain, days, tz],
      ),
      pool.query(
        `SELECT to_char(created_at AT TIME ZONE $3, 'YYYY-MM-DD') AS day,
                AVG(duration_ms) AS avg_ms,
                COUNT(*) FILTER (WHERE error IS NOT NULL) AS errs
         FROM message_traces
         WHERE domain_slug = $1 AND created_at >= NOW() - make_interval(days => $2)
         GROUP BY 1 ORDER BY 1`,
        [domain, days, tz],
      ),
    ]);

    const tRow = traceSummary.rows[0] ?? {};
    const totalTraces = Number(tRow.total ?? 0);
    const errors = Number(tRow.errs ?? 0);

    const byDay = new Map<string, { day: string; conversations: number; spendUsd: number; avgResponseMs: number | null; errors: number }>();
    const ensure = (d: string) => {
      let entry = byDay.get(d);
      if (!entry) {
        entry = { day: d, conversations: 0, spendUsd: 0, avgResponseMs: null, errors: 0 };
        byDay.set(d, entry);
      }
      return entry;
    };
    for (const r of dailyConv.rows) ensure(String(r.day)).conversations = Number(r.n ?? 0);
    for (const r of dailySpend.rows) ensure(String(r.day)).spendUsd = Number(r.usd ?? 0);
    for (const r of dailyTrace.rows) {
      const e = ensure(String(r.day));
      e.avgResponseMs = r.avg_ms == null ? null : Math.round(Number(r.avg_ms));
      e.errors = Number(r.errs ?? 0);
    }

    return apiData({
      metrics: {
        domain,
        days,
        timeZone: tz,
        conversations: Number(convSummary.rows[0]?.n ?? 0),
        spendWindowUsd: Number(spendSummary.rows[0]?.spend_window ?? 0),
        spend30dUsd: Number(spendSummary.rows[0]?.spend_30d ?? 0),
        avgResponseMs: tRow.avg_ms == null ? null : Math.round(Number(tRow.avg_ms)),
        p95ResponseMs: tRow.p95_ms == null ? null : Math.round(Number(tRow.p95_ms)),
        errors,
        errorRatePct: totalTraces > 0 ? Number(((errors / totalTraces) * 100).toFixed(1)) : null,
        flagged: Number(flagSummary.rows[0]?.n ?? 0),
        daily: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
      },
    });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET monitor metrics failed', error);
  }
}
