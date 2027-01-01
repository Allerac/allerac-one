/** @jest-environment node */
import {
  checkPiinoReadiness,
  DEFAULT_PIINO_COUNTRY_PACKS,
  DEFAULT_PIINO_TIMEOUT_MS,
  isExternalLlmProvider,
  isPiinoEnabled,
  normalizeMappingId,
  parsePiinoCountryPacks,
  parsePiinoTimeoutMs,
  PiinoUnavailableError,
  piinoRetryAfterHeader,
  pseudonymizeText,
  resolvePiinoBaseUrl,
} from '@/app/services/privacy/piino-client';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe('piino-client', () => {
  describe('isPiinoEnabled', () => {
    it('is off by default and only enabled when ALLERAC_V1_PIINO_ENABLED is exactly "true"', () => {
      expect(isPiinoEnabled({})).toBe(false);
      expect(isPiinoEnabled({ ALLERAC_V1_PIINO_ENABLED: '' })).toBe(false);
      expect(isPiinoEnabled({ ALLERAC_V1_PIINO_ENABLED: 'false' })).toBe(false);
      expect(isPiinoEnabled({ ALLERAC_V1_PIINO_ENABLED: '1' })).toBe(false);
      expect(isPiinoEnabled({ ALLERAC_V1_PIINO_ENABLED: 'TRUE' })).toBe(false);
      expect(isPiinoEnabled({ ALLERAC_V1_PIINO_ENABLED: 'true' })).toBe(true);
    });
  });

  describe('isExternalLlmProvider', () => {
    it('returns false only for local ollama (case-insensitive, trimmed)', () => {
      expect(isExternalLlmProvider('ollama')).toBe(false);
      expect(isExternalLlmProvider('OLLAMA')).toBe(false);
      expect(isExternalLlmProvider('  Ollama  ')).toBe(false);
    });

    it('returns true for external providers and fail-closed for empty or unknown values', () => {
      expect(isExternalLlmProvider('anthropic')).toBe(true);
      expect(isExternalLlmProvider('openai')).toBe(true);
      expect(isExternalLlmProvider('google')).toBe(true);
      expect(isExternalLlmProvider('gemini')).toBe(true);
      expect(isExternalLlmProvider('xai')).toBe(true);
      expect(isExternalLlmProvider('openrouter')).toBe(true);
      expect(isExternalLlmProvider('github')).toBe(true);
      expect(isExternalLlmProvider('unknown-provider')).toBe(true);
      expect(isExternalLlmProvider('')).toBe(true);
      expect(isExternalLlmProvider('   ')).toBe(true);
      expect(isExternalLlmProvider(null)).toBe(true);
      expect(isExternalLlmProvider(undefined)).toBe(true);
    });
  });

  describe('config helpers', () => {
    it('parses positive integer timeout values and falls back to default otherwise', () => {
      expect(parsePiinoTimeoutMs(undefined)).toBe(DEFAULT_PIINO_TIMEOUT_MS);
      expect(parsePiinoTimeoutMs('2500')).toBe(2500);
      expect(parsePiinoTimeoutMs(' 1200 ')).toBe(1200);
      expect(parsePiinoTimeoutMs('0')).toBe(DEFAULT_PIINO_TIMEOUT_MS);
      expect(parsePiinoTimeoutMs('-500')).toBe(DEFAULT_PIINO_TIMEOUT_MS);
      expect(parsePiinoTimeoutMs('5000ms')).toBe(DEFAULT_PIINO_TIMEOUT_MS);
      expect(parsePiinoTimeoutMs('12.5')).toBe(DEFAULT_PIINO_TIMEOUT_MS);
    });

    it('parses comma-separated country packs with BR/ES/PT default', () => {
      expect(parsePiinoCountryPacks(undefined)).toEqual([...DEFAULT_PIINO_COUNTRY_PACKS]);
      expect(parsePiinoCountryPacks('   ')).toEqual([...DEFAULT_PIINO_COUNTRY_PACKS]);
      expect(parsePiinoCountryPacks('BR, US , , PT')).toEqual(['BR', 'US', 'PT']);
    });

    it('normalizes mapping_id strictly against ^[A-Za-z0-9_.:-]{1,128}$', () => {
      expect(normalizeMappingId('conv-123_abc.4:5')).toBe('conv-123_abc.4:5');
      expect(normalizeMappingId('  550e8400-e29b-41d4-a716-446655440000  ')).toBe('550e8400-e29b-41d4-a716-446655440000');
      expect(normalizeMappingId('')).toBeUndefined();
      expect(normalizeMappingId('   ')).toBeUndefined();
      expect(normalizeMappingId('conv with spaces')).toBeUndefined();
      expect(normalizeMappingId('conv/slash')).toBeUndefined();
      expect(normalizeMappingId('a'.repeat(129))).toBeUndefined();
      expect(normalizeMappingId('a'.repeat(128))).toBe('a'.repeat(128));
      expect(normalizeMappingId(null)).toBeUndefined();
      expect(normalizeMappingId(undefined)).toBeUndefined();
    });
  });

  describe('pseudonymizeText', () => {
    const validEnv = {
      PIINO_URL: 'http://piino:8080/',
      PIINO_API_KEY: 'super-secret-piino-key-123456',
      PIINO_TIMEOUT_MS: '3000',
    };

    it('sends strict extra="forbid" payload and Bearer header and returns masked text', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        status: 200,
        ok: true,
        headers: new Headers(),
        json: async () => ({
          text: 'Hello, my name is [PERSON_1].',
          report: { entities: 1 },
        }),
      });
      global.fetch = mockFetch as unknown as typeof fetch;

      const result = await pseudonymizeText(
        {
          text: 'Hello, my name is Maria Silva.',
          mappingId: 'conv-123',
          maskOrganizations: false,
        },
        validEnv,
      );

      expect(result).toEqual({
        text: 'Hello, my name is [PERSON_1].',
        report: { entities: 1 },
      });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe('http://piino:8080/v1/pseudonymize');
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual({
        Authorization: 'Bearer super-secret-piino-key-123456',
        'Content-Type': 'application/json',
      });

      const body = JSON.parse(init.body as string);
      expect(Object.keys(body).sort()).toEqual([
        'country_packs',
        'language',
        'mapping_id',
        'mask_organizations',
        'text',
      ]);
      expect(body).toEqual({
        text: 'Hello, my name is Maria Silva.',
        language: 'auto',
        country_packs: ['BR', 'ES', 'PT'],
        mask_organizations: false,
        mapping_id: 'conv-123',
      });
    });

    it('omits mapping_id when invalid or empty', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        status: 200,
        ok: true,
        headers: new Headers(),
        json: async () => ({ text: 'masked' }),
      });
      global.fetch = mockFetch as unknown as typeof fetch;

      await pseudonymizeText({ text: 'secret text', mappingId: 'bad id / with spaces' }, validEnv);
      const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
      expect('mapping_id' in body).toBe(false);
      expect(Object.keys(body).sort()).toEqual([
        'country_packs',
        'language',
        'mask_organizations',
        'text',
      ]);
    });

    it('throws PiinoUnavailableError when PIINO_URL or PIINO_API_KEY is missing', async () => {
      await expect(
        pseudonymizeText({ text: 'My CPF is 123.456.789-00' }, { PIINO_API_KEY: 'key-1234567890123456' }),
      ).rejects.toMatchObject({ name: 'PiinoUnavailableError', code: 'unconfigured' });

      await expect(
        pseudonymizeText({ text: 'My CPF is 123.456.789-00' }, { PIINO_URL: 'http://piino:8080' }),
      ).rejects.toMatchObject({ name: 'PiinoUnavailableError', code: 'unconfigured' });
    });

    it('handles timeout via AbortController without leaking PII or API key', async () => {
      const secretPii = 'Maria Silva CPF 123.456.789-00';
      const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
      global.fetch = jest.fn().mockRejectedValue(abortErr) as unknown as typeof fetch;

      let caught: unknown;
      try {
        await pseudonymizeText({ text: secretPii, timeoutMs: 50 }, validEnv);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(PiinoUnavailableError);
      expect((caught as PiinoUnavailableError).code).toBe('timeout');
      expect((caught as Error).message).not.toContain(secretPii);
      expect((caught as Error).message).not.toContain(validEnv.PIINO_API_KEY);
    });

    it.each([
      [401, undefined],
      [400, undefined],
      [429, '3'],
      [503, undefined],
    ])('handles HTTP %s error without leaking PII or API key', async (status, retryAfter) => {
      const secretPii = 'John Doe john@example.com';
      const headers = new Headers();
      if (retryAfter) headers.set('retry-after', retryAfter);
      global.fetch = jest.fn().mockResolvedValue({
        status,
        ok: false,
        headers,
        json: async () => ({ detail: secretPii }),
      }) as unknown as typeof fetch;

      let caught: unknown;
      try {
        await pseudonymizeText({ text: secretPii }, validEnv);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(PiinoUnavailableError);
      const err = caught as PiinoUnavailableError;
      expect(err.code).toBe('http_error');
      expect(err.status).toBe(status);
      if (retryAfter) expect(err.retryAfter).toBe(retryAfter);
      expect(err.message).not.toContain(secretPii);
      expect(err.message).not.toContain(validEnv.PIINO_API_KEY);
    });

    it('throws PiinoUnavailableError on invalid JSON or non-string text field', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        status: 200,
        ok: true,
        headers: new Headers(),
        json: async () => { throw new SyntaxError('bad json'); },
      }) as unknown as typeof fetch;

      await expect(pseudonymizeText({ text: 'hello' }, validEnv)).rejects.toMatchObject({
        name: 'PiinoUnavailableError',
        code: 'invalid_response',
      });

      global.fetch = jest.fn().mockResolvedValue({
        status: 200,
        ok: true,
        headers: new Headers(),
        json: async () => ({ text: 42 }),
      }) as unknown as typeof fetch;

      await expect(pseudonymizeText({ text: 'hello' }, validEnv)).rejects.toMatchObject({
        name: 'PiinoUnavailableError',
        code: 'invalid_response',
      });
    });
  });

  describe('checkPiinoReadiness', () => {
    it('calls GET /readyz without auth and reports readiness status', async () => {
      const mockFetch = jest.fn().mockResolvedValue({ status: 200, ok: true });
      global.fetch = mockFetch as unknown as typeof fetch;

      const ready = await checkPiinoReadiness({ PIINO_URL: 'http://piino:8080/' });
      expect(ready).toEqual({ ok: true, status: 200 });
      expect(mockFetch).toHaveBeenCalledWith(
        'http://piino:8080/readyz',
        expect.objectContaining({ method: 'GET' }),
      );
      expect(mockFetch.mock.calls[0][1].headers).toBeUndefined();
    });

    it('returns ok=false with status 503 while models are loading', async () => {
      global.fetch = jest.fn().mockResolvedValue({ status: 503, ok: false }) as unknown as typeof fetch;
      await expect(checkPiinoReadiness({ PIINO_URL: 'http://piino:8080' })).resolves.toEqual({
        ok: false,
        status: 503,
      });
    });

    it('returns ok=false with status null when unconfigured or unreachable', async () => {
      await expect(checkPiinoReadiness({})).resolves.toEqual({ ok: false, status: null });

      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
      await expect(checkPiinoReadiness({ PIINO_URL: 'http://piino:8080' })).resolves.toEqual({
        ok: false,
        status: null,
      });
    });
  });

  describe('PIINO_URL scheme validation', () => {
    it('accepts http and https URLs and strips trailing slashes', () => {
      expect(resolvePiinoBaseUrl('http://piino:8080/')).toBe('http://piino:8080');
      expect(resolvePiinoBaseUrl('https://piino.internal:8443')).toBe('https://piino.internal:8443');
    });

    it('rejects invalid URLs and non-http(s) schemes fail-closed', async () => {
      expect(resolvePiinoBaseUrl(undefined)).toBeNull();
      expect(resolvePiinoBaseUrl('not a url')).toBeNull();
      expect(resolvePiinoBaseUrl('file:///etc/passwd')).toBeNull();
      expect(resolvePiinoBaseUrl('ftp://piino:8080')).toBeNull();
      expect(resolvePiinoBaseUrl('javascript:alert(1)')).toBeNull();

      const mockFetch = jest.fn();
      global.fetch = mockFetch as unknown as typeof fetch;
      await expect(pseudonymizeText(
        { text: 'hello' },
        { PIINO_URL: 'file:///tmp/piino', PIINO_API_KEY: 'test-key' },
      )).rejects.toMatchObject({ name: 'PiinoUnavailableError', code: 'unconfigured' });
      await expect(pseudonymizeText(
        { text: 'hello' },
        { PIINO_URL: 'ftp://piino:8080', PIINO_API_KEY: 'test-key' },
      )).rejects.toMatchObject({ name: 'PiinoUnavailableError', code: 'unconfigured' });
      expect(mockFetch).not.toHaveBeenCalled();

      await expect(checkPiinoReadiness({ PIINO_URL: 'file:///tmp/piino' })).resolves.toEqual({
        ok: false,
        status: null,
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('redirect handling', () => {
    it('sets redirect: error on pseudonymize and readiness requests', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        status: 200,
        ok: true,
        headers: new Headers(),
        json: async () => ({ text: 'masked' }),
      });
      global.fetch = mockFetch as unknown as typeof fetch;

      await pseudonymizeText(
        { text: 'hello' },
        { PIINO_URL: 'http://piino:8080', PIINO_API_KEY: 'test-key' },
      );
      expect(mockFetch.mock.calls[0][1]).toEqual(expect.objectContaining({ redirect: 'error' }));

      mockFetch.mockResolvedValue({ status: 200, ok: true });
      await checkPiinoReadiness({ PIINO_URL: 'http://piino:8080' });
      expect(mockFetch.mock.calls[1][1]).toEqual(expect.objectContaining({ redirect: 'error' }));
    });
  });

  describe('piinoRetryAfterHeader', () => {
    it('returns a bounded positive integer or the default of 30', () => {
      expect(piinoRetryAfterHeader(undefined)).toBe('30');
      expect(piinoRetryAfterHeader('12')).toBe('12');
      expect(piinoRetryAfterHeader(' 8 ')).toBe('8');
      expect(piinoRetryAfterHeader('0')).toBe('30');
      expect(piinoRetryAfterHeader('-3')).toBe('30');
      expect(piinoRetryAfterHeader('99999')).toBe('30');
      expect(piinoRetryAfterHeader('Wed, 21 Oct 2015 07:28:00 GMT')).toBe('30');
    });
  });
});
