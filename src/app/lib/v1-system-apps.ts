/**
 * V1 system apps data and mutations (S8): Spend, Models, Integrations,
 * Allerac API, Server monitor and System.
 *
 * Off unless ALLERAC_V1_SYSTEM_APPS_ENABLED is exactly "true". When off,
 * system app routes return 404 and existing pages stay unchanged.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import pool from '@/app/clients/db';
import { fallbackModelId, monthKey, serverTimeZone } from '@/app/lib/v1-budget';
import { RETENTION_DAYS, isTracesEnabled } from '@/app/lib/v1-traces';
import { type InventoryUnitMode, readUnitsInventory, serverDisplayName } from '@/app/lib/units-inventory';
import { isControlPlaneBridgeEnabled } from '@/app/lib/control-plane-bridge-config';
import { fetchUnitBridgeSpend } from '@/app/lib/control-plane-bridge-client';
import { MODELS } from '@/app/services/llm/models';
import { SystemSettingsService } from '@/app/services/system/system-settings.service';
import { getOllamaInfo } from '@/app/actions/system';

export function isSystemAppsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_SYSTEM_APPS_ENABLED === 'true';
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

// ---------------------------------------------------------------------------
// 1. Spend
// ---------------------------------------------------------------------------

export interface SpendAgentRow {
  domainSlug: string;
  monthUsd: number;
  todayUsd: number;
  calls: number;
  unpricedCalls: number;
  budgetUsd: number | null;
  percentUsed: number | null;
  projectedMonthUsd: number;
}

export interface SpendDailyPoint {
  day: string;
  usd: number;
  calls: number;
}

export interface SpendDrilldown {
  domainSlug: string;
  byDay: SpendDailyPoint[];
  byModel: Array<{ model: string; provider: string; usd: number; calls: number; unpricedCalls: number }>;
  byApiKey: Array<{ apiKeyId: string | null; keyName: string; usd: number; calls: number }>;
}

export interface ReconciliationAdjustment {
  id: string;
  periodMonth: string;
  provider: string;
  domainSlug: string | null;
  recordedUsd: number;
  billedUsd: number;
  adjustmentUsd: number;
  note: string | null;
  createdAt: string | null;
}

export interface SpendUnitRow {
  unit: string;
  role: 'main' | 'unit';
  mode: InventoryUnitMode;
  source: 'local' | 'bridge' | 'snapshot' | 'unavailable';
  todayUsd: number;
  monthUsd: number;
  projectedMonthUsd: number;
  budgetUsd: number | null;
  calls: number;
  snapshotGeneratedAt?: string | null;
  error?: string | null;
}

export interface SpendSummary {
  timeZone: string;
  month: string;
  todayUsd: number;
  monthUsd: number;
  projectedMonthUsd: number;
  unpricedCalls: number;
  daily: SpendDailyPoint[];
  agents: SpendAgentRow[];
  reconciliation: ReconciliationAdjustment[];
  /** Present when ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED === "true". */
  units?: SpendUnitRow[];
}

function monthProjection(monthUsd: number, now: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === 'year')?.value ?? now.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value ?? (now.getUTCMonth() + 1));
  const day = Math.max(1, Number(parts.find((p) => p.type === 'day')?.value ?? 1));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Number(((monthUsd / day) * daysInMonth).toFixed(4));
}

