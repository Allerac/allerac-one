/**
 * V1 budget fallback on the public API path (decisions D3.2 and D4).
 *
 * Off unless ALLERAC_V1_BUDGET_FALLBACK_ENABLED is exactly "true". When off,
 * the spend caps behave exactly as before and no new fields are returned.
 *
 * When on:
 * - The monthly cap and "today" use the calendar month and calendar day in the
 *   server time zone (ALLERAC_SERVER_TIMEZONE, default UTC). The rolling
 *   24-hour cap stays an abuse limit and keeps returning 429.
 * - A public API turn that hits the monthly cap is answered by the shared
 *   local Ollama fallback model (ALLERAC_V1_FALLBACK_MODEL) instead of
 *   429 spend_limit_exceeded. Paid tools are not offered to it.
 * - If the fallback cannot answer, the caller gets a pause-style message.
 * - The public reply gains the additive meta.mode field:
 *   "normal", "fallback" or "paused".
 * - The admin is alerted at 80% of the monthly budget and when the Unit
 *   enters fallback (or pauses).
 */

import { AsyncLocalStorage } from 'async_hooks';
import pool from '@/app/clients/db';
import { MODELS } from '@/app/services/llm/models';
import { domainRateLimitSettingsService } from '@/app/services/domains/domain-rate-limit-settings.service';
import { sendTelegramAlert } from '@/app/services/telegram/telegram-alert.service';

export type BudgetMode = 'normal' | 'fallback' | 'paused';

export interface BudgetContext {
  /** True only for requests on the public /api/v1 messages path. */
  publicPath: boolean;
  mode: BudgetMode;
}

const storage = new AsyncLocalStorage<BudgetContext>();

export function isBudgetFallbackEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED === 'true';
}

export function serverTimeZone(env: Record<string, string | undefined> = process.env): string {
  const tz = env.ALLERAC_SERVER_TIMEZONE?.trim();
  if (!tz) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    console.error('[v1-budget] Invalid ALLERAC_SERVER_TIMEZONE "%s"; using UTC.', tz);
    return 'UTC';
  }
}

export function runWithBudgetContext<T>(context: BudgetContext, fn: () => Promise<T>): Promise<T> {
  if (!isBudgetFallbackEnabled()) return fn();
  return storage.run(context, fn);
}

export function fallbackAllowedHere(): boolean {
  return isBudgetFallbackEnabled() && storage.getStore()?.publicPath === true;
}

export function setBudgetMode(mode: BudgetMode): void {
  const context = storage.getStore();
  if (context) context.mode = mode;
}

export function currentBudgetMode(): BudgetMode | null {
  if (!isBudgetFallbackEnabled()) return null;
  return storage.getStore()?.mode ?? null;
}

const OLLAMA_TAG = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,120}$/;

/** The shared local fallback model for this server, or null when none is usable. */
export function fallbackModelId(env: Record<string, string | undefined> = process.env): string | null {
  const configured = env.ALLERAC_V1_FALLBACK_MODEL?.trim();
  if (!configured || !OLLAMA_TAG.test(configured)) return null;
  const known = MODELS.find((model) => model.id === configured);
  if (known && known.provider !== 'ollama') return null;
  return configured;
}

/** Calendar month key in the server time zone, e.g. "2026-12". */
export function monthKey(now: Date = new Date(), tz: string = serverTimeZone()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit' }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '0000';
  const month = parts.find((p) => p.type === 'month')?.value ?? '00';
  return `${year}-${month}`;
}

export interface CalendarSpend {
  todayUsd: number;
  monthUsd: number;
  /** Rows in the month whose cost could not be priced; shown as unknown, not zero. */
  unpricedRows: number;
}

/**
 * Spend of a domain for the calendar day and calendar month in the server
 * time zone. Day and month starts are computed in PostgreSQL, so DST follows
 * the database time zone rules.
 */
