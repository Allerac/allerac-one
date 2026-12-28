/**
 * Unit-side internal HTTP listener for the V2.1 Control Plane Bridge.
 *
 * Security invariants (Allerac Security GO CONDICIONAL):
 * - Pure Node http.createServer started from src/instrumentation.ts on an
 *   unpublished internal port (default 8090). NO App Router routes exist under
 *   src/app/api/internal/**, so the public port (8080) and Cloudflare Tunnel
 *   return 404 by construction.
 * - Rejects any request carrying cf-*, x-forwarded-*, or forwarded headers (403).
 * - Enforces explicit headersTimeout, requestTimeout, keepAliveTimeout, and
 *   max request body size (1 MiB for JSON).
 * - Verifies Bearer tokens against SHA-256 hashes in the :ro keyring directory
 *   using constant-time comparison and strict read/write scope separation.
 * - Hard-coded isPrivateOrMisconfigured() guard at the top of the dispatcher:
 *   Private Units allow ONLY GET /bridge/v1/health, /bridge/v1/spend, and
 *   /bridge/v1/overview (aggregate telemetry + active member count; zero
 *   conversations/messages/traces/RAG; zero write methods). Batch 2 Monitor
 *   (conversations, detail, metrics) and Test endpoints are public-Unit only
 *   and return 403 on Private Units through the same allowlist guard.
 * - Audits every bridge call (allowed or denied) to control_plane_audit_log.
 */

import { randomUUID } from 'crypto';
import http from 'http';
import pool from '@/app/clients/db';
import { readBuildInfo } from '@/app/lib/build-info';
import {
  BRIDGE_ADMIN_REF_RE,
  BRIDGE_JSON_MAX_BYTES,
  BRIDGE_SERVER_HEADERS_TIMEOUT_MS,
  BRIDGE_SERVER_KEEPALIVE_TIMEOUT_MS,
  BRIDGE_SERVER_REQUEST_TIMEOUT_MS,
  DOMAIN_SLUG_RE,
  UUID_RE,
  FORBIDDEN_PROXY_HEADERS,
  controlPlaneBridgeHost,
  controlPlaneBridgePort,
  isControlPlaneBridgeEnabled,
} from '@/app/lib/control-plane-bridge-config';
import {
  type BridgeScope,
  verifyUnitBridgeToken,
} from '@/app/lib/control-plane-keyring';
import { monthKey, serverTimeZone } from '@/app/lib/v1-budget';
import {
  type ControlPlaneAuditEntry,
  writeControlPlaneAudit,
} from '@/app/lib/v1-control-plane';
import { getActiveRelease, isReleasesEnabled } from '@/app/lib/v1-releases';
import { getMonitorConversation, listMonitorConversations } from '@/app/lib/v1-traces';
import { computeMonitorMetrics } from '@/app/lib/v1-monitor-metrics';
import {
  type BridgeTestInput,
  type BridgeTestOutcome,
  runBridgeTestTurn,
} from '@/app/lib/control-plane-bridge-test';
import { isPrivateOrMisconfigured } from '@/app/lib/v2-private-units';
import { findModel } from '@/app/services/llm/chat-model-resolver';

export interface BridgeHealthPayload {
  unit: string;
  mode: 'public' | 'private';
  version: string;
  commit: string;
  uptimeSeconds: number;
  timestamp: string;
}

export interface BridgeSpendBreakdownModel {
  provider: string;
  model: string;
  usd: number;
  calls: number;
}

export interface BridgeSpendBreakdownDomain {
  domainSlug: string;
  todayUsd: number;
  monthUsd: number;
  calls: number;
  budgetUsd: number | null;
}

export interface BridgeSpendPayload {
  unit: string;
  mode: 'public' | 'private';
  timeZone: string;
  month: string;
  todayUsd: number;
  monthUsd: number;
  projectedMonthUsd: number;
  budgetUsd: number | null;
  calls: number;
  unpricedCalls: number;
  daily: Array<{ day: string; usd: number; calls: number }>;
  byModel: BridgeSpendBreakdownModel[];
  byDomain: BridgeSpendBreakdownDomain[];
}

