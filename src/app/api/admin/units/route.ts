/**
 * GET /api/admin/units: the Units on this server, for the UNITS tab in Monitor.
 *
 * Admin-only and session-only, and hidden (404) unless ALLERAC_UNITS_VIEW_ENABLED
 * is exactly "true". Everything comes from the inventory file written on the host
 * by scripts/units/units-inventory.sh and from this app's own build info: the
 * route never fetches anything over the network and never writes.
 */
import { readBuildInfo } from '@/app/lib/build-info';
import { requireCurrentAdmin } from '@/app/lib/auth-session';
import { PUBLIC_DOMAINS } from '@/app/services/chat/public-domains';
import {
  isUnitsViewEnabled,
  readUnitsInventory,
  serverDisplayName,
  snapshotAgeMs,
  type InventoryUnit,
  type UnitBackup,
  type UnitContainer,
  type UnitRole,
  type UnitSpend,
  type UnitStatus,
  type UnitsInventoryUnavailableReason,
} from '@/app/lib/units-inventory';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

export type UnitReachability = 'online' | 'offline' | 'unknown';

export interface UnitVersion {
  release: string | null;
  commit: string | null;
  builtAt: string | null;
}

export interface UnitContainersSummary {
  running: number;
  total: number;
  unhealthy: number;
  items: UnitContainer[];
}

export interface UnitsApiUnit {
  name: string;
  role: UnitRole;
  profile: string | null;
  appPort: number | null;
  hostname: string | null;
  branch: string | null;
  /** Git commit of the worktree in the snapshot. */
  commit: string | null;
  status: UnitStatus;
  version: UnitVersion;
  reachability: UnitReachability;
  /** null when there is no snapshot for this row. */
  containers: UnitContainersSummary | null;
  lastBackup: UnitBackup | null;
  /** LLM spend from the snapshot; null when there is none for this row. */
  spend: UnitSpend | null;
}

export interface UnitsApiData {
  server: string | null;
  /** When this response was built. */
  generatedAt: string;
  /** When the host collector wrote the inventory; null without a usable inventory. */
  snapshotAt: string | null;
  snapshotAgeMs: number | null;
  inventory: { available: true; droppedUnits: number } | { available: false; reason: UnitsInventoryUnavailableReason };
  units: UnitsApiUnit[];
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const LABEL_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function notFound(): Response {
  return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404, headers: NO_STORE });
}

function summarize(items: UnitContainer[]): UnitContainersSummary {
  return {
    running: items.filter((c) => c.state === 'running').length,
    total: items.length,
    unhealthy: items.filter((c) => c.health === 'unhealthy').length,
    items: items.map((c) => ({ service: c.service, state: c.state, health: c.health })),
  };
}

function reachabilityOf(unit: InventoryUnit): UnitReachability {
  return unit.probe.reachable ? 'online' : 'offline';
}

/** Version of this app from its own build-info.json; placeholder values become null. */
async function mainVersion(): Promise<UnitVersion> {
  const info = await readBuildInfo();
  const clean = (v: string) => (v && v !== 'unknown' ? v : null);
  return { release: clean(info.release), commit: clean(info.commit), builtAt: clean(info.date) };
}

function fromInventory(unit: InventoryUnit): UnitsApiUnit {
  return {
    name: unit.name,
    role: unit.role,
    profile: unit.profile,
    appPort: unit.appPort,
    hostname: unit.hostname,
    branch: unit.branch,
    commit: unit.commit,
    status: unit.status,
    version: { release: unit.probe.release, commit: unit.probe.commit, builtAt: unit.probe.builtAt },
    reachability: reachabilityOf(unit),
    containers: summarize(unit.containers),
    lastBackup: unit.lastBackup ? { ...unit.lastBackup } : null,
    spend: unit.spend
      ? { ...unit.spend, providers: unit.spend.providers.map((p) => ({ ...p })) }
      : null,
  };
}

/** The main installation when the inventory has no row for it. */
function mainFromBuildInfo(version: UnitVersion, env: Record<string, string | undefined>): UnitsApiUnit {
  const unitName = env.ALLERAC_UNIT?.trim() ?? '';
  const profile = env.ALLERAC_PROFILE?.trim() ?? '';
  const port = Number(env.APP_PORT);
  return {
    name: NAME_RE.test(unitName) ? unitName : 'allerac',
    role: 'main',
    profile: LABEL_RE.test(profile) ? profile : null,
    appPort: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null,
    hostname: null,
    branch: null,
    commit: null,
    status: 'unknown',
    version,
    reachability: 'unknown',
    containers: null,
    lastBackup: null,
    spend: null,
  };
}

function byPort(a: UnitsApiUnit, b: UnitsApiUnit): number {
  const pa = a.appPort ?? Number.POSITIVE_INFINITY;
  const pb = b.appPort ?? Number.POSITIVE_INFINITY;
  return pa - pb || a.name.localeCompare(b.name);
}

export async function GET(request: Request): Promise<Response> {
  // Off by default: the endpoint does not exist for anyone until it is enabled.
  if (!isUnitsViewEnabled()) return notFound();

  try {
    await requireCurrentAdmin();
  } catch {
    // No session, a non-admin session, or anything else: the same plain 404, so
    // the endpoint is not advertised. API keys are never accepted: only the
    // session cookie is read.
    return notFound();
  }
  // Same rule as the Control Tower guard: never inside a public domain.
  const domain = new URL(request.url).searchParams.get('domain');
  if (domain && PUBLIC_DOMAINS.includes(domain.toLowerCase())) return notFound();

  try {
    const now = new Date();
    const env = process.env;
    const result = await readUnitsInventory();
    const version = await mainVersion();
    const units: UnitsApiUnit[] = [];

    let snapshotAt: string | null = null;
    let inventory: UnitsApiData['inventory'];
    let inventoryServer: string | null = null;

    if (result.available) {
      const inv = result.inventory;
      snapshotAt = inv.generatedAt;
      inventoryServer = inv.server;
      inventory = { available: true, droppedUnits: inv.droppedUnits };
      const mains = inv.units.filter((u) => u.role === 'main');
      const others = inv.units.filter((u) => u.role !== 'main');
      for (const m of mains) {
        // This app is the main installation: its own build info is the version.
        units.push({ ...fromInventory(m), version });
      }
      if (mains.length === 0) units.push(mainFromBuildInfo(version, env));
      for (const u of others) units.push(fromInventory(u));
    } else {
      inventory = { available: false, reason: result.reason };
      units.push(mainFromBuildInfo(version, env));
    }

    const mains = units.filter((u) => u.role === 'main').sort(byPort);
    const rest = units.filter((u) => u.role !== 'main').sort(byPort);

    const data: UnitsApiData = {
      server: serverDisplayName(inventoryServer, env),
      generatedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      snapshotAt,
      snapshotAgeMs: snapshotAt ? snapshotAgeMs(snapshotAt, now) : null,
      inventory,
      units: [...mains, ...rest],
    };
    return Response.json({ data }, { headers: NO_STORE });
  } catch (error) {
    console.error('[Units] GET /api/admin/units failed:', error instanceof Error ? error.name : 'error');
    return Response.json({ error: { code: 'internal_error', message: 'Internal error' } }, { status: 500, headers: NO_STORE });
  }
}
