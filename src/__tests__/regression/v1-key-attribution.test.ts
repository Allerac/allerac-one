/** @jest-environment node */
/**
 * V1 S2: per-key attribution (decision D7), behind ALLERAC_V1_KEY_ATTRIBUTION_ENABLED.
 */
import fs from 'fs';
import path from 'path';

const mockQuery = jest.fn();
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: (...args: unknown[]) => mockQuery(...args) } }));

import {
  attributeConversation,
  attributeLatestUserMessage,
  currentKeyAttribution,
  isKeyAttributionEnabled,
  recordPublicKeyUsage,
  runWithKeyAttribution,
} from '@/app/lib/v1-attribution';

const original = process.env.ALLERAC_V1_KEY_ATTRIBUTION_ENABLED;
afterEach(() => {
  if (original === undefined) delete process.env.ALLERAC_V1_KEY_ATTRIBUTION_ENABLED;
  else process.env.ALLERAC_V1_KEY_ATTRIBUTION_ENABLED = original;
  mockQuery.mockReset();
});

describe('attribution flag', () => {
  it('is off unless exactly "true"', () => {
    expect(isKeyAttributionEnabled({})).toBe(false);
    expect(isKeyAttributionEnabled({ ALLERAC_V1_KEY_ATTRIBUTION_ENABLED: '1' })).toBe(false);
    expect(isKeyAttributionEnabled({ ALLERAC_V1_KEY_ATTRIBUTION_ENABLED: 'true' })).toBe(true);
  });
});

describe('flag off: no database access and no request context', () => {
  beforeEach(() => { delete process.env.ALLERAC_V1_KEY_ATTRIBUTION_ENABLED; });

  it('does not open a context', async () => {
    const seen = await runWithKeyAttribution({ apiKeyId: 'k', source: 'public' }, async () => currentKeyAttribution());
    expect(seen).toBeUndefined();
  });

  it('writes nothing', async () => {
    await attributeConversation('c', 'k');
    await attributeLatestUserMessage('c', 'k');
    await recordPublicKeyUsage('k', 'chat:write', true);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('flag on', () => {
  beforeEach(() => {
    process.env.ALLERAC_V1_KEY_ATTRIBUTION_ENABLED = 'true';
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
  });

  it('exposes the request context only inside the attributed call', async () => {
    const context = { apiKeyId: null as string | null, source: 'public' as const };
    const seen = await runWithKeyAttribution(context, async () => {
      currentKeyAttribution()!.apiKeyId = 'key-1';
      await Promise.resolve();
      return currentKeyAttribution();
    });
    expect(seen).toEqual({ apiKeyId: 'key-1', source: 'public' });
    expect(currentKeyAttribution()).toBeUndefined();
  });

  it('attributes the conversation, the latest user message and public key usage', async () => {
    await attributeConversation('conv', 'key-1');
    await attributeLatestUserMessage('conv', 'key-1');
    await recordPublicKeyUsage('key-1', 'chat:write', true);
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(mockQuery.mock.calls[0][0]).toContain('UPDATE chat_conversations SET api_key_id');
    expect(mockQuery.mock.calls[0][1]).toEqual(['conv', 'key-1']);
    expect(mockQuery.mock.calls[1][0]).toContain('UPDATE chat_messages SET api_key_id');
    expect(mockQuery.mock.calls[2][0]).toContain('INSERT INTO control_api_key_usage');
    expect(mockQuery.mock.calls[2][1]).toEqual(['key-1', 'chat:write', true]);
  });

  it('skips writes when the request used no API key (session caller)', async () => {
    await attributeConversation('conv', null);
    await attributeLatestUserMessage('conv', null);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('never throws when the attribution write fails (for example before migration 166)', async () => {
    mockQuery.mockRejectedValue(new Error('column "api_key_id" does not exist'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(attributeConversation('conv', 'key-1')).resolves.toBeUndefined();
    await expect(recordPublicKeyUsage('key-1', 'chat:write', true)).resolves.toBeUndefined();
  });
});

describe('migration 166', () => {
  const sql = fs.readFileSync(path.join(process.cwd(), 'src/database/migrations/166_v1_key_attribution.sql'), 'utf8');
  it('adds nullable api_key_id columns and usage_source, idempotently', () => {
    for (const table of ['chat_conversations', 'chat_messages', 'tokens_usage']) {
      expect(sql).toMatch(new RegExp(`ALTER TABLE ${table}\\s+ADD COLUMN IF NOT EXISTS api_key_id UUID REFERENCES control_api_keys\\(id\\) ON DELETE SET NULL`));
    }
    expect(sql).toMatch(/ALTER TABLE tokens_usage\s+ADD COLUMN IF NOT EXISTS usage_source TEXT;/);
    expect(sql).not.toMatch(/DROP|DELETE FROM|UPDATE /);
  });
});
