import {
  acquireRedisRateLimit,
  resetRedisRateLimit,
} from './redis-rate-limit-store';

export type ExpensiveOperation =
  | 'chat'
  | 'skill-chat'
  | 'public-chat'
  | 'public-chat-ip'
  | 'conversation-create'
  | 'conversation-create-ip'
  | 'auth-login'
  | 'auth-migrate'
  | 'private-invite'
  | 'private-invite-ip'
  | 'private-knowledge-upload'
  | 'private-member-admin'
  | 'benchmark'
  | 'image-edit'
  | 'model-download'
  | 'federation-pairing'
  | 'federation-ask'
  | 'terminal-unlock';

interface OperationLimit {
  requests: number;
  windowMs: number;
  concurrency: number;
  scope: 'user' | 'global';
}

interface LimiterEntry {
  active: number;
  requests: number[];
  windowMs: number;
}

/**
 * Limiter entries are kept in separate bounded maps per category so that a
 * flood of distinct client IPs can only evict other IP entries, never active
 * authentication or per-key/per-user entries.
 */
type LimiterCategory = 'auth' | 'ip' | 'general';

interface CategoryStore {
  entries: Map<string, LimiterEntry>;
  writesSinceSweep: number;
}

interface LimiterStore {
  categories: Record<LimiterCategory, CategoryStore>;
}

/** Legacy shape kept on globalThis by earlier builds (single shared map). */
interface LegacyLimiterStore {
  entries?: Map<string, LimiterEntry>;
  writesSinceSweep?: number;
  categories?: Partial<Record<LimiterCategory, CategoryStore>>;
}

export interface OperationLease {
  release(): void;
}

export type OperationLimitResult =
  | {
      allowed: true;
      lease: OperationLease;
      headers: Record<string, string>;
    }
  | {
      allowed: false;
      reason: 'rate' | 'concurrency';
      retryAfterSeconds: number;
      headers: Record<string, string>;
    };

declare global {
  var __alleracOperationLimiterStore: (LimiterStore & LegacyLimiterStore) | undefined;
}

function newCategoryStore(): CategoryStore {
  return { entries: new Map(), writesSinceSweep: 0 };
}

function categoryForOperation(operation: ExpensiveOperation): LimiterCategory {
  switch (operation) {
    case 'auth-login':
    case 'auth-migrate':
    case 'private-invite':
      return 'auth';
    case 'public-chat-ip':
    case 'conversation-create-ip':
    case 'private-invite-ip':
      return 'ip';
    default:
      return 'general';
  }
}

function initStore(): LimiterStore {
  const existing = globalThis.__alleracOperationLimiterStore;
  const categories: Record<LimiterCategory, CategoryStore> = {
    auth: existing?.categories?.auth ?? newCategoryStore(),
    ip: existing?.categories?.ip ?? newCategoryStore(),
    general: existing?.categories?.general ?? newCategoryStore(),
  };
  // Carry over entries from the previous single-map layout after a hot reload.
  if (existing?.entries instanceof Map) {
    for (const [key, entry] of existing.entries) {
      const operation = key.slice(0, key.indexOf(':')) as ExpensiveOperation;
      categories[categoryForOperation(operation)].entries.set(key, entry);
    }
  }
  for (const category of Object.values(categories)) {
    if (typeof category.writesSinceSweep !== 'number') category.writesSinceSweep = 0;
  }
  return { categories };
}

const store: LimiterStore = initStore();
globalThis.__alleracOperationLimiterStore = store;

function categoryStore(operation: ExpensiveOperation): CategoryStore {
  return store.categories[categoryForOperation(operation)];
}

const SWEEP_WRITE_INTERVAL = 500;
export { extractClientIp } from './client-ip';

