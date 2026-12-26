/** @jest-environment node */

import { createHash } from 'crypto';

const mockLogin = jest.fn();
const mockMigrate = jest.fn();
const mockCookieSet = jest.fn();
const mockHeaders = jest.fn();

jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: mockCookieSet, delete: jest.fn() }),
  headers: () => mockHeaders(),
}));
jest.mock('@/app/services/auth/auth.service', () => ({
  AuthService: jest.fn().mockImplementation(() => ({
    login: (...a: unknown[]) => mockLogin(...a),
    migratePassword: (...a: unknown[]) => mockMigrate(...a),
  })),
}));
jest.mock('@/app/services/system/system-settings.service', () => ({
  SystemSettingsService: jest.fn().mockImplementation(() => ({ loadAll: jest.fn() })),
}));
jest.mock('@/app/actions/invites', () => ({ validateInviteToken: jest.fn() }));
jest.mock('@/app/lib/auth-session', () => ({ requireCurrentUser: jest.fn() }));
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: jest.fn() } }));

import { login, migratePassword } from '@/app/actions/auth';
import { resetOperationLimitsForTests } from '@/app/lib/operation-limiter';

const prehash = createHash('sha256').update('password123').digest('hex');

describe('auth action rate limiting', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    resetOperationLimitsForTests();
    process.env.RATE_LIMIT_AUTH_LOGIN_REQUESTS = '2';
    process.env.RATE_LIMIT_AUTH_MIGRATE_REQUESTS = '2';
    // Per-IP limits only read proxy headers when a trusted proxy is configured.
    process.env.ALLERAC_TRUSTED_PROXY = 'reverse-proxy';
    mockHeaders.mockResolvedValue(new Headers({ 'x-forwarded-for': '203.0.113.50' }));
    mockLogin.mockResolvedValue({ success: false, error: 'Invalid email or password' });
    mockMigrate.mockResolvedValue({ success: false, error: 'Invalid email or password' });
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    resetOperationLimitsForTests();
  });

  it('throttles repeated login attempts by normalized email without leaking account state', async () => {
    // Different IPs, same email with different casing.
    mockHeaders.mockResolvedValueOnce(new Headers({ 'x-forwarded-for': '203.0.113.1' }));
    const r1 = await login('User@Example.com', prehash);
    mockHeaders.mockResolvedValueOnce(new Headers({ 'x-forwarded-for': '203.0.113.2' }));
    const r2 = await login('user@example.com', prehash);
    mockHeaders.mockResolvedValueOnce(new Headers({ 'x-forwarded-for': '203.0.113.3' }));
    const r3 = await login('USER@EXAMPLE.COM', prehash);

    expect(r1.success).toBe(false);
    expect(r2.success).toBe(false);
    expect(r3).toEqual({ success: false, error: 'Too many login attempts. Please try again later.' });
    expect(mockLogin).toHaveBeenCalledTimes(2);
  });

  it('throttles repeated login attempts by client IP across different emails', async () => {
    const r1 = await login('a@example.com', prehash);
    const r2 = await login('b@example.com', prehash);
    const r3 = await login('c@example.com', prehash);

    expect(r1.success).toBe(false);
    expect(r2.success).toBe(false);
    expect(r3).toEqual({ success: false, error: 'Too many login attempts. Please try again later.' });
    expect(mockLogin).toHaveBeenCalledTimes(2);
  });

  it('throttles repeated migratePassword attempts by email and IP', async () => {
    const r1 = await migratePassword('legacy@example.com', 'wrong1', prehash);
    const r2 = await migratePassword('LEGACY@example.com', 'wrong2', prehash);
    const r3 = await migratePassword('legacy@example.com', 'wrong3', prehash);

    expect(r1.success).toBe(false);
    expect(r2.success).toBe(false);
    expect(r3).toEqual({ success: false, error: 'Too many password migration attempts. Please try again later.' });
    expect(mockMigrate).toHaveBeenCalledTimes(2);
  });

  it('ignores client-supplied proxy IP headers by default while keeping the per-email limit', async () => {
    delete process.env.ALLERAC_TRUSTED_PROXY;

    // Same x-forwarded-for across different emails: no per-IP bucket is derived from it.
    const r1 = await login('a@example.com', prehash);
    const r2 = await login('b@example.com', prehash);
    const r3 = await login('c@example.com', prehash);
    expect([r1.success, r2.success, r3.success]).toEqual([false, false, false]);
    expect(r3).toEqual({ success: false, error: 'Invalid email or password' });
    expect(mockLogin).toHaveBeenCalledTimes(3);

    // The per-email limit still applies.
    mockHeaders.mockResolvedValueOnce(new Headers({ 'x-forwarded-for': '203.0.113.77' }));
    await login('a@example.com', prehash);
    mockHeaders.mockResolvedValueOnce(new Headers({ 'cf-connecting-ip': '203.0.113.78' }));
    const blocked = await login('A@example.com', prehash);
    expect(blocked).toEqual({ success: false, error: 'Too many login attempts. Please try again later.' });
  });

  it('throttles login attempts by cf-connecting-ip when ALLERAC_TRUSTED_PROXY=cloudflare', async () => {
    process.env.ALLERAC_TRUSTED_PROXY = 'cloudflare';
    mockHeaders.mockResolvedValue(new Headers({ 'cf-connecting-ip': '203.0.113.90', 'x-forwarded-for': '198.51.100.1' }));

    await login('a@example.com', prehash);
    await login('b@example.com', prehash);
    const r3 = await login('c@example.com', prehash);

    expect(r3).toEqual({ success: false, error: 'Too many login attempts. Please try again later.' });
    expect(mockLogin).toHaveBeenCalledTimes(2);
  });

  it('resets the per-email login counter after a successful login', async () => {
    delete process.env.ALLERAC_TRUSTED_PROXY;
    // Limit is 2 per email in this suite.
    // 1st attempt fails, 2nd attempt succeeds -> counter should reset.
    mockLogin
      .mockResolvedValueOnce({ success: false, error: 'Invalid email or password' })
      .mockResolvedValueOnce({
        success: true,
        user: {
          id: 'u-1',
          email: 'valid@example.com',
          name: 'Valid User',
          is_admin: false,
          created_at: new Date(),
        },
        session: {
          token: 'raw-session-token',
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      })
      .mockResolvedValueOnce({ success: false, error: 'Invalid email or password' })
      .mockResolvedValueOnce({ success: false, error: 'Invalid email or password' });

    const r1 = await login('valid@example.com', prehash);
    expect(r1.success).toBe(false);

    const r2 = await login('valid@example.com', prehash);
    expect(r2.success).toBe(true);

    // Because the counter reset on success, two more attempts are allowed before throttling.
    const r3 = await login('valid@example.com', prehash);
    const r4 = await login('valid@example.com', prehash);
    expect(r3).toEqual({ success: false, error: 'Invalid email or password' });
    expect(r4).toEqual({ success: false, error: 'Invalid email or password' });

    // 3rd failed attempt after reset is throttled.
    const r5 = await login('valid@example.com', prehash);
    expect(r5).toEqual({ success: false, error: 'Too many login attempts. Please try again later.' });
    expect(mockLogin).toHaveBeenCalledTimes(4);
  });
});
