import pool from '@/app/clients/db';
import { encrypt, safeDecrypt } from '@/app/services/crypto/encryption.service';
import {
  peekOperationLimit,
  type OperationLimitOverride,
} from '@/app/lib/operation-limiter';
import { sendTelegramAlert } from '@/app/services/telegram/telegram-alert.service';

/** Internal shape — includes the decrypted bot token. Server-side use only (never send to the client). */
export interface DomainRateLimitSettings {
  domainSlug: string;
  dailyRequests: number | null;
  dailyWindowSeconds: number | null;
  telegramBotToken: string | null;
  telegramChatId: string | null;
  alertThresholdsPercent: number[];
  /** Cloud LLM spend cap over a rolling 24 hours, in USD. Null = no cap. */
  dailySpendUsd: number | null;
  /** Cloud LLM spend cap over the current calendar month (UTC), in USD. Null = no cap. */
  monthlySpendUsd: number | null;
}

/** Client-safe view — same as above but the secret is reduced to a boolean, matching the
 * convention used for other tokens in this codebase (see actions/user.ts's `githubConfigured`). */
export interface DomainRateLimitSettingsView {
  domainSlug: string;
  dailyRequests: number | null;
  dailyWindowSeconds: number | null;
  telegramBotTokenConfigured: boolean;
  telegramChatId: string | null;
  alertThresholdsPercent: number[];
  dailySpendUsd: number | null;
  monthlySpendUsd: number | null;
}

/** Input for saving from the UI: telegramBotToken is only sent when the user typed a new one —
 * omitted/undefined means "keep whatever is already stored". */
export interface SaveDomainRateLimitInput {
  domainSlug: string;
  dailyRequests: number | null;
  dailyWindowSeconds: number | null;
  telegramBotToken?: string;
  telegramChatId: string | null;
  alertThresholdsPercent: number[];
  /** Omitted = keep the stored cap; null = remove it. */
  dailySpendUsd?: number | null;
  /** Omitted = keep the stored cap; null = remove it. */
  monthlySpendUsd?: number | null;
}

export interface DomainRateLimitUsage {
  used: number;
  limit: number;
  windowSeconds: number;
  resetSeconds: number;
  usedPercent: number;
}

const DEFAULT_THRESHOLDS = [50, 90];

// In-memory "already alerted this window" tracking, per domain. Threshold
// alerts are best-effort telemetry, not a compliance guarantee — same caveat
// as operation-limiter.ts itself: state resets on app restart, and this is
// fine (a missed or duplicate alert is a minor inconvenience, not a security
// issue). Keyed by domain slug; cleared whenever usage drops below the last
// alerted level, which is how a new day's window reset is detected.
const alertState = new Map<string, { lastUsed: number; alertedPercents: Set<number> }>();
// Same idea for spend caps, keyed by `${domain}:${window}`.
const spendAlertState = new Map<string, { lastSpent: number; alertedPercents: Set<number> }>();

