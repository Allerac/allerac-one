/** @jest-environment node */
import {
  assertNotPrivateUnit,
  assertPrivateUnitAllowsApiKeys,
  assertPrivateUnitConfig,
  isPrivateOrMisconfigured,
  isPrivateUnit,
  isPrivateUnitsEnabled,
  isSameOriginRequest,
  parseUnitMode,
  privateUnitBlockedResponse,
  rejectCrossOriginRequest,
} from '@/app/lib/v2-private-units';
import { ForbiddenError, UnauthorizedError } from '@/app/lib/auth-errors';
import { validateRuntimeConfig } from '@/lib/runtime-config';

const VALID_SECRETS = {
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
  TELEGRAM_TOKEN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
  EXECUTOR_SECRET: '0123456789abcdef0123456789abcdef',
  DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/allerac',
  EXECUTOR_ENABLED: 'false',
};

describe('V2 Private Units — mode parsing and fail-closed config', () => {
  it('treats unset, empty, and exact "public" as public', () => {
    expect(parseUnitMode({})).toBe('public');
    expect(parseUnitMode({ ALLERAC_UNIT_MODE: '' })).toBe('public');
    expect(parseUnitMode({ ALLERAC_UNIT_MODE: '   ' })).toBe('public');
    expect(parseUnitMode({ ALLERAC_UNIT_MODE: 'public' })).toBe('public');
    expect(isPrivateUnit({})).toBe(false);
    expect(isPrivateOrMisconfigured({})).toBe(false);
    expect(isPrivateOrMisconfigured({ ALLERAC_UNIT_MODE: 'public' })).toBe(false);
    expect(() => validateRuntimeConfig({ ...VALID_SECRETS })).not.toThrow();
    expect(() => validateRuntimeConfig({ ...VALID_SECRETS, ALLERAC_UNIT_MODE: 'public' })).not.toThrow();
  });

  it('activates private mode only when mode is "private" and V2 flag is exact "true"', () => {
    const env = { ALLERAC_UNIT_MODE: 'private', ALLERAC_V2_PRIVATE_UNITS_ENABLED: 'true' };
    expect(parseUnitMode(env)).toBe('private');
    expect(isPrivateUnitsEnabled(env)).toBe(true);
    expect(isPrivateUnit(env)).toBe(true);
    expect(isPrivateOrMisconfigured(env)).toBe(true);
    expect(() => assertPrivateUnitConfig(env)).not.toThrow();
    expect(() => validateRuntimeConfig({ ...VALID_SECRETS, ...env })).not.toThrow();
  });

  it('refuses startup when mode is "private" and V2 flag is off or non-exact, and fails closed at runtime', () => {
    for (const flag of [undefined, '', 'false', 'TRUE', '1', 'yes']) {
      const env = { ALLERAC_UNIT_MODE: 'private', ALLERAC_V2_PRIVATE_UNITS_ENABLED: flag };
      expect(isPrivateUnit(env)).toBe(false);
      expect(isPrivateOrMisconfigured(env)).toBe(true);
      expect(() => assertPrivateUnitConfig(env)).toThrow(/ALLERAC_V2_PRIVATE_UNITS_ENABLED=true/);
      expect(() => validateRuntimeConfig({ ...VALID_SECRETS, ...env })).toThrow(
        /ALLERAC_V2_PRIVATE_UNITS_ENABLED=true/,
      );
      expect(() => assertPrivateUnitAllowsApiKeys(env)).toThrow(UnauthorizedError);
      expect(() => assertNotPrivateUnit('blocked', env)).toThrow(ForbiddenError);
      expect(privateUnitBlockedResponse(403, undefined, env)?.status).toBe(403);
    }
  });

  it('refuses startup on unknown ALLERAC_UNIT_MODE values (including case variants and typos) and fails closed', () => {
    for (const bad of ['Private', 'PRIVATE', 'privte', 'Public', 'team', '1']) {
      const env = { ALLERAC_UNIT_MODE: bad, ALLERAC_V2_PRIVATE_UNITS_ENABLED: 'true' };
      expect(() => parseUnitMode(env)).toThrow(/Invalid ALLERAC_UNIT_MODE/);
      expect(() => assertPrivateUnitConfig(env)).toThrow(/Invalid ALLERAC_UNIT_MODE/);
      expect(() => validateRuntimeConfig({ ...VALID_SECRETS, ...env })).toThrow(
        /Invalid ALLERAC_UNIT_MODE/,
      );
      expect(isPrivateOrMisconfigured(env)).toBe(true);
      expect(() => assertPrivateUnitAllowsApiKeys(env)).toThrow(UnauthorizedError);
    }
  });

  it('validates Origin and Sec-Fetch-Site for mutating private endpoints', () => {
    const sameOriginReq = new Request('https://team.allerac.ai/api/v1/private/invites/accept', {
      method: 'POST',
      headers: {
        origin: 'https://team.allerac.ai',
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(isSameOriginRequest(sameOriginReq)).toBe(true);
    expect(rejectCrossOriginRequest(sameOriginReq)).toBeNull();

    const foreignOriginReq = new Request('https://team.allerac.ai/api/v1/private/invites/accept', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
      },
    });
    expect(isSameOriginRequest(foreignOriginReq)).toBe(false);
    expect(rejectCrossOriginRequest(foreignOriginReq)?.status).toBe(403);

    const crossSiteReq = new Request('https://team.allerac.ai/api/v1/private/invites/accept', {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(isSameOriginRequest(crossSiteReq)).toBe(false);
    expect(rejectCrossOriginRequest(crossSiteReq)?.status).toBe(403);
  });

  describe('isSameOriginRequest hardening', () => {
    const url = 'https://team.allerac.ai/api/v1/private/invites/accept';
    const noProxy = {};

    it('rejects requests that carry neither Origin nor Sec-Fetch-Site', () => {
      const req = new Request(url, { method: 'POST' });
      expect(isSameOriginRequest(req, noProxy)).toBe(false);
      expect(rejectCrossOriginRequest(req, noProxy)?.status).toBe(403);
    });

    it('accepts Sec-Fetch-Site: same-origin without Origin, but not Sec-Fetch-Site: none alone', () => {
      expect(isSameOriginRequest(new Request(url, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } }), noProxy)).toBe(true);
      expect(isSameOriginRequest(new Request(url, { method: 'POST', headers: { 'sec-fetch-site': 'none' } }), noProxy)).toBe(false);
    });

    it('rejects Origin: null', () => {
      expect(isSameOriginRequest(new Request(url, { method: 'POST', headers: { origin: 'null' } }), noProxy)).toBe(false);
    });

    it('rejects a cross-site Sec-Fetch-Site even when Origin matches', () => {
      const req = new Request(url, {
        method: 'POST',
        headers: { origin: 'https://team.allerac.ai', 'sec-fetch-site': 'cross-site' },
      });
      expect(isSameOriginRequest(req, noProxy)).toBe(false);
    });

    it('matches Origin against the Host header when request.url is internal', () => {
      const req = new Request('http://127.0.0.1:3000/api/v1/private/invites/accept', {
        method: 'POST',
        headers: { origin: 'https://team.allerac.ai', host: 'team.allerac.ai' },
      });
      expect(isSameOriginRequest(req, noProxy)).toBe(true);
    });

    it('ignores x-forwarded-host / x-forwarded-proto when no trusted proxy is configured', () => {
      const headers = {
        origin: 'https://evil.example',
        host: 'team.allerac.ai',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
      };
      expect(isSameOriginRequest(new Request(url, { method: 'POST', headers }), noProxy)).toBe(false);
      expect(isSameOriginRequest(new Request(url, { method: 'POST', headers }), { ALLERAC_TRUSTED_PROXY: 'none' })).toBe(false);
      expect(isSameOriginRequest(new Request(url, { method: 'POST', headers }), { ALLERAC_TRUSTED_PROXY: 'true' })).toBe(false);
    });

    it('trusts x-forwarded-host / x-forwarded-proto behind a configured trusted proxy', () => {
      const req = new Request('http://127.0.0.1:3000/api/v1/private/invites/accept', {
        method: 'POST',
        headers: {
          origin: 'https://team.allerac.ai',
          host: '127.0.0.1:3000',
          'x-forwarded-host': 'team.allerac.ai',
          'x-forwarded-proto': 'https',
        },
      });
      expect(isSameOriginRequest(req, { ALLERAC_TRUSTED_PROXY: 'reverse-proxy' })).toBe(true);
      expect(isSameOriginRequest(req, { ALLERAC_TRUSTED_PROXY: 'cloudflare' })).toBe(true);
      // Direct host: the forwarded host is ignored, so the public Origin does not match 127.0.0.1.
      expect(isSameOriginRequest(req, noProxy)).toBe(false);
    });
  });
});
