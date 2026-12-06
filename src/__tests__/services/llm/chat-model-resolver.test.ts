/** @jest-environment node */

import {
  chooseChatModel,
  NoChatModelError,
  resolveChatModelWithCredentials,
  type ChatModelInputs,
} from '@/app/services/llm/chat-model-resolver';
import { domainModelSettingsService } from '@/app/services/domains/domain-model-settings.service';
import { installedOllamaModels } from '@/app/services/llm/ollama-installed';

const mockLoadUserSettings = jest.fn();
const mockLoadSystemSettings = jest.fn();

jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: jest.fn() } }));
jest.mock('@/app/services/domains/domain-model-settings.service', () => ({
  domainModelSettingsService: { get: jest.fn() },
}));
jest.mock('@/app/services/user/user-settings.service', () => ({
  UserSettingsService: jest.fn().mockImplementation(() => ({
    loadUserSettings: (...args: unknown[]) => mockLoadUserSettings(...args),
  })),
}));
jest.mock('@/app/services/system/system-settings.service', () => ({
  SystemSettingsService: jest.fn().mockImplementation(() => ({
    loadAll: (...args: unknown[]) => mockLoadSystemSettings(...args),
  })),
}));
jest.mock('@/app/services/llm/ollama-installed', () => ({
  ...jest.requireActual('@/app/services/llm/ollama-installed'),
  installedOllamaModels: jest.fn(),
}));

const mockDomainGet = jest.mocked(domainModelSettingsService.get);
const mockInstalled = jest.mocked(installedOllamaModels);

const NO_KEYS = { githubToken: '', tavilyApiKey: undefined, googleApiKey: '', anthropicApiKey: '', openaiApiKey: '' };
const ALL_KEYS = { githubToken: 'gh', tavilyApiKey: undefined, googleApiKey: 'g', anthropicApiKey: 'a', openaiApiKey: 'o' };
const NO_DOMAIN = { modelId: null, fallbackModelId: null, temperature: null, maxTokens: null, localOnly: false };

const inputs = (overrides: Partial<ChatModelInputs> = {}): ChatModelInputs => ({
  domain: NO_DOMAIN,
  userModelId: null,
  unitModelId: null,
  credentials: ALL_KEYS,
  installedOllama: new Set(['qwen2.5:3b', 'gemma4:latest']),
  ...overrides,
});