function money(value: unknown): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export class DomainRateLimitSettingsService {
  /** Full settings including the decrypted token — server-side callers only (route handlers, this service). */
  async get(domainSlug: string): Promise<DomainRateLimitSettings> {
    const result = await pool.query(
      `SELECT daily_requests, daily_window_seconds, telegram_bot_token, telegram_chat_id, alert_thresholds_percent,
              daily_spend_usd, monthly_spend_usd
       FROM domain_rate_limit_settings WHERE domain_slug = $1`,
      [domainSlug],
    );
    const row = result.rows[0];
    return {
      domainSlug,
      dailyRequests: row?.daily_requests ?? null,
      dailyWindowSeconds: row?.daily_window_seconds ?? null,
      telegramBotToken: row?.telegram_bot_token ? safeDecrypt(row.telegram_bot_token) : null,
      telegramChatId: row?.telegram_chat_id ?? null,
      alertThresholdsPercent: row?.alert_thresholds_percent ?? DEFAULT_THRESHOLDS,
      dailySpendUsd: money(row?.daily_spend_usd),
      monthlySpendUsd: money(row?.monthly_spend_usd),
    };
  }

  /** Client-safe read for the self-service panel — never exposes the raw token. */
  async getView(domainSlug: string): Promise<DomainRateLimitSettingsView> {
    const settings = await this.get(domainSlug);
    return {
      domainSlug: settings.domainSlug,
      dailyRequests: settings.dailyRequests,
      dailyWindowSeconds: settings.dailyWindowSeconds,
      telegramBotTokenConfigured: settings.telegramBotToken != null,
      telegramChatId: settings.telegramChatId,
      alertThresholdsPercent: settings.alertThresholdsPercent,
      dailySpendUsd: settings.dailySpendUsd,
      monthlySpendUsd: settings.monthlySpendUsd,
    };
  }

  async save(input: SaveDomainRateLimitInput): Promise<void> {
    if (input.dailyRequests != null && input.dailyRequests <= 0) {
      throw new Error('dailyRequests must be a positive number');
    }
    if (input.dailyWindowSeconds != null && input.dailyWindowSeconds <= 0) {
      throw new Error('dailyWindowSeconds must be a positive number');
    }
    for (const [name, value] of [['dailySpendUsd', input.dailySpendUsd], ['monthlySpendUsd', input.monthlySpendUsd]] as const) {
      if (value != null && !(Number.isFinite(value) && value > 0)) {
        throw new Error(`${name} must be a positive number`);
      }
    }
    const thresholds = input.alertThresholdsPercent
      .filter(value => Number.isInteger(value) && value > 0 && value <= 100)
      .sort((a, b) => a - b);

    // A blank token field means "leave the stored token untouched", not "clear it" —
    // use clearTelegramConfig() to actually remove it.
    const needsExisting = input.telegramBotToken == null
      || input.dailySpendUsd === undefined
      || input.monthlySpendUsd === undefined;
    const existing = needsExisting ? await this.get(input.domainSlug) : null;
    let encryptedToken: string | null;
    if (input.telegramBotToken != null) {
      encryptedToken = encrypt(input.telegramBotToken);
    } else {
      encryptedToken = existing?.telegramBotToken ? encrypt(existing.telegramBotToken) : null;
    }
    const dailySpendUsd = input.dailySpendUsd === undefined ? existing?.dailySpendUsd ?? null : input.dailySpendUsd;
    const monthlySpendUsd = input.monthlySpendUsd === undefined ? existing?.monthlySpendUsd ?? null : input.monthlySpendUsd;

    await pool.query(
      `INSERT INTO domain_rate_limit_settings
         (domain_slug, daily_requests, daily_window_seconds, telegram_bot_token, telegram_chat_id, alert_thresholds_percent,
          daily_spend_usd, monthly_spend_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (domain_slug) DO UPDATE SET
         daily_requests = EXCLUDED.daily_requests,
         daily_window_seconds = EXCLUDED.daily_window_seconds,
         telegram_bot_token = EXCLUDED.telegram_bot_token,
         telegram_chat_id = EXCLUDED.telegram_chat_id,
         alert_thresholds_percent = EXCLUDED.alert_thresholds_percent,
         daily_spend_usd = EXCLUDED.daily_spend_usd,
         monthly_spend_usd = EXCLUDED.monthly_spend_usd,
         updated_at = NOW()`,
      [
        input.domainSlug,
        input.dailyRequests,
        input.dailyWindowSeconds,
        encryptedToken,
        input.telegramChatId,
        thresholds.length > 0 ? thresholds : DEFAULT_THRESHOLDS,
        dailySpendUsd,
        monthlySpendUsd,
      ],
    );
  }

  async clearTelegramConfig(domainSlug: string): Promise<void> {
    await pool.query(
      `UPDATE domain_rate_limit_settings
       SET telegram_bot_token = NULL, telegram_chat_id = NULL, updated_at = NOW()
       WHERE domain_slug = $1`,
      [domainSlug],
    );
  }

  /** The override to feed into acquireOperationLimit/peekOperationLimit for this domain's 'public-chat' bucket. */
  toOverride(settings: DomainRateLimitSettings): OperationLimitOverride {
    return {
      requests: settings.dailyRequests ?? undefined,
      windowMs: settings.dailyWindowSeconds != null ? settings.dailyWindowSeconds * 1_000 : undefined,
    };
  }

  /** Reads usage given already-loaded settings — use this when the caller has already fetched them (e.g. messages/route.ts). */
  usageFromSettings(settings: DomainRateLimitSettings, userId: string): DomainRateLimitUsage {
    const status = peekOperationLimit('public-chat', userId, this.toOverride(settings));
    return {
      ...status,
      usedPercent: status.limit > 0 ? Math.floor((status.used / status.limit) * 100) : 0,
    };
  }

  async getUsage(domainSlug: string, userId: string): Promise<DomainRateLimitUsage> {
    const settings = await this.get(domainSlug);
    return this.usageFromSettings(settings, userId);
  }

  /**
   * Fire-and-forget: checks whether current usage just crossed a configured
   * threshold and, if so, sends a Telegram alert. Never throws — a failed
   * alert should never break the chat request that triggered it.
   */
  async checkAndAlert(domainSlug: string, usage: DomainRateLimitUsage, settings: DomainRateLimitSettings): Promise<void> {
    if (!settings.telegramBotToken || !settings.telegramChatId) return;

    const state = alertState.get(domainSlug) ?? { lastUsed: 0, alertedPercents: new Set<number>() };
    if (usage.used < state.lastUsed) {
      // Usage dropped since last check — the window rolled over. Start fresh.
      state.alertedPercents.clear();
    }
    state.lastUsed = usage.used;

    const crossed = settings.alertThresholdsPercent
      .filter(threshold => usage.usedPercent >= threshold && !state.alertedPercents.has(threshold))
      .sort((a, b) => a - b);

    if (crossed.length === 0) {
      alertState.set(domainSlug, state);
      return;
    }

    const highest = crossed[crossed.length - 1];
    for (const threshold of crossed) state.alertedPercents.add(threshold);
    alertState.set(domainSlug, state);

    try {
      await sendTelegramAlert(
        settings.telegramBotToken,
        settings.telegramChatId,
        `⚠️ *${domainSlug}* atingiu *${highest}%* do limite diário de requisições ` +
        `(${usage.used}/${usage.limit}). Reseta em ~${Math.ceil(usage.resetSeconds / 3600)}h.`,
      );
    } catch (error) {
      console.error(`[domain-rate-limit] Failed to send Telegram alert for domain "${domainSlug}":`, error);
    }
  }

  /**
   * Fire-and-forget, like checkAndAlert: sends a Telegram alert when a spend
   * cap's usage just crossed a configured threshold. Never throws.
   */
  async checkAndAlertSpend(
    domainSlug: string,
    window: 'daily' | 'monthly',
    spentUsd: number,
    limitUsd: number,
    settings: DomainRateLimitSettings,
  ): Promise<void> {
    if (!settings.telegramBotToken || !settings.telegramChatId || limitUsd <= 0) return;

    const key = `${domainSlug}:${window}`;
    const state = spendAlertState.get(key) ?? { lastSpent: 0, alertedPercents: new Set<number>() };
    if (spentUsd < state.lastSpent) state.alertedPercents.clear();
    state.lastSpent = spentUsd;

    const usedPercent = Math.floor((spentUsd / limitUsd) * 100);
    const crossed = settings.alertThresholdsPercent
      .filter(threshold => usedPercent >= threshold && !state.alertedPercents.has(threshold))
      .sort((a, b) => a - b);
    spendAlertState.set(key, state);
    if (crossed.length === 0) return;

    const highest = crossed[crossed.length - 1];
    for (const threshold of crossed) state.alertedPercents.add(threshold);

    const period = window === 'daily' ? 'das últimas 24h' : 'do mês';
    try {
      await sendTelegramAlert(
        settings.telegramBotToken,
        settings.telegramChatId,
        `💸 *${domainSlug}* atingiu *${highest}%* do limite de gasto ${period} ` +
        `(US$ ${spentUsd.toFixed(2)} de US$ ${limitUsd.toFixed(2)}).`,
      );
    } catch (error) {
      console.error('[domain-rate-limit] Failed to send spend alert for domain "%s":', domainSlug, error);
    }
  }
}

export const domainRateLimitSettingsService = new DomainRateLimitSettingsService();
