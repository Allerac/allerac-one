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

const mockRedisConstructor = jest.fn();

jest.mock('ioredis', () => ({
  __esModule: true,
  default: class MockRedis {
    constructor(...args: unknown[]) {
      mockRedisConstructor(...args);
    }
    on() {
      return this;
    }
    async eval() {
      return [1, 0, 1, 60_000];
    }
    async del() {
      return 1;
    }
  },
}));

/**
 * Lightweight in-memory mock implementing the per-lease ZSET Lua
 * acquire/release contract so we can verify distributed behavior without a
 * live Redis server. Time is controlled through `clock.nowMs`, which stands
 * in for the Redis server TIME used by the real script.
 */
function createMockRedisClient(): {
  client: RedisRateLimitClient;
  counts: Map<string, number>;
  leases: Map<string, Map<string, number>>;
  keyTtl: Map<string, number>;
  clock: { nowMs: number };
  evalSpy: jest.Mock;
  delSpy: jest.Mock;
} {
  const counts = new Map<string, number>();
  const leases = new Map<string, Map<string, number>>();
  const keyTtl = new Map<string, number>();
  const clock = { nowMs: 1_000_000 };

  const prune = (concKey: string) => {
    const set = leases.get(concKey);
    if (!set) return;
    for (const [leaseId, expiresAt] of set) {
      if (expiresAt <= clock.nowMs) set.delete(leaseId);
    }
  };

  const evalSpy = jest.fn(async (script: string, numKeys: number, ...args: (string | number)[]) => {
    if (script === ACQUIRE_LUA && numKeys === 2) {
      const rateKey = String(args[0]);
      const concKey = String(args[1]);
      const maxRequests = Number(args[2]);
      const windowMs = Number(args[3]);
      const maxConc = Number(args[4]);
      const leaseTtlMs = Number(args[5]);
      const leaseId = String(args[6]);

      prune(concKey);
      const set = leases.get(concKey) ?? new Map<string, number>();
      const currentCount = counts.get(rateKey) ?? 0;

      if (set.size >= maxConc) {
        return [0, 1, currentCount, windowMs];
      }
      if (currentCount >= maxRequests) {
        return [0, 2, currentCount, windowMs];
      }

      const nextCount = currentCount + 1;
      counts.set(rateKey, nextCount);
      set.set(leaseId, clock.nowMs + leaseTtlMs);
      leases.set(concKey, set);
      keyTtl.set(concKey, leaseTtlMs);
      return [1, 0, nextCount, windowMs];
    }

    if (script === RELEASE_LUA && numKeys === 1) {
      const concKey = String(args[0]);
      const leaseId = String(args[1]);
      const set = leases.get(concKey);
      if (!set || !set.has(leaseId)) return 0;
      set.delete(leaseId);
      return 1;
    }

    throw new Error('Unexpected Lua script');
  });

  const delSpy = jest.fn(async (...keys: string[]) => {
    let deleted = 0;
    for (const k of keys) {
      if (counts.delete(k)) deleted += 1;
      if (leases.delete(k)) deleted += 1;
    }
    return deleted;
  });

  return {
    client: { eval: evalSpy, del: delSpy },
    counts,
    leases,
    keyTtl,
    clock,
    evalSpy,
    delSpy,
  };
}

function acquireCalls(evalSpy: jest.Mock): (string | number)[][] {
  return evalSpy.mock.calls.filter((call) => call[0] === ACQUIRE_LUA);
}

