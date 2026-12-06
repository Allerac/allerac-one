/** @jest-environment node */

import { credentialsFrom, hasProviderCredentials, providerBaseUrl } from '@/app/services/llm/provider-credentials';
import {
  installedOllamaModels,
  isOllamaModelInstalled,
  resetInstalledOllamaModelsCache,
} from '@/app/services/llm/ollama-installed';

describe('credentialsFrom', () => {
  it('takes the user key, else the Unit key, else the environment', () => {
    const credentials = credentialsFrom(
      { anthropic_api_key: 'user-a', openai_api_key: '' },
      { anthropic_api_key: 'unit-a', openai_api_key: 'unit-o', github_token: null },
      { GITHUB_TOKEN: 'env-gh', OPENAI_API_KEY: 'env-o', GOOGLE_API_KEY: 'env-g' } as unknown as NodeJS.ProcessEnv,
    );
    expect(credentials).toMatchObject({
      anthropicApiKey: 'user-a',
      openaiApiKey: 'unit-o',
      githubToken: 'env-gh',
      // Google has no environment fallback (as before).
      googleApiKey: '',
    });
  });

  it('works without user settings', () => {
    expect(credentialsFrom(null, { google_api_key: 'g' }, {} as NodeJS.ProcessEnv).googleApiKey).toBe('g');
  });
});

describe('hasProviderCredentials', () => {
  const none = credentialsFrom(null, {}, {} as NodeJS.ProcessEnv);

  it('needs no key for Ollama and a key for each cloud provider', () => {
    expect(hasProviderCredentials('ollama', none)).toBe(true);
    for (const provider of ['github', 'gemini', 'anthropic', 'openai'] as const) {
      expect(hasProviderCredentials(provider, none)).toBe(false);
    }
    expect(hasProviderCredentials('anthropic', { ...none, anthropicApiKey: 'a' })).toBe(true);
  });
});

describe('providerBaseUrl', () => {
  it('reaches Ollama directly, never through the browser proxy', () => {
    expect(providerBaseUrl('ollama').startsWith('http')).toBe(true);
    expect(providerBaseUrl('ollama')).not.toContain('/api/ollama');
    expect(providerBaseUrl('anthropic')).toBe('https://api.anthropic.com');
  });
});

describe('Ollama pulled models', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    resetInstalledOllamaModelsCache();
  });

  it('matches a model with or without the :latest tag', () => {
    const pulled = new Set(['gemma4:latest', 'qwen2.5:3b']);
    expect(isOllamaModelInstalled('gemma4', pulled)).toBe(true);
    expect(isOllamaModelInstalled('qwen2.5:3b', pulled)).toBe(true);
    expect(isOllamaModelInstalled('qwen2.5:3b:latest', pulled)).toBe(true);
    expect(isOllamaModelInstalled('deepseek-r1:7b', pulled)).toBe(false);
  });

  it('lists the pulled models and caches them for 30 seconds', async () => {
    const fetchMock = jest.fn(async () => new Response(JSON.stringify({ models: [{ name: 'qwen2.5:3b' }] })));
    global.fetch = fetchMock as unknown as typeof fetch;

    expect(await installedOllamaModels(1_000)).toEqual(new Set(['qwen2.5:3b']));
    await installedOllamaModels(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await installedOllamaModels(40_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns null (unknown) when Ollama does not answer', async () => {
    global.fetch = jest.fn(async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    expect(await installedOllamaModels(1_000)).toBeNull();
  });
});
