/** @jest-environment node */

import {
  acquireOperationLimit,
  extractClientIp,
  getOperationLimiterSizeForTests,
  resetOperationLimitsForTests,
} from '@/app/lib/operation-limiter';

describe('operation-limiter bounds and client IP extraction', () => {
  const savedMax = process.env.RATE_LIMIT_MAX_ENTRIES;

  beforeEach(() => {
    resetOperationLimitsForTests();
  });

  afterEach(() => {
    if (savedMax === undefined) {
      delete process.env.RATE_LIMIT_MAX_ENTRIES;
    } else {
      process.env.RATE_LIMIT_MAX_ENTRIES = savedMax;
    }
    resetOperationLimitsForTests();
  });

  it('extracts client IP from cf-connecting-ip, x-forwarded-for, and x-real-ip', () => {
    expect(extractClientIp(new Headers({ 'cf-connecting-ip': '203.0.113.10', 'x-forwarded-for': '198.51.100.1' }))).toBe('203.0.113.10');
    expect(extractClientIp(new Headers({ 'x-forwarded-for': ' 198.51.100.2 , 10.0.0.1' }))).toBe('198.51.100.2');
    expect(extractClientIp(new Headers({ 'x-real-ip': '192.0.2.5' }))).toBe('192.0.2.5');
    expect(extractClientIp(new Headers())).toBeNull();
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