function releaseCalls(evalSpy: jest.Mock): (string | number)[][] {
  return evalSpy.mock.calls.filter((call) => call[0] === RELEASE_LUA);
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
  it('tracks concurrency with one ZSET lease per acquire and releases only that lease', async () => {
    const mock = createMockRedisClient();
    setRedisRateLimitClientForTests(mock.client);
    const concKey = buildRedisRateKeys('general', 'chat', 'user-lease').concurrencyKey;

    const r1 = await acquireOperationLimitAsync('chat', 'user-lease');
    const r2 = await acquireOperationLimitAsync('chat', 'user-lease');
    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);

    const acquires = acquireCalls(mock.evalSpy);
    expect(acquires).toHaveLength(2);
    const leaseIds = acquires.map((call) => String(call[8]));
    expect(leaseIds[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(leaseIds[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(leaseIds[0]).not.toBe(leaseIds[1]);
    // Lease TTL is max(windowMs, 5 minutes).
    expect(Number(acquires[0][7])).toBe(300_000);
    expect(mock.leases.get(concKey)?.size).toBe(2);
    expect(mock.keyTtl.get(concKey)).toBe(300_000);

    const r3 = await acquireOperationLimitAsync('chat', 'user-lease');
    expect(r3.allowed).toBe(false);
    if (!r3.allowed) expect(r3.reason).toBe('concurrency');
    expect(mock.leases.get(concKey)?.size).toBe(2);

    if (r1.allowed) r1.lease.release();
    await Promise.resolve();
    const releases = releaseCalls(mock.evalSpy);
    expect(releases).toHaveLength(1);
    expect(releases[0][1]).toBe(1);
    expect(String(releases[0][2])).toBe(concKey);
    expect(String(releases[0][3])).toBe(leaseIds[0]);
    expect([...(mock.leases.get(concKey)?.keys() ?? [])]).toEqual([leaseIds[1]]);

    const r4 = await acquireOperationLimitAsync('chat', 'user-lease');
    expect(r4.allowed).toBe(true);

    if (r2.allowed) r2.lease.release();
    if (r4.allowed) r4.lease.release();
  });

  it('prunes expired leases on acquire so a crashed worker cannot hold a slot forever', async () => {
    const mock = createMockRedisClient();
    setRedisRateLimitClientForTests(mock.client);
    const concKey = buildRedisRateKeys('general', 'chat', 'user-crash').concurrencyKey;

    // Two requests acquire slots and the process dies without releasing them.
    const leaked1 = await acquireOperationLimitAsync('chat', 'user-crash');
    const leaked2 = await acquireOperationLimitAsync('chat', 'user-crash');
    expect(leaked1.allowed).toBe(true);
    expect(leaked2.allowed).toBe(true);
    expect(mock.leases.get(concKey)?.size).toBe(2);

    // Continuous traffic keeps arriving, but the leaked leases still expire.
    mock.clock.nowMs += 150_000;
    const busy = await acquireOperationLimitAsync('chat', 'user-crash');
    expect(busy.allowed).toBe(false);
    if (!busy.allowed) expect(busy.reason).toBe('concurrency');

    mock.clock.nowMs += 150_000;
    const recovered = await acquireOperationLimitAsync('chat', 'user-crash');
    expect(recovered.allowed).toBe(true);
    expect(mock.leases.get(concKey)?.size).toBe(1);

    if (recovered.allowed) recovered.lease.release();
  });

  it('ignores a stale release of an expired lease instead of freeing another request slot', async () => {
    const mock = createMockRedisClient();
    setRedisRateLimitClientForTests(mock.client);
    const concKey = buildRedisRateKeys('general', 'chat', 'user-stale').concurrencyKey;

    const stale = await acquireOperationLimitAsync('chat', 'user-stale');
    expect(stale.allowed).toBe(true);

    // The first lease expires and a new request takes a slot.
    mock.clock.nowMs += 300_000;
    const fresh1 = await acquireOperationLimitAsync('chat', 'user-stale');
    const fresh2 = await acquireOperationLimitAsync('chat', 'user-stale');
    expect(fresh1.allowed).toBe(true);
    expect(fresh2.allowed).toBe(true);
    expect(mock.leases.get(concKey)?.size).toBe(2);

    // The delayed release of the expired lease must not remove a fresh lease.
    if (stale.allowed) stale.lease.release();
    await Promise.resolve();
    expect(mock.leases.get(concKey)?.size).toBe(2);

    const blocked = await acquireOperationLimitAsync('chat', 'user-stale');
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.reason).toBe('concurrency');

    if (fresh1.allowed) fresh1.lease.release();
    if (fresh2.allowed) fresh2.lease.release();
  });

  it('configures the ioredis client with commandTimeout 1000', async () => {
    mockRedisConstructor.mockClear();
    process.env.REDIS_URL = 'redis://127.0.0.1:6379';
    setRedisRateLimitClientForTests(null);

    const result = await acquireOperationLimitAsync('chat', 'user-timeout');
    expect(result.allowed).toBe(true);
    expect(mockRedisConstructor).toHaveBeenCalledTimes(1);
    expect(mockRedisConstructor.mock.calls[0][1]).toMatchObject({
      commandTimeout: 1000,
      connectTimeout: 1000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    if (result.allowed) result.lease.release();
  });
});