export async function getSpendSummary(options: { month?: string | null; now?: Date; adminRef?: string | null } = {}): Promise<SpendSummary> {
  const tz = serverTimeZone();
  const now = options.now ?? new Date();
  const period = options.month && /^\d{4}-\d{2}$/.test(options.month) ? options.month : monthKey(now, tz);

  const totals = (await pool.query(
    `SELECT
       COALESCE(SUM(estimated_cost_usd) FILTER (
         WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM-DD') = to_char($2::timestamptz AT TIME ZONE $1, 'YYYY-MM-DD')
       ), 0) AS today_usd,
       COALESCE(SUM(estimated_cost_usd), 0) AS month_usd,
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

  const agentRows = (await pool.query(
    `WITH usage AS (
       SELECT COALESCE(domain_slug, 'unassigned') AS domain_slug,
              COALESCE(SUM(estimated_cost_usd), 0) AS month_usd,
              COALESCE(SUM(estimated_cost_usd) FILTER (
                WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM-DD') = to_char($2::timestamptz AT TIME ZONE $1, 'YYYY-MM-DD')
              ), 0) AS today_usd,
              COUNT(*) AS calls,
              COUNT(*) FILTER (WHERE estimated_cost_usd IS NULL) AS unpriced_calls
       FROM tokens_usage
       WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM') = $3
       GROUP BY 1
     )
     SELECT COALESCE(u.domain_slug, s.domain_slug) AS domain_slug,
            COALESCE(u.month_usd, 0) AS month_usd,
            COALESCE(u.today_usd, 0) AS today_usd,
            COALESCE(u.calls, 0) AS calls,
            COALESCE(u.unpriced_calls, 0) AS unpriced_calls,
            s.monthly_spend_usd AS budget_usd
     FROM usage u
     FULL OUTER JOIN domain_rate_limit_settings s ON s.domain_slug = u.domain_slug
     ORDER BY COALESCE(u.month_usd, 0) DESC, domain_slug`,
    [tz, now.toISOString(), period],
  )).rows;

  const reconRows = (await pool.query(
    `SELECT id, period_month, provider, domain_slug, recorded_usd, billed_usd, adjustment_usd, note, created_at
     FROM spend_reconciliation_adjustments
     WHERE period_month = $1
     ORDER BY created_at DESC LIMIT 50`,
    [period],
  ).catch(() => ({ rows: [] }))).rows;

  const localTodayUsd = Number(totals.today_usd ?? 0);
  const localMonthUsd = Number(totals.month_usd ?? 0);
  const localUnpricedCalls = Number(totals.unpriced_calls ?? 0);
  const currentMonth = period === monthKey(now, tz);
  const localProjectedUsd = currentMonth ? monthProjection(localMonthUsd, now, tz) : localMonthUsd;

  const dailyMap = new Map<string, { usd: number; calls: number }>();
  for (const r of dailyRows as Array<Record<string, unknown>>) {
    const day = String(r.day);
    dailyMap.set(day, { usd: Number(r.usd ?? 0), calls: Number(r.calls ?? 0) });
  }

  const mappedAgents: SpendAgentRow[] = agentRows.map((r: Record<string, unknown>) => {
    const m = Number(r.month_usd ?? 0);
    const budget = r.budget_usd == null ? null : Number(r.budget_usd);
    return {
      domainSlug: String(r.domain_slug),
      monthUsd: m,
      todayUsd: Number(r.today_usd ?? 0),
      calls: Number(r.calls ?? 0),
      unpricedCalls: Number(r.unpriced_calls ?? 0),
      budgetUsd: budget,
      percentUsed: budget && budget > 0 ? Number(((m / budget) * 100).toFixed(1)) : null,
      projectedMonthUsd: currentMonth ? monthProjection(m, now, tz) : m,
    };
  });

  const mappedRecon: ReconciliationAdjustment[] = reconRows.map((r: Record<string, unknown>) => ({
    id: String(r.id),
    periodMonth: String(r.period_month),
    provider: String(r.provider),
    domainSlug: r.domain_slug == null ? null : String(r.domain_slug),
    recordedUsd: Number(r.recorded_usd ?? 0),
    billedUsd: Number(r.billed_usd ?? 0),
    adjustmentUsd: Number(r.adjustment_usd ?? 0),
    note: r.note == null ? null : String(r.note),
    createdAt: iso(r.created_at),
  }));

  let totalTodayUsd = localTodayUsd;
  let totalMonthUsd = localMonthUsd;
  let totalUnpricedCalls = localUnpricedCalls;
  let units: SpendUnitRow[] | undefined;

  if (isControlPlaneBridgeEnabled()) {
    const invResult = await readUnitsInventory();
    const mainName = invResult.available
      ? (invResult.inventory.units.find((u) => u.role === 'main')?.name ?? 'main')
      : 'main';
    const localBudgetSum = mappedAgents.reduce<number | null>(
      (acc, a) => (a.budgetUsd == null ? acc : (acc ?? 0) + a.budgetUsd),
      null,
    );
    const localCalls = mappedAgents.reduce((sum, a) => sum + a.calls, 0);

    units = [
      {
        unit: mainName,
        role: 'main',
        mode: 'public',
        source: 'local',
        todayUsd: localTodayUsd,
        monthUsd: localMonthUsd,
        projectedMonthUsd: localProjectedUsd,
        budgetUsd: localBudgetSum,
        calls: localCalls,
      },
    ];

    if (invResult.available) {
      const remoteUnits = invResult.inventory.units.filter((u) => u.role === 'unit');
      const adminRef = options.adminRef ?? 'system';
      const results = await Promise.all(
        remoteUnits.map(async (u) => ({
          inv: u,
          res: await fetchUnitBridgeSpend(u.name, adminRef, { month: period, inventory: invResult }),
        })),
      );

      for (const { inv: u, res } of results) {
        if (res.ok) {
          totalTodayUsd += res.data.todayUsd;
          totalMonthUsd += res.data.monthUsd;
          totalUnpricedCalls += res.data.unpricedCalls;
          for (const d of res.data.daily) {
            const existing = dailyMap.get(d.day) ?? { usd: 0, calls: 0 };
            dailyMap.set(d.day, { usd: existing.usd + d.usd, calls: existing.calls + d.calls });
          }
          units.push({
            unit: u.name,
            role: 'unit',
            mode: res.data.mode,
            source: 'bridge',
            todayUsd: res.data.todayUsd,
            monthUsd: res.data.monthUsd,
            projectedMonthUsd: res.data.projectedMonthUsd,
            budgetUsd: res.data.budgetUsd,
            calls: res.data.calls,
          });
        } else if (currentMonth && u.spend) {
          const snapToday = u.spend.todayUsd ?? 0;
          const snapMonth = u.spend.monthUsd;
          totalTodayUsd += snapToday;
          totalMonthUsd += snapMonth;
          units.push({
            unit: u.name,
            role: 'unit',
            mode: u.mode ?? 'public',
            source: 'snapshot',
            todayUsd: snapToday,
            monthUsd: snapMonth,
            projectedMonthUsd: monthProjection(snapMonth, now, tz),
            budgetUsd: null,
            calls: u.spend.monthRequests,
            snapshotGeneratedAt: invResult.inventory.generatedAt,
            error: res.message,
          });
        } else {
          units.push({
            unit: u.name,
            role: 'unit',
            mode: u.mode ?? 'public',
            source: 'unavailable',
            todayUsd: 0,
            monthUsd: 0,
            projectedMonthUsd: 0,
            budgetUsd: null,
            calls: 0,
            error: res.message,
          });
        }
      }
    }
  }

  const daily: SpendDailyPoint[] = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, val]) => ({ day, usd: Number(val.usd.toFixed(6)), calls: val.calls }));

  return {
    timeZone: tz,
    month: period,
    todayUsd: Number(totalTodayUsd.toFixed(6)),
    monthUsd: Number(totalMonthUsd.toFixed(6)),
    projectedMonthUsd: currentMonth ? monthProjection(totalMonthUsd, now, tz) : Number(totalMonthUsd.toFixed(6)),
    unpricedCalls: totalUnpricedCalls,
    daily,
    agents: mappedAgents,
    reconciliation: mappedRecon,
    ...(units ? { units } : {}),
  };
}

export async function getSpendDrilldown(domainSlug: string, month?: string | null): Promise<SpendDrilldown> {
  const tz = serverTimeZone();
  const period = month && /^\d{4}-\d{2}$/.test(month) ? month : monthKey(new Date(), tz);
  const byDay = (await pool.query(
    `SELECT to_char(timestamp AT TIME ZONE $1, 'YYYY-MM-DD') AS day,
            COALESCE(SUM(estimated_cost_usd), 0) AS usd,
            COUNT(*) AS calls
     FROM tokens_usage
     WHERE domain_slug = $2 AND to_char(timestamp AT TIME ZONE $1, 'YYYY-MM') = $3
     GROUP BY 1 ORDER BY 1`,
    [tz, domainSlug, period],
  )).rows;
  const byModel = (await pool.query(
    `SELECT model, provider, COALESCE(SUM(estimated_cost_usd), 0) AS usd, COUNT(*) AS calls,
            COUNT(*) FILTER (WHERE estimated_cost_usd IS NULL) AS unpriced_calls
     FROM tokens_usage
     WHERE domain_slug = $1 AND to_char(timestamp AT TIME ZONE $2, 'YYYY-MM') = $3
     GROUP BY 1, 2 ORDER BY usd DESC`,
    [domainSlug, tz, period],
  )).rows;
  const byApiKey = (await pool.query(
    `SELECT u.api_key_id, COALESCE(k.name, 'Session / none') AS key_name,
            COALESCE(SUM(u.estimated_cost_usd), 0) AS usd, COUNT(*) AS calls
     FROM tokens_usage u
     LEFT JOIN control_api_keys k ON k.id = u.api_key_id
     WHERE u.domain_slug = $1 AND to_char(u.timestamp AT TIME ZONE $2, 'YYYY-MM') = $3
     GROUP BY 1, 2 ORDER BY usd DESC`,
    [domainSlug, tz, period],
  )).rows;
  return {
    domainSlug,
    byDay: byDay.map((r: Record<string, unknown>) => ({ day: String(r.day), usd: Number(r.usd ?? 0), calls: Number(r.calls ?? 0) })),
    byModel: byModel.map((r: Record<string, unknown>) => ({
      model: String(r.model),
      provider: String(r.provider),
      usd: Number(r.usd ?? 0),
      calls: Number(r.calls ?? 0),
      unpricedCalls: Number(r.unpriced_calls ?? 0),
    })),
    byApiKey: byApiKey.map((r: Record<string, unknown>) => ({
      apiKeyId: r.api_key_id == null ? null : String(r.api_key_id),
      keyName: String(r.key_name),
      usd: Number(r.usd ?? 0),
      calls: Number(r.calls ?? 0),
    })),
  };
}

export async function setAgentMonthlyBudget(domainSlug: string, monthlySpendUsd: number | null): Promise<void> {
  await pool.query(
    `INSERT INTO domain_rate_limit_settings (domain_slug, monthly_spend_usd, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (domain_slug) DO UPDATE SET monthly_spend_usd = EXCLUDED.monthly_spend_usd, updated_at = NOW()`,
    [domainSlug, monthlySpendUsd],
  );
}

export async function addReconciliationAdjustment(input: {
  periodMonth: string;
  provider: string;
  domainSlug?: string | null;
  recordedUsd: number;
  billedUsd: number;
  note?: string | null;
  userId: string | null;
}): Promise<ReconciliationAdjustment> {
  const adjustment = Number((input.billedUsd - input.recordedUsd).toFixed(6));
  const row = (await pool.query(
    `INSERT INTO spend_reconciliation_adjustments
       (period_month, provider, domain_slug, recorded_usd, billed_usd, adjustment_usd, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, period_month, provider, domain_slug, recorded_usd, billed_usd, adjustment_usd, note, created_at`,
    [input.periodMonth, input.provider, input.domainSlug ?? null, input.recordedUsd, input.billedUsd, adjustment, input.note ?? null, input.userId],
  )).rows[0];
  return {
    id: String(row.id),
    periodMonth: String(row.period_month),
    provider: String(row.provider),
    domainSlug: row.domain_slug == null ? null : String(row.domain_slug),
    recordedUsd: Number(row.recorded_usd),
    billedUsd: Number(row.billed_usd),
    adjustmentUsd: Number(row.adjustment_usd),
    note: row.note == null ? null : String(row.note),
    createdAt: iso(row.created_at),
  };
}

export async function exportSpendCsv(month?: string | null): Promise<{ filename: string; csv: string }> {
  const tz = serverTimeZone();
  const period = month && /^\d{4}-\d{2}$/.test(month) ? month : monthKey(new Date(), tz);
  const rows = (await pool.query(
    `SELECT to_char(u.timestamp AT TIME ZONE $1, 'YYYY-MM-DD HH24:MI:SS') AS local_time,
            COALESCE(u.domain_slug, '') AS domain_slug,
            u.provider, u.model, COALESCE(u.usage_source, '') AS usage_source,
            COALESCE(k.name, '') AS api_key_name,
            u.prompt_tokens, u.completion_tokens,
            COALESCE(u.estimated_cost_usd::text, '') AS estimated_cost_usd
     FROM tokens_usage u
     LEFT JOIN control_api_keys k ON k.id = u.api_key_id
     WHERE to_char(u.timestamp AT TIME ZONE $1, 'YYYY-MM') = $2
     ORDER BY u.timestamp DESC LIMIT 50000`,
    [tz, period],
  )).rows;
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = 'local_time,domain_slug,provider,model,usage_source,api_key_name,prompt_tokens,completion_tokens,estimated_cost_usd';
  const lines = rows.map((r: Record<string, unknown>) =>
    [r.local_time, r.domain_slug, r.provider, r.model, r.usage_source, r.api_key_name, r.prompt_tokens, r.completion_tokens, r.estimated_cost_usd].map(esc).join(','),
  );
  return { filename: `allerac-spend-${period}.csv`, csv: [header, ...lines].join('\n') + '\n' };
}

// ---------------------------------------------------------------------------
// 2. Models
// ---------------------------------------------------------------------------

export interface ModelsOverview {
  providers: Array<{ id: string; label: string; configured: boolean; connected: boolean | null; detail: string }>;
  fallback: { modelId: string | null; ollamaConnected: boolean; loaded: boolean; note: string };
  models: Array<{ id: string; name: string; provider: string; category: string; monthCalls: number; monthUsd: number }>;
  llmfit: { available: boolean; note: string; recommendations: Array<{ model: string; score?: number; ramGb?: number }> };
}

function readLlmfitSnapshot(): ModelsOverview['llmfit'] {
  const candidates = [
    process.env.ALLERAC_LLMFIT_PATH,
    process.env.ALLERAC_UNITS_INVENTORY_DIR ? path.join(process.env.ALLERAC_UNITS_INVENTORY_DIR, 'llmfit.json') : null,
  ].filter((p): p is string => Boolean(p));
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { models?: Array<Record<string, unknown>>; recommendations?: Array<Record<string, unknown>> };
      const items = (raw.recommendations ?? raw.models ?? []).slice(0, 10).map((m) => ({
        model: String(m.name ?? m.model ?? 'unknown'),
        score: typeof m.score === 'number' ? m.score : undefined,
        ramGb: typeof m.memory_required_gb === 'number' ? m.memory_required_gb : typeof m.ramGb === 'number' ? m.ramGb : undefined,
      }));
      return { available: true, note: `Loaded from ${path.basename(file)}`, recommendations: items };
    } catch {
      return { available: false, note: 'Could not read host llmfit snapshot.', recommendations: [] };
    }
  }
  return { available: false, note: 'No host llmfit snapshot found yet (collector step is owner-run).', recommendations: [] };
}

export async function getModelsOverview(): Promise<ModelsOverview> {
  const settings = await new SystemSettingsService().loadAll().catch(() => ({
    github_token: null, github_repo_token: null, tavily_api_key: null,
    anthropic_api_key: null, google_api_key: null, openai_api_key: null,
    resend_api_key: null, resend_from_email: null, default_chat_model: null,
  }));
  const ollama = await getOllamaInfo().catch(() => ({ connected: false, models: [], error: 'Unavailable' }));
  const ollamaNames = new Set((ollama.models ?? []).map((m) => m.name));
  const fb = fallbackModelId();

  const tz = serverTimeZone();
  const period = monthKey(new Date(), tz);
  const usageRows = (await pool.query(
    `SELECT model, COUNT(*) AS calls, COALESCE(SUM(estimated_cost_usd), 0) AS usd
     FROM tokens_usage
     WHERE to_char(timestamp AT TIME ZONE $1, 'YYYY-MM') = $2
     GROUP BY 1`,
    [tz, period],
  )).rows;
  const usageByModel = new Map<string, { calls: number; usd: number }>();
  for (const r of usageRows) {
    usageByModel.set(String(r.model), { calls: Number(r.calls ?? 0), usd: Number(r.usd ?? 0) });
  }

  const hasAnthropic = Boolean(settings.anthropic_api_key || process.env.ANTHROPIC_API_KEY);
  const hasOpenAi = Boolean(settings.openai_api_key || process.env.OPENAI_API_KEY);
  const hasGoogle = Boolean(settings.google_api_key || process.env.GOOGLE_GENERATIVE_AI_API_KEY);
  const hasGithub = Boolean(settings.github_token || process.env.GITHUB_TOKEN);

  return {
    providers: [
      { id: 'anthropic', label: 'Anthropic', configured: hasAnthropic, connected: null, detail: hasAnthropic ? 'API key configured (masked)' : 'Not configured' },
      { id: 'openai', label: 'OpenAI', configured: hasOpenAi, connected: null, detail: hasOpenAi ? 'API key configured (masked)' : 'Not configured' },
      { id: 'google', label: 'Google Gemini', configured: hasGoogle, connected: null, detail: hasGoogle ? 'API key configured (masked)' : 'Not configured' },
      { id: 'github', label: 'GitHub Models', configured: hasGithub, connected: null, detail: hasGithub ? 'Token configured (masked)' : 'Not configured' },
      {
        id: 'ollama',
        label: 'Ollama (Shared Local)',
        configured: Boolean(process.env.OLLAMA_BASE_URL),
        connected: ollama.connected,
        detail: ollama.connected ? `${ollama.models.length} model(s) available` : (ollama.error ?? 'Not connected'),
      },
    ],
    fallback: {
      modelId: fb,
      ollamaConnected: ollama.connected,
      loaded: Boolean(fb && ollama.connected && (ollamaNames.has(fb) || ollamaNames.has(`${fb}:latest`))),
      note: 'Fallback answers are short and RAG-only; paid tools are suppressed.',
    },
    models: MODELS.map((m) => {
      const u = usageByModel.get(m.id);
      return {
        id: m.id,
        name: m.name,
        provider: m.provider,
        category: m.category,
        monthCalls: u?.calls ?? 0,
        monthUsd: u?.usd ?? 0,
      };
    }),
    llmfit: readLlmfitSnapshot(),
  };
}

// ---------------------------------------------------------------------------
// 3. Integrations
// ---------------------------------------------------------------------------

export interface IntegrationItem {
  id: string;
  label: string;
  group: 'recommended' | 'optional';
  enabled: boolean;
  configured: boolean;
  connections: number;
  warning: string | null;
}

const INTEGRATIONS_CATALOG: Array<{ id: string; label: string; group: 'recommended' | 'optional'; warning: string | null }> = [
  { id: 'web_search', label: 'Web search (Tavily)', group: 'recommended', warning: null },
  { id: 'email', label: 'Email (Resend / IMAP)', group: 'recommended', warning: null },
  { id: 'spotify', label: 'Spotify', group: 'optional', warning: 'Uses a connected personal account; public agents that enable it can query that data.' },
  { id: 'strava', label: 'Strava', group: 'optional', warning: 'Uses a connected personal account; public agents that enable it can query that data.' },
  { id: 'instagram', label: 'Instagram', group: 'optional', warning: 'Uses a connected personal account; public agents that enable it can query that data.' },
  { id: 'tiktok', label: 'TikTok', group: 'optional', warning: 'Uses a connected personal account; public agents that enable it can query that data.' },
  { id: 'github', label: 'GitHub', group: 'optional', warning: 'Uses a connected account token; public agents that enable it can query that data.' },
  { id: 'google_drive', label: 'Google Drive', group: 'optional', warning: 'Uses a connected personal account; public agents that enable it can query that data.' },
  { id: 'onenote', label: 'OneNote', group: 'optional', warning: 'Uses a connected personal account; public agents that enable it can query that data.' },
];

export const OPTIONAL_INTEGRATION_IDS = new Set(
  INTEGRATIONS_CATALOG.filter((i) => i.group === 'optional').map((i) => i.id),
);

export async function getIntegrationsOverview(): Promise<IntegrationItem[]> {
  const settings = await new SystemSettingsService().loadAll().catch(() => ({
    github_token: null, github_repo_token: null, tavily_api_key: null,
    anthropic_api_key: null, google_api_key: null, openai_api_key: null,
    resend_api_key: null, resend_from_email: null, default_chat_model: null,
  }));
  const toggles = new Map<string, boolean>();
  const toggleRows = (await pool.query('SELECT provider, enabled FROM v1_server_integrations').catch(() => ({ rows: [] }))).rows;
  for (const r of toggleRows) toggles.set(String(r.provider), r.enabled === true);

  const connCounts = new Map<string, number>();
  const connRows = (await pool.query(
    'SELECT provider, COUNT(*) AS n FROM integration_connections WHERE is_connected = TRUE GROUP BY 1',
  ).catch(() => ({ rows: [] }))).rows;
  for (const r of connRows) connCounts.set(String(r.provider).toLowerCase(), Number(r.n ?? 0));

  const emailCount = Number((await pool.query('SELECT COUNT(*) AS n FROM user_email_accounts').catch(() => ({ rows: [{ n: 0 }] }))).rows[0]?.n ?? 0);
  const igCount = Number((await pool.query('SELECT COUNT(*) AS n FROM user_instagram_account').catch(() => ({ rows: [{ n: 0 }] }))).rows[0]?.n ?? 0);
  const ttCount = Number((await pool.query('SELECT COUNT(*) AS n FROM user_tiktok_account').catch(() => ({ rows: [{ n: 0 }] }))).rows[0]?.n ?? 0);

  return INTEGRATIONS_CATALOG.map((item) => {
    const enabled = item.group === 'recommended' ? true : (toggles.get(item.id) ?? false);
    let configured = false;
    let connections = connCounts.get(item.id) ?? 0;
    if (item.id === 'web_search') configured = Boolean(settings.tavily_api_key || process.env.TAVILY_API_KEY);
    else if (item.id === 'email') { configured = Boolean(settings.resend_api_key || process.env.RESEND_API_KEY || emailCount > 0); connections = emailCount; }
    else if (item.id === 'github') configured = Boolean(settings.github_token || settings.github_repo_token || process.env.GITHUB_TOKEN);
    else if (item.id === 'instagram') { connections = igCount; configured = igCount > 0; }
    else if (item.id === 'tiktok') { connections = ttCount; configured = ttCount > 0; }
    else configured = connections > 0;
    return { ...item, enabled, configured, connections };
  });
}

export async function setOptionalIntegrationEnabled(provider: string, enabled: boolean, userId: string | null): Promise<boolean> {
  if (!OPTIONAL_INTEGRATION_IDS.has(provider)) return false;
  await pool.query(
    `INSERT INTO v1_server_integrations (provider, enabled, updated_by, updated_at) VALUES ($1, $2, $3, NOW())
     ON CONFLICT (provider) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [provider, enabled, userId],
  );
  return true;
}

// ---------------------------------------------------------------------------
// 4. Allerac API
// ---------------------------------------------------------------------------

export interface AuditLogRow {
  id: string;
  at: string | null;
  scope: string;
  operation: string;
  target: string | null;
  outcome: string;
  httpStatus: number | null;
  keyId: string | null;
  principalId: string | null;
}

export async function getAlleracApiOverview(): Promise<{ auditLog: AuditLogRow[] }> {
  const rows = (await pool.query(
    `SELECT id, at, scope, operation, target, outcome, http_status, key_id, principal_id
     FROM control_plane_audit_log
     ORDER BY at DESC LIMIT 50`,
  ).catch(() => ({ rows: [] }))).rows;
  return {
    auditLog: rows.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      at: iso(r.at),
      scope: String(r.scope),
      operation: String(r.operation),
      target: r.target == null ? null : String(r.target),
      outcome: String(r.outcome),
      httpStatus: r.http_status == null ? null : Number(r.http_status),
      keyId: r.key_id == null ? null : String(r.key_id),
      principalId: r.principal_id == null ? null : String(r.principal_id),
    })),
  };
}