export interface BridgeOverviewPayload {
  unit: string;
  mode: 'public' | 'private';
  currentModel: string | null;
  pause: {
    paused: boolean;
    customMessage: string | null;
    updatedAt: string | null;
  };
  health: {
    status: string;
    reachable: boolean;
    activeReleaseVersion: number | null;
    version: string;
    commit: string;
  };
  spend: {
    todayUsd: number;
    monthUsd: number;
    budgetUsd: number | null;
    projectedMonthUsd: number;
    avgCostPerConversation: number | null;
    timeZone: string;
  };
  activity: {
    conversationsToday: number;
    conversations7d: number;
    daily7d: Array<{ day: string; count: number }>;
    avgResponseMs: number | null;
    errorRatePct: number | null;
  };
  recentConversations: Array<{
    id: string;
    title: string;
    messageCount: number;
    lastMessageAt: string | null;
    flagged: boolean;
  }>;
  activeMemberCount: number | null;
  alerts: string[];
}

export interface BridgeServerHandlers {
  getHealth: (env: Record<string, string | undefined>) => Promise<BridgeHealthPayload>;
  getSpend: (month: string | null, env: Record<string, string | undefined>) => Promise<BridgeSpendPayload>;
  getOverview: (domain: string | null, env: Record<string, string | undefined>) => Promise<BridgeOverviewPayload>;
  listMonitorConversations: typeof listMonitorConversations;
  getMonitorConversation: typeof getMonitorConversation;
  getMonitorMetrics: typeof computeMonitorMetrics;
  runTest: (input: BridgeTestInput) => Promise<BridgeTestOutcome>;
  writeAudit: (entry: ControlPlaneAuditEntry) => Promise<void>;
}

export interface BridgeServerOptions {
  keyringDir?: string;
  env?: Record<string, string | undefined>;
  maxBodyBytes?: number;
  handlers?: Partial<BridgeServerHandlers>;
}

const PRIVATE_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  '/bridge/v1/health',
  '/bridge/v1/spend',
  '/bridge/v1/overview',
]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONITOR_DETAIL_RE = /^\/bridge\/v1\/monitor\/conversations\/([^/]+)$/;
/** Max test message length, matching the local preview route schema. */
const TEST_MESSAGE_MAX = 20_000;
const TEST_INSTRUCTIONS_MAX = 200_000;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

function calcProjectedMonthUsd(monthUsd: number, now: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === 'year')?.value ?? now.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value ?? (now.getUTCMonth() + 1));
  const day = Math.max(1, Number(parts.find((p) => p.type === 'day')?.value ?? 1));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Number(((monthUsd / day) * daysInMonth).toFixed(4));
}

export function hasForbiddenProxyHeaders(headers: http.IncomingHttpHeaders): string | null {
  for (const name of FORBIDDEN_PROXY_HEADERS) {
    if (headers[name] !== undefined) return name;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase().startsWith('cf-')) return key;
  }
  return null;
}

function extractBearerToken(headers: http.IncomingHttpHeaders): string | null {
  const raw = headers.authorization;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) return null;
  const token = trimmed.slice(7).trim();
  return token.length > 0 ? token : null;
}

function extractAdminRef(headers: http.IncomingHttpHeaders): string | null {
  const raw = headers['x-allerac-admin'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return BRIDGE_ADMIN_REF_RE.test(trimmed) ? trimmed : null;
}

async function readBoundedBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; body: Buffer } | { ok: false; reason: 'too_large' | 'aborted' }> {
  const contentLengthRaw = req.headers['content-length'];
  if (typeof contentLengthRaw === 'string') {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return { ok: false, reason: 'too_large' };
    }
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const done = (result: { ok: true; body: Buffer } | { ok: false; reason: 'too_large' | 'aborted' }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        done({ ok: false, reason: 'too_large' });
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      done({ ok: true, body: Buffer.concat(chunks, total) });
    });

    req.on('error', () => {
      done({ ok: false, reason: 'aborted' });
    });
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

async function defaultGetHealth(
  env: Record<string, string | undefined>,
): Promise<BridgeHealthPayload> {
  const buildInfo = await readBuildInfo();
  const unitName = env.ALLERAC_UNIT?.trim() || 'main';
  return {
    unit: unitName,
    mode: isPrivateOrMisconfigured(env) ? 'private' : 'public',
    version: buildInfo.release,
    commit: buildInfo.commit,
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  };
}

