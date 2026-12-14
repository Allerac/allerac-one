const query = jest.fn();
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: (...args: unknown[]) => query(...args) } }));

import { catalogRates, invalidatePricingCache, priceUsage } from '@/app/services/llm/pricing';
import type { NormalizedUsage } from '@/app/services/llm/usage-normalize';

function usage(overrides: Partial<NormalizedUsage> = {}): NormalizedUsage {
  return {
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    estimated: false,
    ...overrides,
  };
}

describe('priceUsage', () => {
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    invalidatePricingCache();
  });

  test('Ollama and GitHub Models are free and never read prices', async () => {
    await expect(priceUsage('ollama', 'qwen2.5:3b', usage())).resolves.toEqual({ costUsd: 0, status: 'free', source: 'free' });
    await expect(priceUsage('github', 'gpt-4o', usage())).resolves.toEqual({ costUsd: 0, status: 'free', source: 'free' });
    expect(query).not.toHaveBeenCalled();
  });

  test('prices a known model from the bundled catalog', async () => {
    const rates = catalogRates('anthropic', 'claude-haiku-4-5-20251001');
    expect(rates).not.toBeNull();
    const priced = await priceUsage('anthropic', 'claude-haiku-4-5-20251001', usage());
    expect(priced.status).toBe('priced');
    expect(priced.source).toBe('catalog');
    expect(priced.costUsd).toBeCloseTo(rates!.inputPer1m + rates!.outputPer1m, 6);
  });

  test('shows the normal rates of a tiered model, and its long-prompt rates apart', async () => {
    // GPT-5.6 Luna: $0.20 / $1.20 per 1M, and $0.40 / $1.80 for the whole call past 272k input.
    const rates = catalogRates('openai', 'gpt-5.6-luna');
    expect(rates).toEqual({
      inputPer1m: 0.2,
      outputPer1m: 1.2,
      cacheReadPer1m: 0.02,
      longPrompt: { inputPer1m: 0.4, outputPer1m: 1.8 },
    });
    expect(catalogRates('anthropic', 'claude-sonnet-4-6')?.longPrompt).toBeNull();

    const normal = await priceUsage('openai', 'gpt-5.6-luna', usage({ promptTokens: 5832, completionTokens: 19 }));
    expect(normal.costUsd).toBeCloseTo(0.0011892, 7);
    const long = await priceUsage('openai', 'gpt-5.6-luna', usage({ promptTokens: 300_000, completionTokens: 0 }));
    expect(long.costUsd).toBeCloseTo(0.12, 6);
  });

  test('cache reads cost less than plain input', async () => {
    const plain = await priceUsage('anthropic', 'claude-sonnet-4-6', usage({ completionTokens: 0 }));
    const cached = await priceUsage('anthropic', 'claude-sonnet-4-6', usage({ completionTokens: 0, cacheReadTokens: 1_000_000 }));
    expect(cached.costUsd).toBeLessThan(plain.costUsd);
  });

  test('an admin manual price wins over the catalog', async () => {
    query.mockResolvedValueOnce({ rows: [{ model_id: 'gpt-4o', input_price_per_1m: '1.000000', output_price_per_1m: '2.000000' }] });
    const priced = await priceUsage('openai', 'gpt-4o', usage());
    expect(priced).toEqual({ costUsd: 3, status: 'priced', source: 'manual' });
  });

  test('an unknown model is recorded as unpriced, not silently free', async () => {
    const priced = await priceUsage('openai', 'not-a-real-model-xyz', usage());
    expect(priced).toEqual({ costUsd: 0, status: 'unpriced', source: 'none' });
  });
});
