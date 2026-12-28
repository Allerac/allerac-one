/**
 * Read-only access to the Units inventory written on the host by
 * scripts/units/units-inventory.sh. The file lives in a directory that a later
 * step mounts read-only into the app; nothing here writes, and nothing is
 * fetched over the network.
 *
 * Only allowlisted, validated fields are returned. Unknown fields are dropped,
 * invalid entries are dropped one by one, and every problem is reported as a
 * result instead of an exception.
 */
import { open } from 'fs/promises';
import path from 'path';

export const UNITS_INVENTORY_FILE = 'units-inventory.json';
export const DEFAULT_UNITS_INVENTORY_DIR = '/app/units-inventory';
/** Largest inventory file that is read (bytes). */
export const MAX_INVENTORY_BYTES = 256 * 1024;
export const MAX_UNITS = 64;
export const MAX_CONTAINERS_PER_UNIT = 64;
export const MAX_SPEND_PROVIDERS = 16;
/** Largest spend amount accepted (USD); anything above is treated as unreadable. */
export const MAX_SPEND_USD = 1e9;
export const SCHEMA_VERSION = 1;

export const UNIT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const LABEL_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,63}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
// Date and time with a zone, as the collector writes it (2026-12-11T22:35:00Z).
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
// Printable ASCII without spaces: versions, commit ids, "unknown".
const TOKEN_RE = /^[\x21-\x7e]{1,64}$/;

export type UnitRole = 'main' | 'unit';
/**
 * Unit mode reported by the collector from ALLERAC_UNIT_MODE.
 * 'invalid' means the value was set but is neither "public" nor "private".
 */
export type InventoryUnitMode = 'public' | 'private' | 'invalid';
export type UnitStatus = 'running' | 'degraded' | 'stopped' | 'unknown';
export type ContainerState =
  | 'running' | 'exited' | 'paused' | 'restarting' | 'created' | 'dead' | 'removing' | 'unknown';
export type ContainerHealth = 'healthy' | 'unhealthy' | 'starting';

export interface UnitContainer {
  service: string;
  state: ContainerState;
  health: ContainerHealth | null;
}

export interface UnitBackup {
  at: string;
  source: string;
  sizeBytes: number;
}

export interface UnitProbe {
  reachable: boolean;
  release: string | null;
  commit: string | null;
  builtAt: string | null;
}

export interface UnitSpendProvider {
  provider: string;
  monthUsd: number;
  monthRequests: number;
}

/**
 * LLM spend of a Unit, from its own tokens_usage table, read by the collector
 * with a read-only query. USD as the Unit priced each call.
 */
export interface UnitSpend {
  /** Rolling last 24 hours, the same window as the domain daily caps. */
  last24hUsd: number;
  /** Since the 1st of this month (UTC). */
  monthUsd: number;
  /** Calendar day in the server time zone (V1 "today"); absent in older snapshots. */
  todayUsd?: number;
  monthRequests: number;
  /** This month, most expensive first. */
  providers: UnitSpendProvider[];
}

export interface InventoryUnit {
  name: string;
  role: UnitRole;
  profile: string | null;
  appPort: number | null;
  hostname: string | null;
  branch: string | null;
  commit: string | null;
  status: UnitStatus;
  worktree: string | null;
  containers: UnitContainer[];
  lastBackup: UnitBackup | null;
  probe: UnitProbe;
  /** null when the collector could not read it (or ran with --no-spend). */
  spend: UnitSpend | null;
  /** Missing in older snapshots, which means public. */
  mode?: InventoryUnitMode;
}

export interface UnitsInventory {
  schemaVersion: 1;
  server: string | null;
  generatedAt: string;
  units: InventoryUnit[];
  /** Entries in the file that were dropped because they were invalid or repeated. */
  droppedUnits: number;
}

export type UnitsInventoryUnavailableReason =
  | 'not_found'
  | 'unreadable'
  | 'too_large'
  | 'invalid_json'
  | 'invalid_schema';

export type UnitsInventoryResult =
  | { available: true; path: string; inventory: UnitsInventory }
  | { available: false; path: string; reason: UnitsInventoryUnavailableReason };

export type UnitsInventoryParseResult =
  | { ok: true; inventory: UnitsInventory }
  | { ok: false; reason: 'invalid_json' | 'invalid_schema' };