async function defaultGetSpend(
  month: string | null,
  env: Record<string, string | undefined>,
): Promise<BridgeSpendPayload> {
  const tz = serverTimeZone();
  const now = new Date();
  const period = month && MONTH_RE.test(month) ? month : monthKey(now, tz);
  const currentMonth = period === monthKey(now, tz);
  const privateMode = isPrivateOrMisconfigured(env);
  const unitName = env.ALLERAC_UNIT?.trim() || 'main';

  const totals = (await pool.query(
    `SELECT
       COALESCE(SUM(estimated_cost_usd) FILTER (
         WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM-DD') = to_char($2::timestamptz AT TIME ZONE $1, 'YYYY-MM-DD')
       ), 0) AS today_usd,
       COALESCE(SUM(estimated_cost_usd), 0) AS month_usd,
       COUNT(*) AS calls,
       COUNT(*) FILTER (WHERE estimated_cost_usd IS NULL) AS unpriced_calls
     FROM tokens_usage
     WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM') = $3`,
    [tz, now.toISOString(), period],
  )).rows[0] ?? {};

  const dailyRows = (await pool.query(
    `SELECT to_char(timestamp AT TIME ZONE $1, 'YYYY-MM-DD') AS day,
            COALESCE(SUM(estimated_cost_usd), 0) AS usd,
            COUNT(*) AS calls
     FROM tokens_usage
     WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM') = $2
     GROUP BY 1 ORDER BY 1`,
    [tz, period],
  )).rows;

  const budgetRes = (await pool.query(
    'SELECT COALESCE(SUM(monthly_spend_usd), NULL) AS total_budget FROM domain_rate_limit_settings WHERE monthly_spend_usd IS NOT NULL',
  ).catch(() => ({ rows: [{ total_budget: null }] }))).rows[0] ?? {};

  const byModelRows = (await pool.query(
    `SELECT COALESCE(provider, 'unknown') AS provider,
            COALESCE(model, 'unknown') AS model,
            COALESCE(SUM(estimated_cost_usd), 0) AS usd,
            COUNT(*) AS calls
     FROM tokens_usage
     WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM') = $2
     GROUP BY 1, 2
     ORDER BY usd DESC
     LIMIT 25`,
    [tz, period],
  ).catch(() => ({ rows: [] }))).rows;

  // Private units expose aggregate unit-level spend only (no per-domain breakdown).
  const byDomainRows = privateMode
    ? []
    : (await pool.query(
      `WITH usage AS (
         SELECT COALESCE(domain_slug, 'unassigned') AS domain_slug,
                COALESCE(SUM(estimated_cost_usd), 0) AS month_usd,
                COALESCE(SUM(estimated_cost_usd) FILTER (
                  WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM-DD') = to_char($2::timestamptz AT TIME ZONE $1, 'YYYY-MM-DD')
                ), 0) AS today_usd,
                COUNT(*) AS calls
         FROM tokens_usage
         WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM') = $3
         GROUP BY 1
       )
       SELECT COALESCE(u.domain_slug, s.domain_slug) AS domain_slug,
              COALESCE(u.today_usd, 0) AS today_usd,
              COALESCE(u.month_usd, 0) AS month_usd,
              COALESCE(u.calls, 0) AS calls,
              s.monthly_spend_usd AS budget_usd
       FROM usage u
       FULL OUTER JOIN domain_rate_limit_settings s ON s.domain_slug = u.domain_slug
       ORDER BY COALESCE(u.month_usd, 0) DESC, domain_slug
       LIMIT 32`,
      [tz, now.toISOString(), period],
    ).catch(() => ({ rows: [] }))).rows;

  const todayUsd = Number(totals.today_usd ?? 0);
  const monthUsd = Number(totals.month_usd ?? 0);

  return {
    unit: unitName,
    mode: privateMode ? 'private' : 'public',
    timeZone: tz,
    month: period,
    todayUsd,
    monthUsd,
    projectedMonthUsd: currentMonth ? calcProjectedMonthUsd(monthUsd, now, tz) : monthUsd,
    budgetUsd: budgetRes.total_budget == null ? null : Number(budgetRes.total_budget),
    calls: Number(totals.calls ?? 0),
    unpricedCalls: Number(totals.unpriced_calls ?? 0),
    daily: dailyRows.map((r: Record<string, unknown>) => ({
      day: String(r.day),
      usd: Number(r.usd ?? 0),
      calls: Number(r.calls ?? 0),
    })),
    byModel: byModelRows.map((r: Record<string, unknown>) => ({
      provider: String(r.provider),
      model: String(r.model),
      usd: Number(r.usd ?? 0),
      calls: Number(r.calls ?? 0),
    })),
    byDomain: byDomainRows.map((r: Record<string, unknown>) => ({
      domainSlug: String(r.domain_slug),
      todayUsd: Number(r.today_usd ?? 0),
      monthUsd: Number(r.month_usd ?? 0),
      calls: Number(r.calls ?? 0),
      budgetUsd: r.budget_usd == null ? null : Number(r.budget_usd),
    })),
  };
}