function positiveInteger(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function getMaxEntries(): number {
  return positiveInteger('RATE_LIMIT_MAX_ENTRIES', 10_000);
}

function sweepStore(category: CategoryStore, now: number, maxEntries: number): void {
  for (const [key, entry] of category.entries) {
    if (entry.active > 0) continue;
    const cutoff = now - entry.windowMs;
    const latest = entry.requests.length > 0 ? entry.requests[entry.requests.length - 1] : 0;
    if (latest <= cutoff) {
      category.entries.delete(key);
    }
  }

  if (category.entries.size >= maxEntries) {
    for (const [key, entry] of category.entries) {
      if (category.entries.size < maxEntries) break;
      if (entry.active === 0) {
        category.entries.delete(key);
      }
    }
  }
}

function setBoundedEntry(category: CategoryStore, key: string, entry: LimiterEntry, now: number): void {
  const maxEntries = getMaxEntries();
  category.writesSinceSweep += 1;
  if (category.writesSinceSweep >= SWEEP_WRITE_INTERVAL || category.entries.size >= maxEntries) {
    category.writesSinceSweep = 0;
    sweepStore(category, now, maxEntries);
  }
  // Refresh insertion order so recently active keys are retained during eviction.
  if (category.entries.has(key)) {
    category.entries.delete(key);
  }
  category.entries.set(key, entry);
}

function getLimit(operation: ExpensiveOperation): OperationLimit {
  switch (operation) {
    case 'chat':
      return {
        requests: positiveInteger('RATE_LIMIT_CHAT_REQUESTS', 30),
        windowMs: positiveInteger('RATE_LIMIT_CHAT_WINDOW_SECONDS', 60) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_CHAT', 2),
        scope: 'user',
      };
    case 'skill-chat':
      return {
        requests: positiveInteger('RATE_LIMIT_SKILL_CHAT_REQUESTS', 20),
        windowMs: positiveInteger('RATE_LIMIT_SKILL_CHAT_WINDOW_SECONDS', 60) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_SKILL_CHAT', 2),
        scope: 'user',
      };
    // Extra daily volume cap stacked on top of 'chat' for public-facing domains
    // (see PUBLIC_DOMAINS in chat-tool-registry.ts).
    case 'public-chat':
      return {
        requests: positiveInteger('RATE_LIMIT_PUBLIC_CHAT_REQUESTS', 300),
        windowMs: positiveInteger('RATE_LIMIT_PUBLIC_CHAT_WINDOW_SECONDS', 86_400) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_PUBLIC_CHAT', 20),
        scope: 'user',
      };
    case 'public-chat-ip':
      return {
        requests: positiveInteger('RATE_LIMIT_PUBLIC_CHAT_IP_REQUESTS', 20),
        windowMs: positiveInteger('RATE_LIMIT_PUBLIC_CHAT_IP_WINDOW_SECONDS', 60) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_PUBLIC_CHAT_IP', 2),
        scope: 'user',
      };
    case 'conversation-create':
      return {
        requests: positiveInteger('RATE_LIMIT_CONVERSATION_CREATE_REQUESTS', 30),
        windowMs: positiveInteger('RATE_LIMIT_CONVERSATION_CREATE_WINDOW_SECONDS', 60) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_CONVERSATION_CREATE', 5),
        scope: 'user',
      };
    case 'conversation-create-ip':
      return {
        requests: positiveInteger('RATE_LIMIT_CONVERSATION_CREATE_IP_REQUESTS', 20),
        windowMs: positiveInteger('RATE_LIMIT_CONVERSATION_CREATE_IP_WINDOW_SECONDS', 60) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_CONVERSATION_CREATE_IP', 5),
        scope: 'user',
      };
    case 'auth-login':
      return {
        requests: positiveInteger('RATE_LIMIT_AUTH_LOGIN_REQUESTS', 10),
        windowMs: positiveInteger('RATE_LIMIT_AUTH_LOGIN_WINDOW_SECONDS', 900) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_AUTH_LOGIN', 5),
        scope: 'user',
      };
    case 'auth-migrate':
      return {
        requests: positiveInteger('RATE_LIMIT_AUTH_MIGRATE_REQUESTS', 5),
        windowMs: positiveInteger('RATE_LIMIT_AUTH_MIGRATE_WINDOW_SECONDS', 900) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_AUTH_MIGRATE', 2),
        scope: 'user',
      };
    case 'private-invite':
      return {
        requests: positiveInteger('RATE_LIMIT_PRIVATE_INVITE_REQUESTS', 10),
        windowMs: positiveInteger('RATE_LIMIT_PRIVATE_INVITE_WINDOW_SECONDS', 900) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_PRIVATE_INVITE', 3),
        scope: 'user',
      };
    case 'private-invite-ip':
      return {
        requests: positiveInteger('RATE_LIMIT_PRIVATE_INVITE_IP_REQUESTS', 20),
        windowMs: positiveInteger('RATE_LIMIT_PRIVATE_INVITE_IP_WINDOW_SECONDS', 900) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_PRIVATE_INVITE_IP', 5),
        scope: 'user',
      };
    case 'private-knowledge-upload':
      return {
        requests: positiveInteger('RATE_LIMIT_PRIVATE_KNOWLEDGE_UPLOAD_REQUESTS', 10),
        windowMs: positiveInteger('RATE_LIMIT_PRIVATE_KNOWLEDGE_UPLOAD_WINDOW_SECONDS', 600) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_PRIVATE_KNOWLEDGE_UPLOAD', 2),
        scope: 'user',
      };
    case 'private-member-admin':
      return {
        requests: positiveInteger('RATE_LIMIT_PRIVATE_MEMBER_ADMIN_REQUESTS', 30),
        windowMs: positiveInteger('RATE_LIMIT_PRIVATE_MEMBER_ADMIN_WINDOW_SECONDS', 60) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_PRIVATE_MEMBER_ADMIN', 4),
        scope: 'user',
      };
    case 'benchmark':
      return {
        requests: positiveInteger('RATE_LIMIT_BENCHMARK_REQUESTS', 5),
        windowMs: positiveInteger('RATE_LIMIT_BENCHMARK_WINDOW_SECONDS', 600) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_BENCHMARK', 1),
        scope: 'user',
      };
    case 'image-edit':
      return {
        requests: positiveInteger('RATE_LIMIT_IMAGE_EDIT_REQUESTS', 10),
        windowMs: positiveInteger('RATE_LIMIT_IMAGE_EDIT_WINDOW_SECONDS', 600) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_IMAGE_EDIT', 1),
        scope: 'user',
      };
    case 'model-download':
      return {
        requests: positiveInteger('RATE_LIMIT_MODEL_DOWNLOAD_REQUESTS', 3),
        windowMs: positiveInteger('RATE_LIMIT_MODEL_DOWNLOAD_WINDOW_SECONDS', 3_600) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_MODEL_DOWNLOAD', 1),
        scope: 'global',
      };
    // Unauthenticated pairing requests from other Units (federation P2).
    case 'federation-pairing':
      return {
        requests: positiveInteger('RATE_LIMIT_FEDERATION_PAIRING_REQUESTS', 10),
        windowMs: positiveInteger('RATE_LIMIT_FEDERATION_PAIRING_WINDOW_SECONDS', 600) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_FEDERATION_PAIRING', 2),
        scope: 'global',
      };
    // Questions from a paired Unit to one of our agents, keyed by service principal (federation P3).
    case 'federation-ask':
      return {
        requests: positiveInteger('RATE_LIMIT_FEDERATION_ASK_REQUESTS', 20),
        windowMs: positiveInteger('RATE_LIMIT_FEDERATION_ASK_WINDOW_SECONDS', 600) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_FEDERATION_ASK', 1),
        scope: 'user',
      };
    // Password re-entry before unit terminal access.
    case 'terminal-unlock':
      return {
        requests: positiveInteger('RATE_LIMIT_TERMINAL_UNLOCK_REQUESTS', 5),
        windowMs: positiveInteger('RATE_LIMIT_TERMINAL_UNLOCK_WINDOW_SECONDS', 600) * 1_000,
        concurrency: positiveInteger('CONCURRENCY_LIMIT_TERMINAL_UNLOCK', 1),
        scope: 'user',
      };
  }
}

function limitHeaders(
  limit: OperationLimit,
  remaining: number,
  resetSeconds: number,
): Record<string, string> {
  return {
    'X-RateLimit-Limit': String(limit.requests),
    'X-RateLimit-Remaining': String(Math.max(0, remaining)),
    'X-RateLimit-Reset': String(Math.max(1, resetSeconds)),
  };
}

export interface OperationLimitOverride {
  requests?: number;
  windowMs?: number;
}

function applyOverride(limit: OperationLimit, override?: OperationLimitOverride): OperationLimit {
  if (!override) return limit;
  return {
    ...limit,
    requests: override.requests ?? limit.requests,
    windowMs: override.windowMs ?? limit.windowMs,
  };
}

export function acquireOperationLimit(
  operation: ExpensiveOperation,
  userId: string,
  now = Date.now(),
  override?: OperationLimitOverride,
): OperationLimitResult {
  const limit = applyOverride(getLimit(operation), override);
  const subject = limit.scope === 'global' ? 'global' : userId;
  const key = `${operation}:${subject}`;
  const category = categoryStore(operation);
  const entry: LimiterEntry = category.entries.get(key) ?? {
    active: 0,
    requests: [],
    windowMs: limit.windowMs,
  };
  entry.windowMs = limit.windowMs;
  const windowStart = now - limit.windowMs;
  entry.requests = entry.requests.filter(timestamp => timestamp > windowStart);

  const resetSeconds = entry.requests.length > 0
    ? Math.ceil((entry.requests[0] + limit.windowMs - now) / 1_000)
    : Math.ceil(limit.windowMs / 1_000);

  if (entry.active >= limit.concurrency) {
    setBoundedEntry(category, key, entry, now);
    return {
      allowed: false,
      reason: 'concurrency',
      retryAfterSeconds: 5,
      headers: {
        ...limitHeaders(limit, limit.requests - entry.requests.length, resetSeconds),
        'Retry-After': '5',
      },
    };
  }

  if (entry.requests.length >= limit.requests) {
    const retryAfterSeconds = Math.max(1, resetSeconds);
    setBoundedEntry(category, key, entry, now);
    return {
      allowed: false,
      reason: 'rate',
      retryAfterSeconds,
      headers: {
        ...limitHeaders(limit, 0, retryAfterSeconds),
        'Retry-After': String(retryAfterSeconds),
      },
    };
  }

  entry.requests.push(now);
  entry.active += 1;
  setBoundedEntry(category, key, entry, now);
  let released = false;

  return {
    allowed: true,
    headers: limitHeaders(
      limit,
      limit.requests - entry.requests.length,
      Math.ceil(limit.windowMs / 1_000),
    ),
    lease: {
      release() {
        if (released) return;
        released = true;
        const current = category.entries.get(key);
        if (!current) return;
        current.active = Math.max(0, current.active - 1);
        if (current.active === 0 && current.requests.length === 0) {
          category.entries.delete(key);
        }
      },
    },
  };
}


/**
 * Acquires a rate/concurrency limit slot using the distributed Redis store when
 * REDIS_URL is configured, falling back to the isolated bounded in-memory maps
 * if Redis is not configured or temporarily unreachable.
 */
export async function acquireOperationLimitAsync(
  operation: ExpensiveOperation,
  userId: string,
  now = Date.now(),
  override?: OperationLimitOverride,
): Promise<OperationLimitResult> {
  const limit = applyOverride(getLimit(operation), override);
  const subject = limit.scope === 'global' ? 'global' : userId;
  const category = categoryForOperation(operation);

  const redisResult = await acquireRedisRateLimit({
    category,
    operation,
    subject,
    requests: limit.requests,
    windowMs: limit.windowMs,
    concurrency: limit.concurrency,
  });

  if (!redisResult) {
    return acquireOperationLimit(operation, userId, now, override);
  }

  const resetSeconds = Math.max(1, Math.ceil(redisResult.ttlMs / 1_000));

  if (!redisResult.allowed) {
    if (redisResult.reason === 'concurrency') {
      return {
        allowed: false,
        reason: 'concurrency',
        retryAfterSeconds: 5,
        headers: {
          ...limitHeaders(limit, limit.requests - redisResult.count, resetSeconds),
          'Retry-After': '5',
        },
      };
    }

    return {
      allowed: false,
      reason: 'rate',
      retryAfterSeconds: resetSeconds,
      headers: {
        ...limitHeaders(limit, 0, resetSeconds),
        'Retry-After': String(resetSeconds),
      },
    };
  }

  return {
    allowed: true,
    headers: limitHeaders(
      limit,
      limit.requests - redisResult.count,
      resetSeconds,
    ),
    lease: {
      release() {
        redisResult.release();
      },
    },
  };
}

/**
 * Clears the in-memory rate-limit counter for a specific operation/subject.
 */
export function resetOperationLimit(operation: ExpensiveOperation, userId: string): void {
  const limit = getLimit(operation);
  const subject = limit.scope === 'global' ? 'global' : userId;
  const key = `${operation}:${subject}`;
  categoryStore(operation).entries.delete(key);
}

/**
 * Clears both the in-memory and distributed Redis rate-limit counters for a
 * specific operation/subject (for example, resetting an email login bucket on
 * successful authentication).
 */
export async function resetOperationLimitAsync(
  operation: ExpensiveOperation,
  userId: string,
): Promise<void> {
  resetOperationLimit(operation, userId);
  const limit = getLimit(operation);
  const subject = limit.scope === 'global' ? 'global' : userId;
  await resetRedisRateLimit(categoryForOperation(operation), operation, subject);
}

export interface OperationLimitStatus {
  used: number;
  limit: number;
  windowSeconds: number;
  resetSeconds: number;
}

/**
 * Read-only view of current usage for the window — does not consume a slot or
 * mutate the store. Used to power usage indicators (e.g. the per-domain rate
 * limit panel) without affecting the actual limiter state.
 */
export function peekOperationLimit(
  operation: ExpensiveOperation,
  userId: string,
  override?: OperationLimitOverride,
  now = Date.now(),
): OperationLimitStatus {
  const limit = applyOverride(getLimit(operation), override);
  const subject = limit.scope === 'global' ? 'global' : userId;
  const key = `${operation}:${subject}`;
  const entry = categoryStore(operation).entries.get(key);
  const windowStart = now - limit.windowMs;
  const requests: number[] = entry ? entry.requests.filter((timestamp: number) => timestamp > windowStart) : [];
  const resetSeconds = requests.length > 0
    ? Math.ceil((requests[0] + limit.windowMs - now) / 1_000)
    : 0;

  return {
    used: requests.length,
    limit: limit.requests,
    windowSeconds: Math.ceil(limit.windowMs / 1_000),
    resetSeconds,
  };
}

export function operationLimitResponse(result: Extract<OperationLimitResult, { allowed: false }>): Response {
  const error = result.reason === 'concurrency'
    ? 'Too many concurrent operations'
    : 'Rate limit exceeded';
  return Response.json(
    { error, retryAfterSeconds: result.retryAfterSeconds },
    { status: 429, headers: result.headers },
  );
}

export function resetOperationLimitsForTests(): void {
  for (const category of Object.values(store.categories)) {
    category.entries.clear();
    category.writesSinceSweep = 0;
  }
}

export function getOperationLimiterSizeForTests(): number {
  return Object.values(store.categories).reduce((total, category) => total + category.entries.size, 0);
}

export function getOperationLimiterCategorySizeForTests(category: LimiterCategory): number {
  return store.categories[category].entries.size;
}
