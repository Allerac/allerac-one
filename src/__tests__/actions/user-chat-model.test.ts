/** @jest-environment node */

import '../__mocks__/db';
import { requireCurrentUser } from '@/app/lib/auth-session';
import { clearDomainModel, getChatModelOverview, saveSelectedModel } from '@/app/actions/user';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import { SystemSettingsService } from '@/app/services/system/system-settings.service';
import { domainModelSettingsService } from '@/app/services/domains/domain-model-settings.service';

jest.mock('next/headers', () => ({ cookies: jest.fn() }));
jest.mock('@/app/lib/auth-session', () => ({
  requireCurrentUser: jest.fn(),
  assertDomainAccess: jest.fn(),
}));

const NO_MODEL_DOMAIN = {
  domainSlug: 'chat', inheritGlobal: false, modelId: 'gpt-5.6-luna', fallbackModelId: null,
  temperature: null, maxTokens: null, localOnly: false,
};

let saveModel: jest.SpyInstance;

beforeEach(() => {
  jest.mocked(requireCurrentUser).mockResolvedValue({ id: 'user-1', is_admin: false } as never);
  saveModel = jest.spyOn(UserSettingsService.prototype, 'saveSelectedModel').mockResolvedValue({ success: true });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('saveSelectedModel', () => {
  it('saves a catalog model as the main model', async () => {
    await saveSelectedModel(' claude-sonnet-4-6 ');
    expect(saveModel).toHaveBeenCalledWith('user-1', 'claude-sonnet-4-6');
  });

  it('refuses a model the catalog does not know', async () => {
    expect(await saveSelectedModel('made-up-model')).toEqual({ success: false, error: 'Unknown model' });
    expect(saveModel).not.toHaveBeenCalled();
  });

  it('clears the main model with an empty value', async () => {
    await saveSelectedModel('');
    await saveSelectedModel(null);
    expect(saveModel.mock.calls).toEqual([['user-1', null], ['user-1', null]]);
  });
});

describe('getChatModelOverview', () => {
  it('returns the main model, the Unit default and the domains with a model of their own', async () => {
    jest.spyOn(UserSettingsService.prototype, 'loadUserSettings').mockResolvedValue({ selected_model: 'gpt-4o' } as never);
    jest.spyOn(SystemSettingsService.prototype, 'loadAll').mockResolvedValue({ default_chat_model: 'qwen2.5:3b' } as never);
    jest.spyOn(domainModelSettingsService, 'listForUser').mockResolvedValue([
      { domainSlug: 'chat', modelId: 'gpt-5.6-luna', localOnly: false },
      { domainSlug: 'health', modelId: null, localOnly: true },
    ]);

    expect(await getChatModelOverview()).toEqual({
      mainModelId: 'gpt-4o',
      unitModelId: 'qwen2.5:3b',
      domainModels: [{ domainSlug: 'chat', modelId: 'gpt-5.6-luna', localOnly: false }],
    });
  });
});

describe('clearDomainModel', () => {
  it("drops the user's own model for a domain", async () => {
    jest.spyOn(domainModelSettingsService, 'get').mockResolvedValue(NO_MODEL_DOMAIN);
    const set = jest.spyOn(domainModelSettingsService, 'set').mockResolvedValue();

    expect(await clearDomainModel('chat')).toEqual({ success: true });
    expect(set).toHaveBeenCalledWith('user-1', expect.objectContaining({ domainSlug: 'chat', inheritGlobal: true }));
  });

  it('keeps a local-only domain (that rule lives in its row)', async () => {
    jest.spyOn(domainModelSettingsService, 'get').mockResolvedValue({ ...NO_MODEL_DOMAIN, localOnly: true, modelId: 'qwen2.5:3b' });
    const set = jest.spyOn(domainModelSettingsService, 'set').mockResolvedValue();

    expect((await clearDomainModel('chat')).success).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it('refuses an invalid domain', async () => {
    expect((await clearDomainModel('../admin')).success).toBe(false);
  });
});