const ROLES: readonly string[] = ['main', 'unit'];
const STATUSES: readonly string[] = ['running', 'degraded', 'stopped', 'unknown'];
const CONTAINER_STATES: readonly string[] = [
  'running', 'exited', 'paused', 'restarting', 'created', 'dead', 'removing', 'unknown',
];
const CONTAINER_HEALTH: readonly string[] = ['healthy', 'unhealthy', 'starting'];

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchString(value: unknown, re: RegExp): string | null {
  return typeof value === 'string' && re.test(value) ? value : null;
}

function isoOrNull(value: unknown): string | null {
  const s = matchString(value, ISO_RE);
  return s !== null && !Number.isNaN(Date.parse(s)) ? s : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly string[]): T | null {
  return typeof value === 'string' && allowed.includes(value) ? (value as T) : null;
}

function portOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
    ? value
    : null;
}

function parseContainer(value: unknown): UnitContainer | null {
  if (!isRecord(value)) return null;
  const service = matchString(value.service, LABEL_RE);
  if (service === null) return null;
  return {
    service,
    state: oneOf<ContainerState>(value.state, CONTAINER_STATES) ?? 'unknown',
    health: oneOf<ContainerHealth>(value.health, CONTAINER_HEALTH),
  };
}

function parseContainers(value: unknown): UnitContainer[] {
  if (!Array.isArray(value)) return [];
  const out: UnitContainer[] = [];
  for (const item of value) {
    if (out.length >= MAX_CONTAINERS_PER_UNIT) break;
    const c = parseContainer(item);
    if (c) out.push(c);
  }
  return out;
}

function parseBackup(value: unknown): UnitBackup | null {
  if (!isRecord(value)) return null;
  const at = isoOrNull(value.at);
  const source = matchString(value.source, LABEL_RE);
  const size = value.sizeBytes;
  if (at === null || source === null) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
  return { at, source, sizeBytes: size };
}

function parseProbe(value: unknown): UnitProbe {
  if (!isRecord(value)) return { reachable: false, release: null, commit: null, builtAt: null };
  return {
    reachable: value.reachable === true,
    release: matchString(value.release, TOKEN_RE),
    commit: matchString(value.commit, TOKEN_RE),
    builtAt: matchString(value.builtAt, TOKEN_RE),
  };
}

function usdOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SPEND_USD
    ? value
    : null;
}

function countOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseSpend(value: unknown): UnitSpend | null {
  if (!isRecord(value)) return null;
  const last24hUsd = usdOrNull(value.last24hUsd);
  const monthUsd = usdOrNull(value.monthUsd);
  const monthRequests = countOrNull(value.monthRequests);
  if (last24hUsd === null || monthUsd === null || monthRequests === null) return null;
  const providers: UnitSpendProvider[] = [];
  for (const item of Array.isArray(value.providers) ? value.providers : []) {
    if (providers.length >= MAX_SPEND_PROVIDERS) break;
    if (!isRecord(item)) continue;
    const provider = matchString(item.provider, LABEL_RE);
    const usd = usdOrNull(item.monthUsd);
    const requests = countOrNull(item.monthRequests);
    if (provider !== null && usd !== null && requests !== null) {
      providers.push({ provider, monthUsd: usd, monthRequests: requests });
    }
  }
  const todayUsd = usdOrNull(value.todayUsd);
  return todayUsd === null
    ? { last24hUsd, monthUsd, monthRequests, providers }
    : { last24hUsd, monthUsd, monthRequests, providers, todayUsd };
}

/**
 * Strict inventory mode parsing, mirroring parseUnitMode in v2-private-units.ts:
 * - missing (older collector), null, empty or exact "public" -> 'public'
 * - exact "private" -> 'private'
 * - anything else (case variants, typos, non-strings) -> 'invalid', never 'public'
 */
export function parseInventoryUnitMode(value: unknown): InventoryUnitMode {
  if (value === undefined || value === null) return 'public';
  if (typeof value !== 'string') return 'invalid';
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'public') return 'public';
  if (trimmed === 'private') return 'private';
  return 'invalid';
}