export async function readCalendarSpend(domain: string, tz: string = serverTimeZone()): Promise<CalendarSpend> {
  const result = await pool.query(
    `WITH bounds AS (
       SELECT (date_trunc('day', NOW() AT TIME ZONE $2) AT TIME ZONE $2) AS day_start,
              (date_trunc('month', NOW() AT TIME ZONE $2) AT TIME ZONE $2) AS month_start
     )
     SELECT
       COALESCE(SUM(estimated_cost_usd) FILTER (WHERE timestamp >= bounds.day_start), 0) AS today,
       COALESCE(SUM(estimated_cost_usd), 0) AS month,
       COUNT(*) FILTER (WHERE estimated_cost_usd IS NULL) AS unpriced
     FROM tokens_usage, bounds
     WHERE domain_slug = $1
       AND timestamp >= bounds.month_start
     GROUP BY bounds.day_start`,
    [domain, tz],
  );
  const row = result.rows[0] ?? {};
  return {
    todayUsd: Number(row.today) || 0,
    monthUsd: Number(row.month) || 0,
    unpricedRows: Number(row.unpriced) || 0,
  };
}

export const PAUSE_MESSAGES: Record<string, string> = {
  en: 'This assistant is temporarily unavailable. Please try again later.',
  pt: 'Este assistente está temporariamente indisponível. Tente novamente mais tarde.',
  es: 'Este asistente no está disponible temporalmente. Inténtalo de nuevo más tarde.',
};

export function pauseMessage(locale: string | undefined): string {
  return PAUSE_MESSAGES[(locale ?? 'en').split('-')[0]] ?? PAUSE_MESSAGES.en;
}

/** Short, RAG-only instruction appended for fallback answers. */
export const FALLBACK_SYSTEM_NOTE =
  'Budget mode: answer briefly, in at most a few sentences, using only the information already provided in this conversation and its retrieved context. Do not use tools. If the information is not enough, say that you do not know.';

/**
 * The only tools a fallback turn may use: knowledge retrieval (RAG).
 * Every other tool is removed from the fallback turn and refused if called.
 */
export const FALLBACK_ALLOWED_TOOL_NAMES = new Set(['search_knowledge']);

async function alertAdmin(domain: string, text: string): Promise<void> {
  console.warn('[v1-budget] %s', text);
  try {
    const settings = await domainRateLimitSettingsService.get(domain);
    if (settings.telegramBotToken && settings.telegramChatId) {
      await sendTelegramAlert(settings.telegramBotToken, settings.telegramChatId, text);
    }
  } catch (error) {
    console.error('[v1-budget] Could not send the budget alert for "%s":', domain, error);
  }
}

const alerted80 = new Set<string>();
const fallbackState = new Map<string, { month: string; mode: 'fallback' | 'paused' }>();

/** Alerts once per domain and calendar month when monthly spend reaches 80% (and is below 100%). Never throws. */
export async function alertBudgetThreshold(domain: string, monthUsd: number, limitUsd: number): Promise<void> {
  if (!(limitUsd > 0) || monthUsd < 0.8 * limitUsd || monthUsd >= limitUsd) return;
  const key = `${domain}:${monthKey()}`;
  if (alerted80.has(key)) return;
  alerted80.add(key);
  const percent = Math.floor((monthUsd / limitUsd) * 100);
  await alertAdmin(domain, `${domain} reached ${percent}% of its monthly budget (USD ${monthUsd.toFixed(2)} of USD ${limitUsd.toFixed(2)}).`);
}

/** Alerts when the Unit enters fallback or pause, once per state and month. Never throws. */
export async function alertBudgetMode(domain: string, mode: 'fallback' | 'paused'): Promise<void> {
  const month = monthKey();
  const previous = fallbackState.get(domain);
  if (previous && previous.month === month && previous.mode === mode) return;
  fallbackState.set(domain, { month, mode });
  await alertAdmin(
    domain,
    mode === 'fallback'
      ? `${domain} reached its monthly budget and entered fallback: public answers now come from the local model.`
      : `${domain} reached its monthly budget and the local fallback is unavailable: public answers are paused.`,
  );
}

/** Called after a public turn that ran normally, so the next fallback entry alerts again. */
export function noteNormalTurn(domain: string): void {
  fallbackState.delete(domain);
}

export function resetBudgetAlertState(): void {
  alerted80.clear();
  fallbackState.clear();
}

export function isMonthlySpendError(error: unknown): boolean {
  // Checked by code, not instanceof, to avoid importing spend-limit (which imports this module).
  return error instanceof Error
    && (error as { code?: unknown }).code === 'spend_limit_exceeded'
    && (error as { window?: unknown }).window === 'monthly';
}
