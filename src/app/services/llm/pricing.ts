// Prices LLM usage in USD.
//
// Source order: an admin's manual price (model_pricing.manual_override, set from
// the Metrics tab) → the @pydantic/genai-prices catalog bundled with the app →
// unpriced. The catalog never fetches anything at runtime (updatePrices is not
// called), so pricing works offline; a newer catalog arrives with a dependency
// bump.
//
// Ollama runs locally and GitHub Models is used on its free tier, so both are
// recorded as free.

import { calcPrice } from '@pydantic/genai-prices';
import pool from '@/app/clients/db';
import type { NormalizedUsage } from './usage-normalize';

export type CostStatus = 'priced' | 'unpriced' | 'free';
export type PriceSource = 'manual' | 'catalog' | 'free' | 'none';

export interface PricedUsage {
  costUsd: number;
  status: CostStatus;
  source: PriceSource;
}

export interface ModelRates {
  inputPer1m: number;
  outputPer1m: number;
  cacheReadPer1m: number | null;
  /** Higher rates the whole call pays once its input is long enough; null when there are none. */
  longPrompt: { inputPer1m: number; outputPer1m: number } | null;
}

/** Small enough to stay under every catalog price tier. */
const SAMPLE_TOKENS = 1_000;

const FREE_PROVIDERS = new Set(['ollama', 'github']);

/** Our provider name → the catalog's provider id. */
const CATALOG_PROVIDER: Record<string, string> = {
  anthropic: 'anthropic',
  openai: 'openai',
  gemini: 'google',
};

const MANUAL_TTL_MS = 60_000;
let manualCache: { at: number; byModel: Map<string, { input: number; output: number }> } | null = null;

/** Drop the cached manual prices, e.g. right after an admin saves one. */
export function invalidatePricingCache(): void {
  manualCache = null;
}

async function manualPrices(): Promise<Map<string, { input: number; output: number }>> {
  if (manualCache && Date.now() - manualCache.at < MANUAL_TTL_MS) return manualCache.byModel;
  const byModel = new Map<string, { input: number; output: number }>();
  try {
    const result = await pool.query(
      `SELECT model_id, input_price_per_1m, output_price_per_1m
       FROM model_pricing WHERE manual_override`,
    );
    for (const row of result.rows) {
      byModel.set(row.model_id, {
        input: Number(row.input_price_per_1m),
        output: Number(row.output_price_per_1m),
      });
    }
  } catch (error) {
    // No manual prices is a safe default: the catalog still prices the call.
    console.error('[pricing] Failed to load manual prices:', error);
  }
  manualCache = { at: Date.now(), byModel };
  return byModel;
}

export function isFreeProvider(provider: string): boolean {
  return FREE_PROVIDERS.has(provider);
}

/** Catalog price of one call, or null when the catalog does not know the model. */
export function catalogCost(provider: string, model: string, usage: NormalizedUsage): number | null {
  const providerId = CATALOG_PROVIDER[provider];
  if (!providerId) return null;
  try {
    const result = calcPrice({
      input_tokens: usage.promptTokens,
      output_tokens: usage.completionTokens,
      cache_read_tokens: usage.cacheReadTokens,
      cache_write_tokens: usage.cacheWriteTokens,
    }, model, { providerId });
    return result ? result.total_price : null;
  } catch (error) {
    console.error('[pricing] Catalog failed to price %s/%s:', provider, model, error);
    return null;
  }
}

/**
 * Catalog rates per 1M tokens, for display. Null when the catalog does not know the model.
 *
 * Some models charge more for the whole call once its input passes a size
 * (e.g. 272k tokens for GPT-5.6, 200k for Gemini Pro). The rates here are the
 * normal ones, read from a small call; longPrompt holds the higher ones, read
 * from a 1M-token call, when they differ.
 */
export function catalogRates(provider: string, model: string): ModelRates | null {
  const providerId = CATALOG_PROVIDER[provider];
  if (!providerId) return null;
  const per1m = (usd: number, tokens: number) => Math.round((usd * 1_000_000 / tokens) * 1e6) / 1e6;
  try {
    const small = calcPrice({ input_tokens: SAMPLE_TOKENS, output_tokens: SAMPLE_TOKENS }, model, { providerId });
    if (!small) return null;
    const cached = calcPrice({ input_tokens: SAMPLE_TOKENS, cache_read_tokens: SAMPLE_TOKENS, output_tokens: 0 }, model, { providerId });
    const large = calcPrice({ input_tokens: 1_000_000, output_tokens: 1_000_000 }, model, { providerId });
    const rates: ModelRates = {
      inputPer1m: per1m(small.input_price, SAMPLE_TOKENS),
      outputPer1m: per1m(small.output_price, SAMPLE_TOKENS),
      cacheReadPer1m: cached ? per1m(cached.input_price, SAMPLE_TOKENS) : null,
      longPrompt: null,
    };
    if (large) {
      const longPrompt = { inputPer1m: per1m(large.input_price, 1_000_000), outputPer1m: per1m(large.output_price, 1_000_000) };
      if (longPrompt.inputPer1m !== rates.inputPer1m || longPrompt.outputPer1m !== rates.outputPer1m) {
        rates.longPrompt = longPrompt;
      }
    }
    return rates;
  } catch {
    return null;
  }
}

export async function priceUsage(provider: string, model: string, usage: NormalizedUsage): Promise<PricedUsage> {
  if (isFreeProvider(provider)) return { costUsd: 0, status: 'free', source: 'free' };

  const manual = (await manualPrices()).get(model);
  if (manual) {
    // A manual price has no cache rate: every input token pays the input price.
    const costUsd = (usage.promptTokens / 1_000_000) * manual.input
      + (usage.completionTokens / 1_000_000) * manual.output;
    return { costUsd, status: 'priced', source: 'manual' };
  }

  const catalog = catalogCost(provider, model, usage);
  if (catalog !== null) return { costUsd: catalog, status: 'priced', source: 'catalog' };

  console.warn('[pricing] No price for %s/%s; recorded as unpriced', provider, model);
  return { costUsd: 0, status: 'unpriced', source: 'none' };
}
