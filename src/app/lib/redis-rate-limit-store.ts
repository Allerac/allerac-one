import crypto from 'crypto';
import Redis from 'ioredis';

export interface RedisRateLimitClient {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  quit?(): Promise<unknown>;
}

export interface RedisAcquireParams {
  category: string;
  operation: string;
  subject: string;
  requests: number;
  windowMs: number;
  concurrency: number;
}

export type RedisAcquireOutcome =
  | {
      allowed: true;
      count: number;
      ttlMs: number;
      release(): void;
    }
  | {
      allowed: false;
      reason: 'rate' | 'concurrency';
      count: number;
      ttlMs: number;
    };

const KEY_PREFIX = 'allerac:rl';
const MIN_CONCURRENCY_TTL_MS = 300_000;
const ERROR_LOG_THROTTLE_MS = 30_000;

/**
 * Atomically checks concurrency and fixed-window rate limits.
 *
 * Concurrency is tracked as a ZSET of individual lease IDs scored by their
 * expiration timestamp (Redis server time + leaseTtlMs). Expired leases are
 * pruned on every acquire, so a slot leaked by a crashed worker expires on its
 * own even while the subject keeps receiving traffic.
 *
 * KEYS: [1] rate key, [2] concurrency ZSET key
 * ARGV: [1] max requests, [2] window ms, [3] max concurrency,
 *       [4] lease ttl ms, [5] lease id
 *
 * Returns [allowed (1|0), denyReason (0=none, 1=concurrency, 2=rate), count, ttlMs].
 */
export const ACQUIRE_LUA = `
local time = redis.call('TIME')
local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local leaseTtlMs = tonumber(ARGV[4])

-- Drop a legacy integer counter left by a previous release, if any.
local concType = redis.call('TYPE', KEYS[2])
if type(concType) == 'table' then concType = concType['ok'] end
if concType ~= 'none' and concType ~= 'zset' then
  redis.call('DEL', KEYS[2])
end

redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', nowMs)
local conc = tonumber(redis.call('ZCARD', KEYS[2]) or '0')
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then ttl = tonumber(ARGV[2]) end

if conc >= tonumber(ARGV[3]) then
  return {0, 1, count, ttl}
end
if count >= tonumber(ARGV[1]) then
  return {0, 2, count, ttl}
end

local newCount = redis.call('INCR', KEYS[1])
if newCount == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  ttl = tonumber(ARGV[2])
else
  local currentTtl = redis.call('PTTL', KEYS[1])
  if currentTtl < 0 then
    redis.call('PEXPIRE', KEYS[1], ARGV[2])
    ttl = tonumber(ARGV[2])
  else
    ttl = currentTtl
  end
end

redis.call('ZADD', KEYS[2], nowMs + leaseTtlMs, ARGV[5])
redis.call('PEXPIRE', KEYS[2], leaseTtlMs)
return {1, 0, newCount, ttl}
`;

/**
 * Releases one concurrency lease by ID. Removing a lease that already expired
 * (or was pruned) is a no-op, so a delayed release can never free another
 * active request's slot.
 *
 * KEYS: [1] concurrency ZSET key
 * ARGV: [1] lease id
 */
export const RELEASE_LUA = `
return redis.call('ZREM', KEYS[1], ARGV[1])
`;

interface RedisStoreState {
  url: string | null;
  client: RedisRateLimitClient | null;
  testClient: RedisRateLimitClient | null;
  lastErrorLogAt: number;
}

declare global {
  var __alleracRedisRateLimitState: RedisStoreState | undefined;
}

const state: RedisStoreState = globalThis.__alleracRedisRateLimitState ?? {
  url: null,
  client: null,
  testClient: null,
  lastErrorLogAt: 0,
};
globalThis.__alleracRedisRateLimitState = state;

function logRedisFallback(context: string, error: unknown): void {
  const now = Date.now();
  if (now - state.lastErrorLogAt < ERROR_LOG_THROTTLE_MS) return;
  state.lastErrorLogAt = now;
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[RateLimit] Redis ${context} failed, falling back to in-memory store: ${message}`);
}

function getRedisClient(): RedisRateLimitClient | null {
  if (state.testClient) return state.testClient;

  const url = process.env.REDIS_URL?.trim();
  if (!url) return null;

  if (state.client && state.url === url) {
    return state.client;
  }

  try {
    const client = new Redis(url, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 1_000,
      commandTimeout: 1_000,
      retryStrategy(times) {
        return Math.min(times * 200, 5_000);
      },
    });
    client.on('error', (err) => {
      logRedisFallback('connection', err);
    });
    state.url = url;
    state.client = client;
    return client;
  } catch (error) {
    logRedisFallback('init', error);
    return null;
  }
}

export function buildRedisRateKeys(category: string, operation: string, subject: string): {
  rateKey: string;
  concurrencyKey: string;
} {
  const base = `${KEY_PREFIX}:${category}:${operation}:${subject}`;
  return {
    rateKey: `${base}:rate`,
    concurrencyKey: `${base}:conc`,
  };
}

export async function acquireRedisRateLimit(
  params: RedisAcquireParams,
): Promise<RedisAcquireOutcome | null> {
  const client = getRedisClient();
  if (!client) return null;

  const { rateKey, concurrencyKey } = buildRedisRateKeys(
    params.category,
    params.operation,
    params.subject,
  );
  const leaseTtlMs = Math.max(params.windowMs, MIN_CONCURRENCY_TTL_MS);
  const leaseId = crypto.randomUUID();

  try {
    const raw = await client.eval(
      ACQUIRE_LUA,
      2,
      rateKey,
      concurrencyKey,
      params.requests,
      params.windowMs,
      params.concurrency,
      leaseTtlMs,
      leaseId,
    );

    if (!Array.isArray(raw) || raw.length < 4) {
      return null;
    }

    const allowed = Number(raw[0]) === 1;
    const denyCode = Number(raw[1]);
    const count = Number(raw[2]);
    const ttlMs = Math.max(1, Number(raw[3]) || params.windowMs);

    if (!allowed) {
      return {
        allowed: false,
        reason: denyCode === 1 ? 'concurrency' : 'rate',
        count,
        ttlMs,
      };
    }

    let released = false;
    return {
      allowed: true,
      count,
      ttlMs,
      release() {
        if (released) return;
        released = true;
        void client.eval(RELEASE_LUA, 1, concurrencyKey, leaseId).catch((err) => {
          logRedisFallback('release', err);
        });
      },
    };
  } catch (error) {
    logRedisFallback('acquire', error);
    return null;
  }
}

export async function resetRedisRateLimit(
  category: string,
  operation: string,
  subject: string,
): Promise<void> {
  const client = getRedisClient();
  if (!client) return;

  const { rateKey } = buildRedisRateKeys(category, operation, subject);
  try {
    await client.del(rateKey);
  } catch (error) {
    logRedisFallback('reset', error);
  }
}

export function setRedisRateLimitClientForTests(client: RedisRateLimitClient | null): void {
  state.testClient = client;
}

export function resetRedisRateLimitClientForTests(): void {
  state.testClient = null;
  state.lastErrorLogAt = 0;
}