// ---------------------------------------------------------------------------
// 5. Server monitor summary (paired with existing /logs Monitor)
// ---------------------------------------------------------------------------

export interface ServerMonitorSummary {
  services: Array<{ name: string; ok: boolean; detail: string }>;
  resources: { cpuCores: number; load1m: number; memoryUsedPct: number; memoryTotalGb: number };
  maintenance: Array<{ name: string; lastStatus: string | null; lastFinishedAt: string | null; runs: number }>;
}

export async function getServerMonitorSummary(): Promise<ServerMonitorSummary> {
  let dbOk = false;
  try {
    await pool.query('SELECT 1');
    dbOk = true;
  } catch {
    dbOk = false;
  }
  const ollama = await getOllamaInfo().catch(() => ({ connected: false, models: [], error: 'Not reachable' }));
  const fb = fallbackModelId();
  const fbLoaded = Boolean(fb && ollama.connected && ollama.models.some((m) => m.name === fb || m.name === `${fb}:latest`));

  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedPct = totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 100) : 0;

  const jobs = (await pool.query(
    'SELECT name, last_status, last_finished_at, runs FROM v1_maintenance_jobs ORDER BY name',
  ).catch(() => ({ rows: [] }))).rows;

  return {
    services: [
      { name: 'PostgreSQL', ok: dbOk, detail: dbOk ? 'Connected' : 'Unreachable' },
      {
        name: 'Shared Ollama',
        ok: ollama.connected,
        detail: ollama.connected
          ? `${ollama.models.length} model(s)${fb ? (fbLoaded ? `, fallback ${fb} loaded` : `, fallback ${fb} not loaded`) : ''}`
          : (ollama.error ?? 'Not reachable'),
      },
    ],
    resources: {
      cpuCores: os.cpus().length,
      load1m: Number(os.loadavg()[0].toFixed(2)),
      memoryUsedPct: usedPct,
      memoryTotalGb: Number((totalMem / (1024 ** 3)).toFixed(1)),
    },
    maintenance: jobs.map((r: Record<string, unknown>) => ({
      name: String(r.name),
      lastStatus: r.last_status == null ? null : String(r.last_status),
      lastFinishedAt: iso(r.last_finished_at),
      runs: Number(r.runs ?? 0),
    })),
  };
}

