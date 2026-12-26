import {
  acquireOperationLimitAsync,
  resetOperationLimitAsync,
  resetOperationLimitsForTests,
} from '@/app/lib/operation-limiter';
import {
  ACQUIRE_LUA,
  RELEASE_LUA,
  buildRedisRateKeys,
  resetRedisRateLimitClientForTests,
  setRedisRateLimitClientForTests,
  type RedisRateLimitClient,
} from '@/app/lib/redis-rate-limit-store';

/**
 * Lightweight in-memory mock implementing the exact Lua acquire/release
 * contract so we can verify distributed behavior without a live Redis server.
 */
function createMockRedisClient(): {
  client: RedisRateLimitClient;
  counts: Map<string, number>;
  concurrency: Map<string, number>;
  evalSpy: jest.Mock;
  delSpy: jest.Mock;
} {
  const counts = new Map<string, number>();
  const concurrency = new Map<string, number>();

  const evalSpy = jest.fn(async (script: string, numKeys: number, ...args: (string | number)[]) => {
    if (script === ACQUIRE_LUA && numKeys === 2) {
      const rateKey = String(args[0]);
      const concKey = String(args[1]);
      const maxRequests = Number(args[2]);
      const windowMs = Number(args[3]);
      const maxConc = Number(args[4]);

      const currentConc = concurrency.get(concKey) ?? 0;
      const currentCount = counts.get(rateKey) ?? 0;

      if (currentConc >= maxConc) {
        return [0, 1, currentCount, windowMs];
      }
      if (currentCount >= maxRequests) {
        return [0, 2, currentCount, windowMs];
      }

      const nextCount = currentCount + 1;
      counts.set(rateKey, nextCount);
      concurrency.set(concKey, currentConc + 1);
      return [1, 0, nextCount, windowMs];
    }

    if (script === RELEASE_LUA && numKeys === 1) {
      const concKey = String(args[0]);
      const currentConc = concurrency.get(concKey) ?? 0;
      if (currentConc <= 1) {
        concurrency.delete(concKey);
        return 0;
      }
      concurrency.set(concKey, currentConc - 1);
      return currentConc - 1;
    }

    throw new Error('Unexpected Lua script');
  });

  const delSpy = jest.fn(async (...keys: string[]) => {
    let deleted = 0;
    for (const k of keys) {
      if (counts.delete(k)) deleted += 1;
      if (concurrency.delete(k)) deleted += 1;
    }
    return deleted;
  });

  return {
    client: { eval: evalSpy, del: delSpy },
    counts,
    concurrency,
    evalSpy,
    delSpy,
  };
}

