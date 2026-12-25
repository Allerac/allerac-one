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
});