async function defaultGetOverview(
  domainParam: string | null,
  env: Record<string, string | undefined>,
): Promise<BridgeOverviewPayload> {
  const privateMode = isPrivateOrMisconfigured(env);
  const unitName = env.ALLERAC_UNIT?.trim() || 'main';
  const domain = domainParam && DOMAIN_SLUG_RE.test(domainParam) ? domainParam : unitName;
  const tz = serverTimeZone();
  const now = new Date();
  const period = monthKey(now, tz);
  const buildInfo = await readBuildInfo();

  const pauseRow = (await pool.query(
    'SELECT paused, custom_message, updated_at FROM agent_pause_state WHERE domain_slug = $1',
    [domain],
  ).catch(() => ({ rows: [] }))).rows[0];

  const pause = pauseRow
    ? {
      paused: pauseRow.paused === true,
      customMessage: pauseRow.custom_message == null ? null : String(pauseRow.custom_message),
      updatedAt: iso(pauseRow.updated_at),
    }
    : { paused: false, customMessage: null, updatedAt: null };

  const activeRelease = isReleasesEnabled(env) ? await getActiveRelease(domain).catch(() => null) : null;
  let currentModel: string | null = null;
  if (activeRelease?.model?.primaryModelId) {
    const relModel = findModel(activeRelease.model.primaryModelId);
    if (relModel) currentModel = `${relModel.id} (${relModel.provider})`;
  }

  // On a Unit, aggregate all spend in the Unit DB (or scoped to domain when public).
  const spendQuery = privateMode
    ? pool.query(
      `SELECT
         COALESCE(SUM(estimated_cost_usd) FILTER (
           WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM-DD') = to_char($2::timestamptz AT TIME ZONE $1, 'YYYY-MM-DD')
         ), 0) AS today_usd,
         COALESCE(SUM(estimated_cost_usd), 0) AS month_usd,
         COUNT(DISTINCT conversation_id) FILTER (WHERE conversation_id IS NOT NULL) AS conv_count
       FROM tokens_usage
       WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM') = $3`,
      [tz, now.toISOString(), period],
    )
    : pool.query(
      `SELECT
         COALESCE(SUM(estimated_cost_usd) FILTER (
           WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM-DD') = to_char($2::timestamptz AT TIME ZONE $1, 'YYYY-MM-DD')
         ), 0) AS today_usd,
         COALESCE(SUM(estimated_cost_usd), 0) AS month_usd,
         COUNT(DISTINCT conversation_id) FILTER (WHERE conversation_id IS NOT NULL) AS conv_count
       FROM tokens_usage
       WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM') = $3`,
      [tz, now.toISOString(), period],
    );

  const spendRow = (await spendQuery.catch(() => ({ rows: [{}] }))).rows[0] ?? {};

  const budgetRow = (await pool.query(
    'SELECT monthly_spend_usd FROM domain_rate_limit_settings WHERE domain_slug = $1',
    [domain],
  ).catch(() => ({ rows: [] }))).rows[0];

  const monthUsd = Number(spendRow.month_usd ?? 0);
  const todayUsd = Number(spendRow.today_usd ?? 0);
  const convCount = Number(spendRow.conv_count ?? 0);
  const budgetUsd = budgetRow?.monthly_spend_usd == null ? null : Number(budgetRow.monthly_spend_usd);
  const projectedMonthUsd = calcProjectedMonthUsd(monthUsd, now, tz);

  // Private units expose active member count and NEVER expose conversation lists or content.
  let activeMemberCount: number | null = null;
  if (privateMode) {
    const memberRow = (await pool.query(
      'SELECT COUNT(*) AS n FROM users WHERE is_active = true AND is_service_account = false',
    ).catch(() => ({ rows: [{ n: 0 }] }))).rows[0];
    activeMemberCount = Number(memberRow?.n ?? 0);
  }

  const daily7dRows = privateMode
    ? []
    : (await pool.query(
      `SELECT to_char(created_at AT TIME ZONE $1, 'YYYY-MM-DD') AS day, COUNT(*) AS n
       FROM chat_conversations
       WHERE created_at >= NOW() - interval '7 days'
       GROUP BY 1 ORDER BY 1`,
      [tz],
    ).catch(() => ({ rows: [] }))).rows;

  const todayKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const daily7d = daily7dRows.map((r: Record<string, unknown>) => ({
    day: String(r.day),
    count: Number(r.n ?? 0),
  }));
  const conversations7d = daily7d.reduce((sum, item) => sum + item.count, 0);
  const conversationsToday = daily7d.find((d) => d.day === todayKey)?.count ?? 0;

  const traceStats = (await pool.query(
    `SELECT AVG(duration_ms) AS avg_ms,
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE error IS NOT NULL) AS errs
     FROM message_traces
     WHERE created_at >= NOW() - interval '7 days'`,
  ).catch(() => ({ rows: [{}] }))).rows[0] ?? {};

  const traceTotal = Number(traceStats.total ?? 0);
  const traceErrs = Number(traceStats.errs ?? 0);
  const avgResponseMs = traceStats.avg_ms == null ? null : Math.round(Number(traceStats.avg_ms));
  const errorRatePct = traceTotal > 0 ? Number(((traceErrs / traceTotal) * 100).toFixed(1)) : null;

  const recentConversations = privateMode
    ? []
    : (await pool.query(
      `SELECT c.id, c.title,
              (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS msg_count,
              (SELECT MAX(m.created_at) FROM chat_messages m WHERE m.conversation_id = c.id) AS last_at,
              EXISTS (SELECT 1 FROM message_flags f WHERE f.conversation_id = c.id) AS flagged
       FROM chat_conversations c
       ORDER BY last_at DESC NULLS LAST, c.created_at DESC
       LIMIT 5`,
    ).catch(() => ({ rows: [] }))).rows.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      title: String(r.title ?? ''),
      messageCount: Number(r.msg_count ?? 0),
      lastMessageAt: iso(r.last_at),
      flagged: r.flagged === true,
    }));

  const alerts: string[] = [];
  if (pause.paused) alerts.push('Agent is currently paused.');
  if (budgetUsd && budgetUsd > 0 && monthUsd / budgetUsd >= 0.8) {
    alerts.push(
      `Monthly spend is at ${Math.round((monthUsd / budgetUsd) * 100)}% of budget ($${monthUsd.toFixed(2)} / $${budgetUsd.toFixed(2)}).`,
    );
  }
  if (traceErrs >= 3) alerts.push(`${traceErrs} traced error(s) in the last 7 days.`);

  return {
    unit: unitName,
    mode: privateMode ? 'private' : 'public',
    currentModel,
    pause,
    health: {
      status: pause.paused ? 'paused' : 'running',
      reachable: true,
      activeReleaseVersion: activeRelease?.version ?? null,
      version: buildInfo.release,
      commit: buildInfo.commit,
    },
    spend: {
      todayUsd,
      monthUsd,
      budgetUsd,
      projectedMonthUsd,
      avgCostPerConversation: !privateMode && convCount > 0 ? Number((monthUsd / convCount).toFixed(4)) : null,
      timeZone: tz,
    },
    activity: {
      conversationsToday,
      conversations7d,
      daily7d,
      avgResponseMs,
      errorRatePct,
    },
    recentConversations,
    activeMemberCount,
    alerts,
  };
}

