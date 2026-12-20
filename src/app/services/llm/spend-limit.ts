// Per-domain cloud spend caps (domain_rate_limit_settings.daily_spend_usd and
// monthly_spend_usd), checked before every paid LLM call that names a domain.
//
// This is a soft cap: the spend is read from tokens_usage, cached for a few
// seconds and bumped locally after each recorded call, so a burst of parallel
// calls, or calls in another container, can pass it by a little. The hard cap
// is the provider's own limit on the key (see docs/operations/llm-spend.md).

import pool from '@/app/clients/db';
import { domainRateLimitSettingsService, type DomainRateLimitSettings } from '@/app/services/domains/domain-rate-limit-settings.service';
import { isFreeProvider } from './pricing';
import {
  alertBudgetThreshold,
  isBudgetFallbackEnabled,
  readCalendarSpend,
  serverTimeZone,
} from '@/app/lib/v1-budget';

export class SpendLimitExceededError extends Error {
  readonly code = 'spend_limit_exceeded';

  constructor(
    readonly domain: string,
    readonly window: 'daily' | 'monthly',
    readonly spentUsd: number,
    readonly limitUsd: number,
  ) {
    super(
      window === 'daily'
        ? `The "${domain}" domain reached its cloud spend limit for the last 24 hours.`
        : `The "${domain}" domain reached its cloud spend limit for this month.`,
    );
    this.name = 'SpendLimitExceededError';
  }
}

export function isSpendLimitExceededError(error: unknown): error is SpendLimitExceededError {
  return error instanceof Error && (error as { code?: unknown }).code === 'spend_limit_exceeded';
}

export interface DomainSpend {
  last24hUsd: number;
  monthUsd: number;
}

const CACHE_TTL_MS = 15_000;

interface CacheEntry {
  at: number;
  settings: DomainRateLimitSettings;
  spend: DomainSpend | null;
}

const cache = new Map<string, CacheEntry>();

/** Drops the cached caps and spend, e.g. right after an admin edits the caps. */
export function resetSpendLimitCache(): void {
  cache.clear();
}

function hasCap(settings: DomainRateLimitSettings): boolean {
  return settings.dailySpendUsd != null || settings.monthlySpendUsd != null;
}

/**
 * Cloud spend recorded for a domain: rolling 24 hours and the current calendar month.
 * With the V1 budget flag on, the month is the calendar month in the server time zone.
 */
export async function readDomainSpend(domain: string): Promise<DomainSpend> {
  if (isBudgetFallbackEnabled()) {
    const [rolling, calendar] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(estimated_cost_usd), 0) AS last24h
         FROM tokens_usage
         WHERE domain_slug = $1
           AND timestamp >= NOW() - INTERVAL '24 hours'`,
        [domain],
      ),
      readCalendarSpend(domain, serverTimeZone()),
    ]);
    return { last24hUsd: Number(rolling.rows[0]?.last24h) || 0, monthUsd: calendar.monthUsd };
  }
  const result = await pool.query(
    `SELECT
       COALESCE(SUM(estimated_cost_usd) FILTER (WHERE timestamp >= NOW() - INTERVAL '24 hours'), 0) AS last24h,
       COALESCE(SUM(estimated_cost_usd) FILTER (WHERE timestamp >= date_trunc('month', NOW())), 0) AS month
     FROM tokens_usage
     WHERE domain_slug = $1
       AND timestamp >= LEAST(NOW() - INTERVAL '24 hours', date_trunc('month', NOW()))`,
    [domain],
  );
  const row = result.rows[0] ?? {};
  return { last24hUsd: Number(row.last24h) || 0, monthUsd: Number(row.month) || 0 };
}

async function entryFor(domain: string): Promise<CacheEntry> {
  const cached = cache.get(domain);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;
  const settings = await domainRateLimitSettingsService.get(domain);
  const spend = hasCap(settings) ? await readDomainSpend(domain) : null;
  const entry = { at: Date.now(), settings, spend };
  cache.set(domain, entry);
  return entry;
}

/**
 * Throws SpendLimitExceededError when a paid call for this domain would go
 * over one of its caps. Free providers and calls without a domain always pass.
 * A failure to read the caps lets the call through: the provider's own key
 * limit still stands behind this one.
 */
export async function assertWithinSpendLimit(domain: string | null | undefined, provider: string): Promise<void> {
  if (!domain || isFreeProvider(provider)) return;
  let entry: CacheEntry;
  try {
    entry = await entryFor(domain);
  } catch (error) {
    console.error('[spend-limit] Could not read the spend caps of "%s":', domain, error);
    return;
  }
  const { settings, spend } = entry;
  if (!spend) return;
  if (settings.dailySpendUsd != null && spend.last24hUsd >= settings.dailySpendUsd) {
    throw new SpendLimitExceededError(domain, 'daily', spend.last24hUsd, settings.dailySpendUsd);
  }
  if (settings.monthlySpendUsd != null && spend.monthUsd >= settings.monthlySpendUsd) {
    throw new SpendLimitExceededError(domain, 'monthly', spend.monthUsd, settings.monthlySpendUsd);
  }
}

/**
 * Adds a just-recorded cost to the cached totals and sends threshold alerts.
 * Never throws.
 */
export async function noteDomainSpend(domain: string | null | undefined, costUsd: number): Promise<void> {
  if (!domain || !(costUsd > 0)) return;
  try {
    const entry = await entryFor(domain);
    if (!entry.spend) return;
    entry.spend.last24hUsd += costUsd;
    entry.spend.monthUsd += costUsd;
    const { settings, spend } = entry;
    if (settings.dailySpendUsd != null) {
      await domainRateLimitSettingsService.checkAndAlertSpend(domain, 'daily', spend.last24hUsd, settings.dailySpendUsd, settings);
    }
    if (settings.monthlySpendUsd != null) {
      await domainRateLimitSettingsService.checkAndAlertSpend(domain, 'monthly', spend.monthUsd, settings.monthlySpendUsd, settings);
      if (isBudgetFallbackEnabled()) {
        await alertBudgetThreshold(domain, spend.monthUsd, settings.monthlySpendUsd);
      }
    }
  } catch (error) {
    console.error('[spend-limit] Could not update the spend of "%s":', domain, error);
  }
}
