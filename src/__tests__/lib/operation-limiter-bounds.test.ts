/** @jest-environment node */

import {
  acquireOperationLimit,
  extractClientIp,
  getOperationLimiterCategorySizeForTests,
  getOperationLimiterSizeForTests,
  resetOperationLimitsForTests,
} from '@/app/lib/operation-limiter';

describe('operation-limiter bounds and client IP extraction', () => {
  const savedMax = process.env.RATE_LIMIT_MAX_ENTRIES;
  const savedProxy = process.env.ALLERAC_TRUSTED_PROXY;
  const savedAuthLogin = process.env.RATE_LIMIT_AUTH_LOGIN_REQUESTS;
  const savedConversationCreate = process.env.RATE_LIMIT_CONVERSATION_CREATE_REQUESTS;

  function restore(name: string, value: string | undefined): void {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  beforeEach(() => {
    resetOperationLimitsForTests();
    delete process.env.ALLERAC_TRUSTED_PROXY;
  });

  afterEach(() => {
    restore('RATE_LIMIT_MAX_ENTRIES', savedMax);
    restore('ALLERAC_TRUSTED_PROXY', savedProxy);
    restore('RATE_LIMIT_AUTH_LOGIN_REQUESTS', savedAuthLogin);
    restore('RATE_LIMIT_CONVERSATION_CREATE_REQUESTS', savedConversationCreate);
    resetOperationLimitsForTests();
  });

  const allProxyHeaders = {
    'cf-connecting-ip': '203.0.113.10',
    'x-forwarded-for': '198.51.100.1, 10.0.0.1',
    'x-real-ip': '192.0.2.5',
  };

  it('ignores client-supplied proxy headers when ALLERAC_TRUSTED_PROXY is unset, none, or unknown', () => {
    expect(extractClientIp(new Headers(allProxyHeaders))).toBeNull();
    process.env.ALLERAC_TRUSTED_PROXY = 'none';
    expect(extractClientIp(new Headers(allProxyHeaders))).toBeNull();
    process.env.ALLERAC_TRUSTED_PROXY = 'something-else';
    expect(extractClientIp(new Headers(allProxyHeaders))).toBeNull();
    expect(extractClientIp(null)).toBeNull();
  });

  it('reads only cf-connecting-ip when ALLERAC_TRUSTED_PROXY=cloudflare', () => {
    process.env.ALLERAC_TRUSTED_PROXY = 'cloudflare';
    expect(extractClientIp(new Headers(allProxyHeaders))).toBe('203.0.113.10');
    expect(extractClientIp(new Headers({ 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '192.0.2.5' }))).toBeNull();
    expect(extractClientIp(new Headers({ 'cf-connecting-ip': '  203.0.113.11 ' }))).toBe('203.0.113.11');
    expect(extractClientIp(new Headers())).toBeNull();
  });

  it('reads x-real-ip or the rightmost x-forwarded-for entry when ALLERAC_TRUSTED_PROXY=reverse-proxy', () => {
    for (const mode of ['reverse-proxy', 'proxy']) {
      process.env.ALLERAC_TRUSTED_PROXY = mode;
      expect(extractClientIp(new Headers({ 'x-real-ip': '192.0.2.5', 'x-forwarded-for': '198.51.100.1, 10.0.0.1' }))).toBe('192.0.2.5');
      expect(extractClientIp(new Headers({ 'x-forwarded-for': ' 198.51.100.2 , 10.0.0.7 , ' }))).toBe('10.0.0.7');
      expect(extractClientIp(new Headers({ 'cf-connecting-ip': '203.0.113.10' }))).toBeNull();
      expect(extractClientIp(new Headers())).toBeNull();
    }
  });

  function exhaust(operation: 'auth-login' | 'conversation-create', subject: string, now: number): void {
    for (let i = 0; i < 2; i += 1) {
      const res = acquireOperationLimit(operation, subject, now);
      expect(res.allowed).toBe(true);
      if (res.allowed) res.lease.release();
    }
  }

  it('does not evict active auth-login or per-key conversation-create buckets when IP buckets exceed the bound', () => {
    process.env.RATE_LIMIT_MAX_ENTRIES = '10';
    process.env.RATE_LIMIT_AUTH_LOGIN_REQUESTS = '2';
    process.env.RATE_LIMIT_CONVERSATION_CREATE_REQUESTS = '2';
    const t0 = 2_000_000;

    exhaust('auth-login', 'email:admin@example.com', t0);
    exhaust('conversation-create', 'key:key-A', t0);
    expect(acquireOperationLimit('auth-login', 'email:admin@example.com', t0).allowed).toBe(false);
    expect(acquireOperationLimit('conversation-create', 'key:key-A', t0).allowed).toBe(false);

    for (let i = 0; i < 200; i += 1) {
      const res = acquireOperationLimit('conversation-create-ip', `ip:alleracweb:10.1.${Math.floor(i / 250)}.${i % 250}`, t0 + 1);
      if (res.allowed) res.lease.release();
      const res2 = acquireOperationLimit('public-chat-ip', `ip:alleracweb:10.2.${Math.floor(i / 250)}.${i % 250}`, t0 + 1);
      if (res2.allowed) res2.lease.release();
    }

    expect(getOperationLimiterCategorySizeForTests('ip')).toBeLessThanOrEqual(10);
    expect(getOperationLimiterCategorySizeForTests('auth')).toBe(1);
    expect(getOperationLimiterCategorySizeForTests('general')).toBe(1);

    const authAgain = acquireOperationLimit('auth-login', 'email:admin@example.com', t0 + 2);
    expect(authAgain.allowed).toBe(false);
    const keyAgain = acquireOperationLimit('conversation-create', 'key:key-A', t0 + 2);
    expect(keyAgain.allowed).toBe(false);
  });

  it('bounds in-memory limiter entries and sweeps expired entries', () => {
    process.env.RATE_LIMIT_MAX_ENTRIES = '20';
    const t0 = 1_000_000;
    for (let i = 0; i < 50; i += 1) {
      const res = acquireOperationLimit('conversation-create-ip', `ip:alleracweb:198.51.100.${i}`, t0);
      if (res.allowed) res.lease.release();
    }
    expect(getOperationLimiterSizeForTests()).toBeLessThanOrEqual(20);

    // Advance past the 60s window and trigger sweep.
    const t1 = t0 + 120_000;
    const later = acquireOperationLimit('conversation-create-ip', 'ip:alleracweb:203.0.113.99', t1);
    if (later.allowed) later.lease.release();
    expect(getOperationLimiterSizeForTests()).toBeLessThanOrEqual(20);
  });
});