describe('chooseChatModel', () => {
  it('uses the domain model first, then the main model, then the Unit default', () => {
    expect(chooseChatModel(inputs({
      domain: { ...NO_DOMAIN, modelId: 'claude-sonnet-4-6' },
      userModelId: 'gpt-5.6-luna',
      unitModelId: 'qwen2.5:3b',
    }))).toMatchObject({ modelId: 'claude-sonnet-4-6', provider: 'anthropic', source: 'domain' });

    expect(chooseChatModel(inputs({ userModelId: 'gpt-5.6-luna', unitModelId: 'qwen2.5:3b' })))
      .toMatchObject({ modelId: 'gpt-5.6-luna', provider: 'openai', source: 'user' });

    expect(chooseChatModel(inputs({ unitModelId: 'qwen2.5:3b' })))
      .toMatchObject({ modelId: 'qwen2.5:3b', provider: 'ollama', source: 'unit' });
  });

  it('skips a model it cannot run and says why', () => {
    const chosen = chooseChatModel(inputs({
      domain: { ...NO_DOMAIN, modelId: 'retired-model' },
      userModelId: 'gpt-5.6-luna',
      unitModelId: 'qwen2.5:3b',
      credentials: NO_KEYS,
    }));

    expect(chosen).toMatchObject({ modelId: 'qwen2.5:3b', source: 'unit' });
    expect(chosen.skipped).toEqual([
      { modelId: 'retired-model', source: 'domain', reason: 'unknown_model' },
      { modelId: 'gpt-5.6-luna', source: 'user', reason: 'missing_key' },
    ]);
  });

  it('skips a local model Ollama has not pulled, and tries it when Ollama did not answer', () => {
    const pulled = chooseChatModel(inputs({ userModelId: 'deepseek-r1:7b', unitModelId: 'gemma4' }));
    expect(pulled).toMatchObject({ modelId: 'gemma4', source: 'unit' });
    expect(pulled.skipped).toEqual([{ modelId: 'deepseek-r1:7b', source: 'user', reason: 'not_installed' }]);

    expect(chooseChatModel(inputs({ userModelId: 'deepseek-r1:7b', installedOllama: null })))
      .toMatchObject({ modelId: 'deepseek-r1:7b', skipped: [] });
  });

  it('keeps a local-only domain on local models, including the fallback', () => {
    const chosen = chooseChatModel(inputs({
      domain: { ...NO_DOMAIN, localOnly: true, fallbackModelId: 'claude-haiku-4-5-20251001' },
      userModelId: 'gpt-5.6-luna',
      unitModelId: 'qwen2.5:3b',
    }));
    expect(chosen).toMatchObject({ modelId: 'qwen2.5:3b', localOnly: true, fallbackModelId: null });
    expect(chosen.skipped).toEqual([{ modelId: 'gpt-5.6-luna', source: 'user', reason: 'local_only' }]);
  });

  it('may fall back from a local model to a cloud one outside local-only domains', () => {
    expect(chooseChatModel(inputs({ userModelId: 'qwen2.5:3b', unitModelId: 'claude-haiku-4-5-20251001' })))
      .toMatchObject({ modelId: 'qwen2.5:3b', fallbackModelId: 'claude-haiku-4-5-20251001' });
  });

  it('prefers the domain fallback, never falls back to the same model, and skips one that cannot run', () => {
    expect(chooseChatModel(inputs({
      domain: { ...NO_DOMAIN, fallbackModelId: 'gemini-2.5-flash' },
      userModelId: 'gpt-4o',
      unitModelId: 'qwen2.5:3b',
    })).fallbackModelId).toBe('gemini-2.5-flash');

    expect(chooseChatModel(inputs({ userModelId: 'qwen2.5:3b', unitModelId: 'qwen2.5:3b' })).fallbackModelId).toBeNull();

    expect(chooseChatModel(inputs({
      domain: { ...NO_DOMAIN, fallbackModelId: 'gpt-5.6-luna' },
      userModelId: 'qwen2.5:3b',
      unitModelId: 'gemma4',
      credentials: NO_KEYS,
    })).fallbackModelId).toBe('gemma4');
  });

  it('reports a model set in two places once', () => {
    const chosen = chooseChatModel(inputs({
      domain: { ...NO_DOMAIN, modelId: 'gpt-5.6-luna' },
      userModelId: 'gpt-5.6-luna',
      unitModelId: 'qwen2.5:3b',
      credentials: NO_KEYS,
    }));
    expect(chosen.skipped).toEqual([{ modelId: 'gpt-5.6-luna', source: 'domain', reason: 'missing_key' }]);
  });

  it('uses the domain temperature and token limit, with defaults', () => {
    expect(chooseChatModel(inputs({ userModelId: 'gpt-4o' }))).toMatchObject({ temperature: 0.7, maxTokens: 2000 });
    expect(chooseChatModel(inputs({ domain: { ...NO_DOMAIN, temperature: 0.2, maxTokens: 500 }, userModelId: 'gpt-4o' })))
      .toMatchObject({ temperature: 0.2, maxTokens: 500 });
  });

  it('throws NoChatModelError, saying what was skipped and where to fix it', () => {
    expect(() => chooseChatModel(inputs())).toThrow('No model is set for this chat.');

    let error: unknown;
    try {
      chooseChatModel(inputs({ userModelId: 'gpt-5.6-luna', credentials: NO_KEYS }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(NoChatModelError);
    expect((error as NoChatModelError).skipped).toEqual([{ modelId: 'gpt-5.6-luna', source: 'user', reason: 'missing_key' }]);
    expect((error as Error).message).toContain('gpt-5.6-luna');
    expect((error as Error).message).toContain('Settings → Preferences');

    expect(() => chooseChatModel(inputs({ domain: { ...NO_DOMAIN, localOnly: true }, userModelId: 'gpt-4o' })))
      .toThrow('Domains page');
  });
});

describe('resolveChatModelWithCredentials', () => {
  beforeEach(() => {
    mockDomainGet.mockReset();
    mockLoadUserSettings.mockReset();
    mockLoadSystemSettings.mockReset().mockResolvedValue({ default_chat_model: 'qwen2.5:3b', anthropic_api_key: 'sys-a' });
    mockInstalled.mockReset().mockResolvedValue(new Set(['qwen2.5:3b']));
  });

  it('reads the domain, user and Unit settings and returns the keys it checked', async () => {
    mockDomainGet.mockResolvedValue({ ...NO_DOMAIN, domainSlug: 'chat', inheritGlobal: true });
    mockLoadUserSettings.mockResolvedValue({ selected_model: 'claude-sonnet-4-6' });

    const { model, credentials } = await resolveChatModelWithCredentials({ userId: 'u1', domainSlug: 'chat' });

    expect(mockDomainGet).toHaveBeenCalledWith('u1', 'chat');
    expect(model).toMatchObject({ modelId: 'claude-sonnet-4-6', source: 'user', fallbackModelId: 'qwen2.5:3b' });
    expect(credentials.anthropicApiKey).toBe('sys-a');
  });

  it('skips the domain step outside a domain and uses settings the caller loaded', async () => {
    const { model } = await resolveChatModelWithCredentials({
      userId: 'u1',
      domainSlug: null,
      userSettings: { selected_model: 'qwen2.5:3b' } as never,
    });

    expect(mockDomainGet).not.toHaveBeenCalled();
    expect(mockLoadUserSettings).not.toHaveBeenCalled();
    expect(model).toMatchObject({ modelId: 'qwen2.5:3b', source: 'user' });
  });

  it('asks Ollama only when a candidate is a local model', async () => {
    mockLoadSystemSettings.mockResolvedValue({ default_chat_model: null, anthropic_api_key: 'sys-a' });
    await resolveChatModelWithCredentials({
      userId: 'u1',
      domainSlug: null,
      userSettings: { selected_model: 'claude-sonnet-4-6' } as never,
    });
    expect(mockInstalled).not.toHaveBeenCalled();
  });
});