// ---------------------------------------------------------------------------
// 6. System
// ---------------------------------------------------------------------------

export interface SystemOverview {
  serverName: string | null;
  baseUrl: string | null;
  timeZone: string;
  retentionDays: number;
  purgeEnabled: boolean;
  lastPurgeAt: string | null;
  lastPurgeStatus: string | null;
  admins: Array<{ id: string; email: string; name: string | null; createdAt: string | null; lastAccessAt: string | null }>;
}

export async function getSystemOverview(): Promise<SystemOverview> {
  const admins = (await pool.query(
    `SELECT u.id, u.email, u.name, u.created_at,
            (SELECT MAX(s.created_at) FROM user_sessions s WHERE s.user_id = u.id) AS last_access_at
     FROM users u
     WHERE u.is_admin = TRUE
     ORDER BY u.created_at`,
  )).rows;

  const purge = (await pool.query(
    `SELECT last_finished_at, last_status FROM v1_maintenance_jobs WHERE name = 'conversation_purge'`,
  ).catch(() => ({ rows: [] }))).rows[0];

  return {
    serverName: serverDisplayName(null, process.env),
    baseUrl: process.env.NEXT_PUBLIC_APP_URL ?? process.env.APP_URL ?? null,
    timeZone: serverTimeZone(),
    retentionDays: RETENTION_DAYS,
    purgeEnabled: isTracesEnabled(),
    lastPurgeAt: purge ? iso(purge.last_finished_at) : null,
    lastPurgeStatus: purge?.last_status ? String(purge.last_status) : null,
    admins: admins.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      email: String(r.email),
      name: r.name == null ? null : String(r.name),
      createdAt: iso(r.created_at),
      lastAccessAt: iso(r.last_access_at),
    })),
  };
}
