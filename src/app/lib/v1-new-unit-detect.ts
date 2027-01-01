/**
 * Server-only read-only Unit detector for POST /api/v1/new-unit/detect.
 * Enforces strict domain allowlist + DNS resolution SSRF checks before
 * issuing a bounded GET https://<hostname>/api/v1/version request.
 */
import dns from 'dns';
import {
  isAllowedDetectHostname,
  isForbiddenIpAddress,
  parseAllowedDetectDomains,
  validateUnitHostname,
} from '@/app/lib/v1-new-unit';
import {
  readUnitsInventory,
  snapshotAgeMs,
  type UnitsInventoryResult,
} from '@/app/lib/units-inventory';
import { formatAge } from '@/app/components/v1/v1-format';

export const DETECT_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 4096;

export type UnitDetectStatus = 'online' | 'timeout' | 'unreachable' | 'unexpected_status';

export interface UnitDetectResult {
  status: UnitDetectStatus;
  httpStatus: number | null;
  latencyMs: number;
  checkedUrl: string;
  checkedAt: string;
  inInventorySnapshot: boolean;
  snapshotAgeLabel: string | null;
}

export class NewUnitDetectValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NewUnitDetectValidationError';
  }
}

export interface DetectUnitDeps {
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  fetchFn?: typeof fetch;
  readInventory?: () => Promise<UnitsInventoryResult>;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  timeoutMs?: number;
}

async function defaultLookup(hostname: string): Promise<Array<{ address: string; family: number }>> {
  return dns.promises.lookup(hostname, { all: true });
}

async function drainBounded(response: Response): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  let total = 0;
  try {
    while (total < MAX_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value ? value.byteLength : 0;
    }
  } catch {
    // Ignore body read errors; status code already captured.
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

export async function detectUnit(
  input: { hostname: string; slug?: string },
  deps: DetectUnitDeps = {},
): Promise<UnitDetectResult> {
  const env = deps.env ?? process.env;
  const hostname = input.hostname.trim().toLowerCase();

  const hostErr = validateUnitHostname(hostname);
  if (hostErr) {
    throw new NewUnitDetectValidationError(hostErr);
  }

  const allowedDomains = parseAllowedDetectDomains(env);
  if (!isAllowedDetectHostname(hostname, allowedDomains)) {
    throw new NewUnitDetectValidationError(
      `Hostname must be a subdomain of: ${allowedDomains.join(', ')}.`,
    );
  }

  const checkedUrl = `https://${hostname}/api/v1/version`;
  const parsedUrl = new URL(checkedUrl);
  if (
    parsedUrl.protocol !== 'https:' ||
    parsedUrl.hostname !== hostname ||
    parsedUrl.pathname !== '/api/v1/version' ||
    parsedUrl.port !== ''
  ) {
    throw new NewUnitDetectValidationError('Invalid target URL.');
  }

  const lookup = deps.lookup ?? defaultLookup;
  const fetchFn = deps.fetchFn ?? fetch;
  const readInventory = deps.readInventory ?? (() => readUnitsInventory({ env }));
  const nowFn = deps.now ?? (() => new Date());
  const timeoutMs = deps.timeoutMs ?? DETECT_TIMEOUT_MS;

  const startedAt = Date.now();
  let status: UnitDetectStatus = 'unreachable';
  let httpStatus: number | null = null;

  // Resolve DNS before fetching to block private/loopback/link-local SSRF targets.
  let addresses: Array<{ address: string; family: number }> | null = null;
  try {
    addresses = await lookup(hostname);
  } catch {
    addresses = null;
  }

  if (addresses !== null) {
    if (addresses.length === 0 || addresses.some((a) => isForbiddenIpAddress(a.address))) {
      throw new NewUnitDetectValidationError('Hostname resolves to a disallowed address.');
    }

    try {
      const response = await fetchFn(parsedUrl.toString(), {
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      httpStatus = response.status;
      await drainBounded(response);
      status = response.status === 200 ? 'online' : 'unexpected_status';
    } catch (error) {
      status = isTimeoutError(error) ? 'timeout' : 'unreachable';
      httpStatus = null;
    }
  }

  const latencyMs = Math.max(0, Date.now() - startedAt);
  const checkedAtDate = nowFn();
  const checkedAt = checkedAtDate.toISOString();

  let inInventorySnapshot = false;
  let snapshotAgeLabel: string | null = null;
  try {
    const inv = await readInventory();
    if (inv.available) {
      snapshotAgeLabel = formatAge(snapshotAgeMs(inv.inventory.generatedAt, checkedAtDate));
      const slugLower = input.slug?.trim().toLowerCase();
      inInventorySnapshot = inv.inventory.units.some(
        (u) =>
          (slugLower && u.name.toLowerCase() === slugLower) ||
          (u.hostname !== null && u.hostname.toLowerCase() === hostname),
      );
    }
  } catch {
    inInventorySnapshot = false;
    snapshotAgeLabel = null;
  }

  return {
    status,
    httpStatus,
    latencyMs,
    checkedUrl,
    checkedAt,
    inInventorySnapshot,
    snapshotAgeLabel,
  };
}