function parseBridgeTestPayload(payload: unknown): { ok: true; input: BridgeTestInput } | { ok: false } {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return { ok: false };
  const p = payload as Record<string, unknown>;
  if (typeof p.domain !== 'string' || !DOMAIN_SLUG_RE.test(p.domain)) return { ok: false };
  if (typeof p.message !== 'string') return { ok: false };
  const message = p.message.trim();
  if (message.length < 1 || message.length > TEST_MESSAGE_MAX) return { ok: false };
  if (p.mode !== undefined && p.mode !== 'draft' && p.mode !== 'published') return { ok: false };
  if (p.instructions !== undefined && (typeof p.instructions !== 'string' || p.instructions.length > TEST_INSTRUCTIONS_MAX)) {
    return { ok: false };
  }
  if (p.locale !== undefined && (typeof p.locale !== 'string' || p.locale.length > 10)) return { ok: false };
  if (p.conversationId !== undefined && p.conversationId !== null
    && (typeof p.conversationId !== 'string' || !UUID_RE.test(p.conversationId))) {
    return { ok: false };
  }
  return {
    ok: true,
    input: {
      domain: p.domain,
      message,
      mode: p.mode as 'draft' | 'published' | undefined,
      instructions: p.instructions as string | undefined,
      locale: p.locale as string | undefined,
      conversationId: typeof p.conversationId === 'string' ? p.conversationId : undefined,
    },
  };
}

