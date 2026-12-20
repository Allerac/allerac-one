import pool from '@/app/clients/db';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../_lib/responses';
import { requireMonitorAdmin } from '../_lib';
import { serverTimeZone } from '@/app/lib/v1-budget';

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

    const useCustomRange = Boolean(rawFrom || rawTo);
    const days = Math.min(30, Math.max(1, Number(q.get('days')) || 7));
    const tz = serverTimeZone();

    const rangeWhere = (col: string) =>
      useCustomRange
        ? `($2::date IS NULL OR ${col} >= ($2::date::timestamp AT TIME ZONE $4)) AND ($3::date IS NULL OR ${col} < (($3::date + interval '1 day')::timestamp AT TIME ZONE $4))`
        : `${col} >= NOW() - make_interval(days => $2)`;

    const summaryParams: unknown[] = useCustomRange
      ? [domain, rawFrom ?? null, rawTo ?? null, tz]
      : [domain, days];

    const dailyParams: unknown[] = useCustomRange
      ? [domain, rawFrom ?? null, rawTo ?? null, tz]
      : [domain, days, tz];

    const tzParam = useCustomRange ? '$4' : '$3';

    const [convSummary, spendSummary, traceSummary, flagSummary, dailyConv, dailySpend, dailyTrace] = await Promise.all([
      pool.query<Record<string, unknown>>(
        `SELECT COUNT(*) AS n FROM chat_conversations
         WHERE domain_slug = $1 AND ${rangeWhere('created_at')}`,
        summaryParams,
      ),
      pool.query<Record<string, unknown>>(
        `SELECT
           COALESCE(SUM(estimated_cost_usd) FILTER (WHERE ${rangeWhere('timestamp')}), 0) AS spend_window,
           COALESCE(SUM(estimated_cost_usd) FILTER (WHERE timestamp >= NOW() - interval '30 days'), 0) AS spend_30d
         FROM tokens_usage WHERE domain_slug = $1`,
        summaryParams,
      ),
      pool.query<Record<string, unknown>>(
        `SELECT
           COUNT(*) AS total,
           COUNT(*) FILTER (WHERE error IS NOT NULL) AS errs,
           AVG(duration_ms) AS avg_ms,
           PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE duration_ms IS NOT NULL) AS p95_ms
         FROM message_traces
         WHERE domain_slug = $1 AND ${rangeWhere('created_at')}`,
        summaryParams,
      ),
      pool.query<Record<string, unknown>>(
        `SELECT COUNT(*) AS n FROM message_flags f
         JOIN chat_conversations c ON c.id = f.conversation_id
         WHERE c.domain_slug = $1 AND ${rangeWhere('f.created_at')}`,
        summaryParams,
      ),
      pool.query<Record<string, unknown>>(
        `SELECT to_char(created_at AT TIME ZONE ${tzParam}, 'YYYY-MM-DD') AS day, COUNT(*) AS n
         FROM chat_conversations
         WHERE domain_slug = $1 AND ${rangeWhere('created_at')}
         GROUP BY 1 ORDER BY 1`,
        dailyParams,
      ),
      pool.query<Record<string, unknown>>(
        `SELECT to_char(timestamp AT TIME ZONE ${tzParam}, 'YYYY-MM-DD') AS day, COALESCE(SUM(estimated_cost_usd), 0) AS usd
         FROM tokens_usage
         WHERE domain_slug = $1 AND ${rangeWhere('timestamp')}
         GROUP BY 1 ORDER BY 1`,
        dailyParams,
      ),
      pool.query<Record<string, unknown>>(
        `SELECT to_char(created_at AT TIME ZONE ${tzParam}, 'YYYY-MM-DD') AS day,
                AVG(duration_ms) AS avg_ms,
                COUNT(*) FILTER (WHERE error IS NOT NULL) AS errs
         FROM message_traces
         WHERE domain_slug = $1 AND ${rangeWhere('created_at')}
         GROUP BY 1 ORDER BY 1`,
        dailyParams,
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
        days: useCustomRange ? null : days,
        from: rawFrom ?? null,
        to: rawTo ?? null,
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