/** A unit, or null when its name or role is not usable (the unit is then dropped). */
function parseUnit(value: unknown): InventoryUnit | null {
  if (!isRecord(value)) return null;
  const name = matchString(value.name, UNIT_NAME_RE);
  const role = oneOf<UnitRole>(value.role, ROLES);
  if (name === null || role === null) return null;
  return {
    name,
    role,
    profile: matchString(value.profile, LABEL_RE),
    appPort: portOrNull(value.appPort),
    hostname: matchString(typeof value.hostname === 'string' ? value.hostname.toLowerCase() : null, HOSTNAME_RE),
    branch: matchString(value.branch, BRANCH_RE),
    commit: matchString(value.commit, TOKEN_RE),
    status: oneOf<UnitStatus>(value.status, STATUSES) ?? 'unknown',
    worktree: typeof value.worktree === 'string' && value.worktree.length <= 1024
      && value.worktree.startsWith('/') && !/[\x00-\x1f\x7f]/.test(value.worktree)
      ? value.worktree
      : null,
    containers: parseContainers(value.containers),
    lastBackup: parseBackup(value.lastBackup),
    probe: parseProbe(value.probe),
    spend: parseSpend(value.spend),
    mode: parseInventoryUnitMode(value.mode),
  };
}

/** Parse and validate inventory text. Pure: no file or network access. */
export function parseUnitsInventory(text: string): UnitsInventoryParseResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!isRecord(data) || data.schemaVersion !== SCHEMA_VERSION || !Array.isArray(data.units)) {
    return { ok: false, reason: 'invalid_schema' };
  }
  const generatedAt = isoOrNull(data.generatedAt);
  if (generatedAt === null) return { ok: false, reason: 'invalid_schema' };

  const units: InventoryUnit[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const raw of data.units) {
    const unit = units.length < MAX_UNITS ? parseUnit(raw) : null;
    if (unit === null || seen.has(unit.name)) {
      dropped += 1;
      continue;
    }
    seen.add(unit.name);
    units.push(unit);
  }

  return {
    ok: true,
    inventory: {
      schemaVersion: SCHEMA_VERSION,
      server: matchString(data.server, SERVER_NAME_RE),
      generatedAt,
      units,
      droppedUnits: dropped,
    },
  };
}

/** The Units view is off unless ALLERAC_UNITS_VIEW_ENABLED is exactly "true". */
export function isUnitsViewEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_UNITS_VIEW_ENABLED === 'true';
}

/** `<dir>/units-inventory.json`; dir is ALLERAC_UNITS_INVENTORY_DIR or the default mount point. */
export function unitsInventoryPath(env: Record<string, string | undefined> = process.env): string {
  const dir = env.ALLERAC_UNITS_INVENTORY_DIR?.trim() || DEFAULT_UNITS_INVENTORY_DIR;
  return path.join(dir, UNITS_INVENTORY_FILE);
}

async function readCapped(file: string): Promise<
  { ok: true; text: string } | { ok: false; reason: 'not_found' | 'unreadable' | 'too_large' }
> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'not_found' : 'unreadable' };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, reason: 'unreadable' };
    if (stat.size > MAX_INVENTORY_BYTES) return { ok: false, reason: 'too_large' };
    // Read at most the cap plus one byte, so a file that grows after stat is still bounded.
    const buffer = Buffer.alloc(MAX_INVENTORY_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > MAX_INVENTORY_BYTES) return { ok: false, reason: 'too_large' };
    return { ok: true, text: buffer.subarray(0, total).toString('utf8') };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Read the inventory fresh on every call (the host replaces the file by rename,
 * so nothing is cached) and validate it. Never throws.
 */
export async function readUnitsInventory(
  options: { dir?: string; env?: Record<string, string | undefined> } = {},
): Promise<UnitsInventoryResult> {
  const file = options.dir
    ? path.join(options.dir, UNITS_INVENTORY_FILE)
    : unitsInventoryPath(options.env);
  const read = await readCapped(file);
  if (!read.ok) return { available: false, path: file, reason: read.reason };
  const parsed = parseUnitsInventory(read.text);
  if (!parsed.ok) return { available: false, path: file, reason: parsed.reason };
  return { available: true, path: file, inventory: parsed.inventory };
}

/** Milliseconds between generatedAt and now (never negative); null if generatedAt is not a date. */
export function snapshotAgeMs(generatedAt: string, now: Date = new Date()): number | null {
  const t = Date.parse(generatedAt);
  if (Number.isNaN(t)) return null;
  return Math.max(0, now.getTime() - t);
}

/**
 * Display name of this server: ALLERAC_SERVER_NAME when it is a plain name,
 * otherwise the name the collector recorded, otherwise null.
 */
export function serverDisplayName(
  inventoryServer: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const fromEnv = env.ALLERAC_SERVER_NAME?.trim();
  if (fromEnv && SERVER_NAME_RE.test(fromEnv)) return fromEnv;
  return matchString(inventoryServer, SERVER_NAME_RE);
}