export function createControlPlaneBridgeServer(options: BridgeServerOptions = {}): http.Server {
  const env = options.env ?? process.env;
  const maxBodyBytes = options.maxBodyBytes ?? BRIDGE_JSON_MAX_BYTES;
  const handlers: BridgeServerHandlers = {
    getHealth: options.handlers?.getHealth ?? defaultGetHealth,
    getSpend: options.handlers?.getSpend ?? defaultGetSpend,
    getOverview: options.handlers?.getOverview ?? defaultGetOverview,
    listMonitorConversations: options.handlers?.listMonitorConversations ?? listMonitorConversations,
    getMonitorConversation: options.handlers?.getMonitorConversation ?? getMonitorConversation,
    getMonitorMetrics: options.handlers?.getMonitorMetrics ?? computeMonitorMetrics,
    runTest: options.handlers?.runTest ?? runBridgeTestTurn,
    writeAudit: options.handlers?.writeAudit ?? writeControlPlaneAudit,
  };

  const server = http.createServer((req, res) => {
    void handleBridgeRequest(req, res, {
      env,
      keyringDir: options.keyringDir,
      maxBodyBytes,
      handlers,
    });
  });

  server.headersTimeout = BRIDGE_SERVER_HEADERS_TIMEOUT_MS;
  server.requestTimeout = BRIDGE_SERVER_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = BRIDGE_SERVER_KEEPALIVE_TIMEOUT_MS;

  return server;
}

