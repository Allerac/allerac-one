// Records LLM usage: one tokens_usage row per provider call, priced at write
// time, attributed to a purpose, user, conversation and domain. Also tells the
// operator when a provider refuses calls because the credits ran out.

import { MetricsService } from '@/app/services/infrastructure/metrics.service';
import { domainRateLimitSettingsService } from '@/app/services/domains/domain-rate-limit-settings.service';
import { sendTelegramAlert } from '@/app/services/telegram/telegram-alert.service';
import { priceUsage } from './pricing';
import { noteDomainSpend } from './spend-limit';
import type { LLMPurpose, NormalizedUsage } from './usage-normalize';

export * from './usage-normalize';

const metricsService = new MetricsService();

export interface UsageAttribution {
  purpose: LLMPurpose;
  userId?: string | null;
  conversationId?: string | null;
  domain?: string | null;
}

export interface RecordUsageInput {
  provider: string;
  model: string;
  usage: NormalizedUsage;
  attribution: UsageAttribution;
  metadata?: Record<string, unknown>;
}

/** Records one call and returns its cost in USD. Never throws: accounting must not break a reply. */
export async function recordLlmUsage(input: RecordUsageInput): Promise<number> {
  try {
    const priced = await priceUsage(input.provider, input.model, input.usage);
    await metricsService.logTokenUsage({
      model: input.model,
      provider: input.provider,
      prompt_tokens: input.usage.promptTokens,
      completion_tokens: input.usage.completionTokens,
      total_tokens: input.usage.promptTokens + input.usage.completionTokens,
      cache_read_tokens: input.usage.cacheReadTokens,
      cache_write_tokens: input.usage.cacheWriteTokens,
      reasoning_tokens: input.usage.reasoningTokens,
      usage_estimated: input.usage.estimated,
      estimated_cost_usd: priced.costUsd,
      cost_status: priced.status,
      purpose: input.attribution.purpose,
      domain_slug: input.attribution.domain ?? undefined,
      user_id: input.attribution.userId ?? undefined,
      conversation_id: input.attribution.conversationId ?? undefined,
      metadata: { ...input.metadata, price_source: priced.source },
    });
    await noteDomainSpend(input.attribution.domain, priced.costUsd);
    return priced.costUsd;
  } catch (error) {
    console.error('[usage] Failed to record LLM usage:', error);
    return 0;
  }
}

// ── Billing errors ──────────────────────────────────────────────────────────

export type BillingErrorKind = 'credit_exhausted' | 'provider_spend_limit';

/**
 * Recognizes a provider refusing a call for billing reasons:
 * - Anthropic: 400 "Your credit balance is too low to access the Anthropic API".
 * - OpenAI: 429 insufficient_quota (prepaid credits used up), or a project's
 *   hard spend limit (project_spend_limit_exceeded, billing_hard_limit_reached).
 */
export function classifyBillingError(
  provider: string,
  message: string | undefined,
  code?: string | null,
): BillingErrorKind | null {
  const text = (message ?? '').toLowerCase();
  if (provider === 'anthropic' && text.includes('credit balance')) return 'credit_exhausted';
  if (provider === 'openai') {
    if (code === 'insufficient_quota' || text.includes('exceeded your current quota')) return 'credit_exhausted';
    if (code === 'project_spend_limit_exceeded' || code === 'billing_hard_limit_reached') return 'provider_spend_limit';
  }
  return null;
}

const ALERT_INTERVAL_MS = 60 * 60 * 1000;
const lastBillingAlert = new Map<string, number>();

/** For tests. */
export function resetBillingAlerts(): void {
  lastBillingAlert.clear();
}

/**
 * Tells the operator, at most once an hour per provider and kind, through the
 * Telegram channel in LLM_ALERT_TELEGRAM_BOT_TOKEN / LLM_ALERT_TELEGRAM_CHAT_ID
 * and the domain's own alert channel when it has one. Never throws.
 */
export async function notifyBillingError(provider: string, kind: BillingErrorKind, domain?: string | null): Promise<void> {
  const key = `${provider}:${kind}`;
  const last = lastBillingAlert.get(key) ?? 0;
  if (Date.now() - last < ALERT_INTERVAL_MS) return;
  lastBillingAlert.set(key, Date.now());

  const reason = kind === 'credit_exhausted'
    ? 'os créditos acabaram'
    : 'o limite de gasto da chave foi atingido';
  const text = `🚨 *${provider}* recusou chamadas: ${reason}. ` +
    'Os modelos desse provedor estão parados até recarregar ou subir o limite.' +
    (domain ? ` (domínio: ${domain})` : '');
  console.error('[usage] %s billing error: %s%s', provider, kind, domain ? ` (domain ${domain})` : '');

  const targets: Array<{ token: string; chatId: string }> = [];
  const envToken = process.env.LLM_ALERT_TELEGRAM_BOT_TOKEN?.trim();
  const envChat = process.env.LLM_ALERT_TELEGRAM_CHAT_ID?.trim();
  if (envToken && envChat) targets.push({ token: envToken, chatId: envChat });
  if (domain) {
    try {
      const settings = await domainRateLimitSettingsService.get(domain);
      if (settings.telegramBotToken && settings.telegramChatId
        && !(settings.telegramBotToken === envToken && settings.telegramChatId === envChat)) {
        targets.push({ token: settings.telegramBotToken, chatId: settings.telegramChatId });
      }
    } catch (error) {
      console.error('[usage] Could not read the domain alert channel:', error);
    }
  }
  for (const target of targets) {
    try {
      await sendTelegramAlert(target.token, target.chatId, text);
    } catch (error) {
      console.error('[usage] Billing alert failed:', error);
    }
  }
}
