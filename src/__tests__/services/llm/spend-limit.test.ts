const query = jest.fn();
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: (...args: unknown[]) => query(...args) } }));

const getSettings = jest.fn();
const checkAndAlertSpend = jest.fn();
jest.mock('@/app/services/domains/domain-rate-limit-settings.service', () => ({
  domainRateLimitSettingsService: {
    get: (...args: unknown[]) => getSettings(...args),
    checkAndAlertSpend: (...args: unknown[]) => checkAndAlertSpend(...args),
  },
}));

import {
  assertWithinSpendLimit,
  isSpendLimitExceededError,
  noteDomainSpend,
  resetSpendLimitCache,
  SpendLimitExceededError,
} from '@/app/services/llm/spend-limit';

function settings(overrides: Record<string, unknown> = {}) {
  return {
    domainSlug: 'openworld',
    dailyRequests: null,
    dailyWindowSeconds: null,
    telegramBotToken: null,
    telegramChatId: null,
    alertThresholdsPercent: [50, 90],
    dailySpendUsd: null,
    monthlySpendUsd: null,
    ...overrides,
  };
}

describe('domain spend caps', () => {
  beforeEach(() => {
    query.mockReset();
    getSettings.mockReset();
    checkAndAlertSpend.mockReset();
    resetSpendLimitCache();
  });

  test('free providers and calls without a domain never check anything', async () => {
    await expect(assertWithinSpendLimit('openworld', 'ollama')).resolves.toBeUndefined();
    await expect(assertWithinSpendLimit('openworld', 'github')).resolves.toBeUndefined();
    await expect(assertWithinSpendLimit(null, 'anthropic')).resolves.toBeUndefined();
    expect(getSettings).not.toHaveBeenCalled();
  });

  test('a domain without caps does not read its spend', async () => {
    getSettings.mockResolvedValue(settings());
    await expect(assertWithinSpendLimit('openworld', 'anthropic')).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  test('blocks a paid call once the 24-hour cap is reached', async () => {
    getSettings.mockResolvedValue(settings({ dailySpendUsd: 5 }));
    query.mockResolvedValue({ rows: [{ last24h: '5.10', month: '20' }] });
    const error = await assertWithinSpendLimit('openworld', 'openai').catch(caught => caught);
    expect(error).toBeInstanceOf(SpendLimitExceededError);
    expect(isSpendLimitExceededError(error)).toBe(true);
    expect(error).toMatchObject({ domain: 'openworld', window: 'daily', limitUsd: 5 });
  });

  test('blocks on the monthly cap too', async () => {
    getSettings.mockResolvedValue(settings({ monthlySpendUsd: 30 }));
    query.mockResolvedValue({ rows: [{ last24h: '1', month: '30' }] });
    await expect(assertWithinSpendLimit('openworld', 'gemini')).rejects.toMatchObject({ window: 'monthly' });
  });

  test('recorded costs add to the cached spend until the cap is hit, with alerts', async () => {
    getSettings.mockResolvedValue(settings({ dailySpendUsd: 1, telegramBotToken: 't', telegramChatId: 'c' }));
    query.mockResolvedValue({ rows: [{ last24h: '0.50', month: '0.50' }] });

    await expect(assertWithinSpendLimit('openworld', 'anthropic')).resolves.toBeUndefined();
    await noteDomainSpend('openworld', 0.6);
    expect(checkAndAlertSpend).toHaveBeenCalledWith('openworld', 'daily', expect.closeTo(1.1, 6), 1, expect.anything());
    await expect(assertWithinSpendLimit('openworld', 'anthropic')).rejects.toBeInstanceOf(SpendLimitExceededError);
    // Read once, then served from the cache.
    expect(query).toHaveBeenCalledTimes(1);
  });

  test('a failure to read the caps lets the call through', async () => {
    getSettings.mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(assertWithinSpendLimit('openworld', 'anthropic')).resolves.toBeUndefined();
  });
});