async function handleBridgeRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: {
    env: Record<string, string | undefined>;
    keyringDir?: string;
    maxBodyBytes: number;
    handlers: BridgeServerHandlers;
  },
): Promise<void> {
  const requestId = randomUUID();
  const method = (req.method ?? 'GET').toUpperCase();
  const adminRef = extractAdminRef(req.headers);

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(req.url || '/', 'http://bridge.internal');
  } catch {
    sendJson(res, 400, { error: 'Malformed request URL' });
    return;
  }

  const pathname = parsedUrl.pathname;
  const requiredScope: BridgeScope = method === 'GET' || method === 'HEAD' ? 'read' : 'write';

  const audit = async (outcome: 'ok' | 'denied' | 'error', httpStatus: number, target?: string | null) => {
    await ctx.handlers.writeAudit({
      principalId: null,
      keyId: null,
      adminRef,
      scope: `bridge:${requiredScope}`,
      operation: `${method} ${pathname}`,
      target: target ?? null,
      outcome,
      httpStatus,
      requestId,
    });
  };

  // 1. Defense in depth: reject any request carrying Cloudflare or proxy headers.
  const forbiddenHeader = hasForbiddenProxyHeaders(req.headers);
  if (forbiddenHeader) {
    await audit('denied', 403, `forbidden_header:${forbiddenHeader}`);
    sendJson(res, 403, { error: 'Forbidden proxy header' });
    return;
  }

  // 2. Enforce explicit request body size limit before auth/dispatch.
  const bodyResult = await readBoundedBody(req, ctx.maxBodyBytes);
  if (!bodyResult.ok) {
    const status = bodyResult.reason === 'too_large' ? 413 : 400;
    await audit('denied', status, bodyResult.reason);
    sendJson(res, status, { error: status === 413 ? 'Payload too large' : 'Request aborted' });
    return;
  }

  // 3. Verify Bearer token and required scope against SHA-256 keyring hashes.
  const token = extractBearerToken(req.headers);
  if (!token) {
    await audit('denied', 401, 'missing_token');
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const auth = await verifyUnitBridgeToken(token, requiredScope, {
    dir: ctx.keyringDir,
    env: ctx.env,
  });
  if (!auth.ok) {
    const status = auth.reason === 'insufficient_scope' ? 403 : 401;
    await audit('denied', status, auth.reason);
    sendJson(res, status, { error: status === 403 ? 'Forbidden' : 'Unauthorized' });
    return;
  }

  // 4. Hard-coded Private Unit wall at the top of the dispatcher.
  if (isPrivateOrMisconfigured(ctx.env)) {
    if (method !== 'GET' || !PRIVATE_ALLOWED_PATHS.has(pathname)) {
      await audit('denied', 403, 'private_unit_blocked');
      sendJson(res, 403, { error: 'Private units only allow read-only aggregate telemetry on the bridge' });
      return;
    }
  }

  // 5. Batch 1 route dispatch (read-only telemetry & overview).
  try {
    if (method === 'GET' && pathname === '/bridge/v1/health') {
      const data = await ctx.handlers.getHealth(ctx.env);
      await audit('ok', 200, data.unit);
      sendJson(res, 200, { ok: true, data });
      return;
    }

    if (method === 'GET' && pathname === '/bridge/v1/spend') {
      const monthParam = parsedUrl.searchParams.get('month');
      if (monthParam !== null && !MONTH_RE.test(monthParam)) {
        await audit('denied', 400, 'invalid_month');
        sendJson(res, 400, { error: 'Invalid month parameter' });
        return;
      }
      const data = await ctx.handlers.getSpend(monthParam, ctx.env);
      await audit('ok', 200, data.month);
      sendJson(res, 200, { ok: true, data });
      return;
    }

    if (method === 'GET' && pathname === '/bridge/v1/overview') {
      const domainParam = parsedUrl.searchParams.get('domain');
      if (domainParam !== null && !DOMAIN_SLUG_RE.test(domainParam)) {
        await audit('denied', 400, 'invalid_domain');
        sendJson(res, 400, { error: 'Invalid domain parameter' });
        return;
      }
      const data = await ctx.handlers.getOverview(domainParam, ctx.env);
      await audit('ok', 200, domainParam ?? data.unit);
      sendJson(res, 200, { ok: true, data });
      return;
    }

    // 6. Batch 2: public Unit Monitor (read scope) — conversations, detail, metrics.
    if (method === 'GET' && pathname === '/bridge/v1/monitor/conversations') {
      const q = parsedUrl.searchParams;
      const domain = q.get('domain');
      if (domain !== null && !DOMAIN_SLUG_RE.test(domain)) {
        await audit('denied', 400, 'invalid_domain');
        sendJson(res, 400, { error: 'Invalid domain parameter' });
        return;
      }
      const apiKeyId = q.get('apiKeyId');
      if (apiKeyId !== null && apiKeyId !== '' && !UUID_RE.test(apiKeyId)) {
        await audit('denied', 400, 'invalid_api_key_id');
        sendJson(res, 400, { error: 'Invalid apiKeyId parameter' });
        return;
      }
      const from = q.get('from');
      const to = q.get('to');
      if ((from !== null && from !== '' && !DATE_RE.test(from)) || (to !== null && to !== '' && !DATE_RE.test(to))) {
        await audit('denied', 400, 'invalid_date');
        sendJson(res, 400, { error: 'Invalid date parameter (expected YYYY-MM-DD)' });
        return;
      }
      const limitRaw = q.get('limit');
      if (limitRaw !== null && !/^\d{1,3}$/.test(limitRaw)) {
        await audit('denied', 400, 'invalid_limit');
        sendJson(res, 400, { error: 'Invalid limit parameter' });
        return;
      }
      const conversations = await ctx.handlers.listMonitorConversations({
        domain: domain || null,
        apiKeyId: apiKeyId && UUID_RE.test(apiKeyId) ? apiKeyId : null,
        flaggedOnly: q.get('flagged') === '1',
        errorsOnly: q.get('errors') === '1',
        from: from && DATE_RE.test(from) ? from : null,
        to: to && DATE_RE.test(to) ? to : null,
        limit: Number(limitRaw) || 50,
      });
      await audit('ok', 200, domain || null);
      sendJson(res, 200, { ok: true, data: { conversations, privateMode: false } });
      return;
    }

    const detailMatch = method === 'GET' ? MONITOR_DETAIL_RE.exec(pathname) : null;
    if (detailMatch) {
      let id: string;
      try {
        id = decodeURIComponent(detailMatch[1]);
      } catch {
        id = '';
      }
      if (!UUID_RE.test(id)) {
        await audit('denied', 400, 'invalid_conversation_id');
        sendJson(res, 400, { error: 'Invalid conversation id' });
        return;
      }
      const domain = parsedUrl.searchParams.get('domain');
      if (domain !== null && !DOMAIN_SLUG_RE.test(domain)) {
        await audit('denied', 400, 'invalid_domain');
        sendJson(res, 400, { error: 'Invalid domain parameter' });
        return;
      }
      const detail = await ctx.handlers.getMonitorConversation(id);
      if (!detail || (domain && detail.conversation?.domainSlug != null && detail.conversation.domainSlug !== domain)) {
        await audit('denied', 404, id);
        sendJson(res, 404, { error: 'Conversation not found' });
        return;
      }
      await audit('ok', 200, id);
      sendJson(res, 200, { ok: true, data: detail });
      return;
    }

    if (method === 'GET' && pathname === '/bridge/v1/monitor/metrics') {
      const q = parsedUrl.searchParams;
      const domain = q.get('domain') ?? '';
      if (!DOMAIN_SLUG_RE.test(domain)) {
        await audit('denied', 400, 'invalid_domain');
        sendJson(res, 400, { error: 'Invalid domain parameter' });
        return;
      }
      const rawFrom = q.get('from') || null;
      const rawTo = q.get('to') || null;
      if ((rawFrom && !DATE_RE.test(rawFrom)) || (rawTo && !DATE_RE.test(rawTo))) {
        await audit('denied', 400, 'invalid_date');
        sendJson(res, 400, { error: 'Invalid date parameter (expected YYYY-MM-DD)' });
        return;
      }
      if (rawFrom && rawTo && rawFrom > rawTo) {
        await audit('denied', 400, 'invalid_range');
        sendJson(res, 400, { error: 'from date must be on or before to date' });
        return;
      }
      const metrics = await ctx.handlers.getMonitorMetrics({ domain, rawFrom, rawTo, daysParam: q.get('days') });
      await audit('ok', 200, domain);
      sendJson(res, 200, { ok: true, data: { metrics } });
      return;
    }

    // 7. Batch 2: public Unit Test (write scope — runs inference and writes a trace on the Unit).
    if (method === 'POST' && pathname === '/bridge/v1/test') {
      if (!adminRef) {
        await audit('denied', 400, 'missing_admin_ref');
        sendJson(res, 400, { error: 'X-Allerac-Admin is required for remote test turns' });
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(bodyResult.body.toString('utf8'));
      } catch {
        await audit('denied', 400, 'invalid_json');
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      const parsed = parseBridgeTestPayload(payload);
      if (!parsed.ok) {
        await audit('denied', 400, 'invalid_payload');
        sendJson(res, 400, { error: 'Invalid test payload' });
        return;
      }
      const outcome = await ctx.handlers.runTest(parsed.input);
      if (!outcome.ok) {
        await audit(outcome.status === 404 ? 'denied' : 'error', outcome.status, parsed.input.domain);
        sendJson(res, outcome.status, { error: outcome.message, code: outcome.code });
        return;
      }
      await audit('ok', 200, parsed.input.domain);
      sendJson(res, 200, { ok: true, data: { preview: outcome.preview } });
      return;
    }

    await audit('denied', 404, 'not_found');
    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    console.error('[control-plane-bridge] Internal handler error:', error);
    await audit('error', 500, 'internal_error');
    sendJson(res, 500, { error: 'Internal bridge error' });
  }
}

interface BridgeGlobalState {
  __allerac_cp_bridge_server?: http.Server;
}

/**
 * Starts the internal Control Plane Bridge HTTP server as a process-wide
 * idempotent singleton when ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED === "true".
 */
export function startControlPlaneBridgeServer(
  options: BridgeServerOptions = {},
): http.Server | null {
  const env = options.env ?? process.env;
  if (!isControlPlaneBridgeEnabled(env)) return null;

  const g = globalThis as unknown as BridgeGlobalState;
  if (g.__allerac_cp_bridge_server) return g.__allerac_cp_bridge_server;

  const host = controlPlaneBridgeHost(env);
  const port = controlPlaneBridgePort(env);
  const server = createControlPlaneBridgeServer(options);

  server.on('error', (err) => {
    console.error('[control-plane-bridge] Listener error:', err);
  });

  server.listen(port, host, () => {
    console.info(`[control-plane-bridge] Internal listener active on ${host}:${port}`);
  });

  g.__allerac_cp_bridge_server = server;
  return server;
}