describe('distributed Redis rate limiting', () => {
  const savedRedisUrl = process.env.REDIS_URL;
  const savedAuthLogin = process.env.RATE_LIMIT_AUTH_LOGIN_REQUESTS;
  const savedPublicIp = process.env.RATE_LIMIT_PUBLIC_CHAT_IP_REQUESTS;

  beforeEach(() => {
    resetOperationLimitsForTests();
    resetRedisRateLimitClientForTests();
    delete process.env.REDIS_URL;
    process.env.RATE_LIMIT_AUTH_LOGIN_REQUESTS = '2';
    process.env.RATE_LIMIT_PUBLIC_CHAT_IP_REQUESTS = '2';
  });

  afterEach(() => {
    resetRedisRateLimitClientForTests();
    if (savedRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = savedRedisUrl;
    if (savedAuthLogin === undefined) delete process.env.RATE_LIMIT_AUTH_LOGIN_REQUESTS;
    else process.env.RATE_LIMIT_AUTH_LOGIN_REQUESTS = savedAuthLogin;
    if (savedPublicIp === undefined) delete process.env.RATE_LIMIT_PUBLIC_CHAT_IP_REQUESTS;
    else process.env.RATE_LIMIT_PUBLIC_CHAT_IP_REQUESTS = savedPublicIp;
  });

  it('uses isolated Redis key prefixes across auth, ip, and general buckets', async () => {
    const mock = createMockRedisClient();
    setRedisRateLimitClientForTests(mock.client);

    const authRes = await acquireOperationLimitAsync('auth-login', 'email:a@example.com');
    const ipRes = await acquireOperationLimitAsync('public-chat-ip', 'ip:alleracweb:198.51.100.1');
    const genRes = await acquireOperationLimitAsync('conversation-create', 'key:k1');

    expect(authRes.allowed).toBe(true);
    expect(ipRes.allowed).toBe(true);
    expect(genRes.allowed).toBe(true);

    expect(mock.counts.has(buildRedisRateKeys('auth', 'auth-login', 'email:a@example.com').rateKey)).toBe(true);
    expect(mock.counts.has(buildRedisRateKeys('ip', 'public-chat-ip', 'ip:alleracweb:198.51.100.1').rateKey)).toBe(true);
    expect(mock.counts.has(buildRedisRateKeys('general', 'conversation-create', 'key:k1').rateKey)).toBe(true);

    if (authRes.allowed) authRes.lease.release();
    if (ipRes.allowed) ipRes.lease.release();
    if (genRes.allowed) genRes.lease.release();
  });

  it('enforces rate and concurrency limits via Redis and resets counters on demand', async () => {
    const mock = createMockRedisClient();
    setRedisRateLimitClientForTests(mock.client);

    const r1 = await acquireOperationLimitAsync('auth-login', 'email:user@example.com');
    expect(r1.allowed).toBe(true);
    if (r1.allowed) r1.lease.release();

    const r2 = await acquireOperationLimitAsync('auth-login', 'email:user@example.com');
    expect(r2.allowed).toBe(true);
    if (r2.allowed) r2.lease.release();

    const r3 = await acquireOperationLimitAsync('auth-login', 'email:user@example.com');
    expect(r3.allowed).toBe(false);
    if (!r3.allowed) {
      expect(r3.reason).toBe('rate');
      expect(r3.headers['Retry-After']).toBeDefined();
    }

    await resetOperationLimitAsync('auth-login', 'email:user@example.com');
    expect(mock.delSpy).toHaveBeenCalledWith(
      buildRedisRateKeys('auth', 'auth-login', 'email:user@example.com').rateKey,
    );

    const r4 = await acquireOperationLimitAsync('auth-login', 'email:user@example.com');
    expect(r4.allowed).toBe(true);
    if (r4.allowed) r4.lease.release();
  });

  it('falls back cleanly to in-memory limiter when REDIS_URL is unset', async () => {
    const r1 = await acquireOperationLimitAsync('auth-login', 'email:mem@example.com');
    const r2 = await acquireOperationLimitAsync('auth-login', 'email:mem@example.com');
    const r3 = await acquireOperationLimitAsync('auth-login', 'email:mem@example.com');

    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);
    expect(r3.allowed).toBe(false);
    if (r1.allowed) r1.lease.release();
    if (r2.allowed) r2.lease.release();
  });

  it('falls back cleanly to in-memory limiter when Redis throws an error', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const failingClient: RedisRateLimitClient = {
      eval: jest.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
      del: jest.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    };
    setRedisRateLimitClientForTests(failingClient);

    const r1 = await acquireOperationLimitAsync('public-chat-ip', 'ip:alleracweb:203.0.113.5');
    const r2 = await acquireOperationLimitAsync('public-chat-ip', 'ip:alleracweb:203.0.113.5');
    const r3 = await acquireOperationLimitAsync('public-chat-ip', 'ip:alleracweb:203.0.113.5');

    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);
    expect(r3.allowed).toBe(false);
    if (r1.allowed) r1.lease.release();
    if (r2.allowed) r2.lease.release();

    await expect(
      resetOperationLimitAsync('public-chat-ip', 'ip:alleracweb:203.0.113.5'),
    ).resolves.toBeUndefined();

    warnSpy.mockRestore();
  });
});
