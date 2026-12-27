/**
 * Read-only data for the V1 admin desktop and taskbar, built from the Units
 * inventory snapshot written on the host (see units-inventory.ts). Nothing here
 * writes, queries another Unit or reaches the network.
 */
import { isBudgetFallbackEnabled } from '@/app/lib/v1-budget';
import { isSystemAppsEnabled } from '@/app/lib/v1-system-apps';
import { isV1NewUnitEnabled } from '@/app/lib/v1-ui';
import { isPrivateUnit } from '@/app/lib/v2-private-units';
import {
  readUnitsInventory,
  serverDisplayName,
  snapshotAgeMs,
  type UnitRole,
  type UnitStatus,
  type UnitsInventoryUnavailableReason,
} from '@/app/lib/units-inventory';

export interface V1Agent {
  name: string;
  role: UnitRole;
  profile: string | null;
  hostname: string | null;
  status: UnitStatus;
  reachable: boolean;
  monthUsd: number | null;
  last24hUsd: number | null;
  /** Calendar-day spend in the server time zone; null when the snapshot lacks it. */
  todayUsd?: number | null;
}

export interface V1DesktopData {
  server: string | null;
  snapshotAt: string | null;
  snapshotAgeMs: number | null;
  inventory: { available: true; droppedUnits: number } | { available: false; reason: UnitsInventoryUnavailableReason };
  agents: V1Agent[];
  /** The main installation row, when the snapshot has one. */
  main: V1Agent | null;
  /** Sum of last-24h spend across all Units in the snapshot; null when unknown. */
  last24hUsd: number | null;
  /** Sum of calendar-day spend (server time zone) when the budget flag is on and every snapshot has it; otherwise null. */
  todayUsd?: number | null;
  /** Units that are not running or not reachable in the snapshot. */
  alerts: Array<{ unit: string; reason: string }>;
  /** True when ALLERAC_V1_SYSTEM_APPS_ENABLED is "true". */
  systemAppsEnabled?: boolean;
  /** True when ALLERAC_V1_NEW_UNIT_ENABLED is "true". */
  newUnitEnabled?: boolean;
  /** True when this Unit is running in V2 Private Unit mode. */
  privateMode?: boolean;
}

export async function loadV1DesktopData(
  options: { dir?: string; env?: Record<string, string | undefined>; now?: Date } = {},
): Promise<V1DesktopData> {
  const env = options.env ?? process.env;
  const result = await readUnitsInventory({ dir: options.dir, env });
  if (!result.available) {
    return {
      server: serverDisplayName(null, env),
      snapshotAt: null,
      snapshotAgeMs: null,
      inventory: { available: false, reason: result.reason },
      agents: [],
      main: null,
      last24hUsd: null,
      todayUsd: null,
      alerts: [],
      systemAppsEnabled: isSystemAppsEnabled(env),
      newUnitEnabled: isV1NewUnitEnabled(env),
    };
  }

  const { inventory } = result;
  const all: V1Agent[] = inventory.units.map((unit) => ({
    name: unit.name,
    role: unit.role,
    profile: unit.profile,
    hostname: unit.hostname,
    status: unit.status,
    reachable: unit.probe.reachable,
    monthUsd: unit.spend ? unit.spend.monthUsd : null,
    last24hUsd: unit.spend ? unit.spend.last24hUsd : null,
    todayUsd: unit.spend && unit.spend.todayUsd !== undefined ? unit.spend.todayUsd : null,
  }));

  const agents = all.filter((a) => a.role === 'unit');
  const main = all.find((a) => a.role === 'main') ?? null;
  const withSpend = all.filter((a) => a.last24hUsd !== null);
  const alerts: V1DesktopData['alerts'] = [];
  for (const agent of all) {
    if (agent.status !== 'running') alerts.push({ unit: agent.name, reason: `status ${agent.status}` });
    else if (!agent.reachable) alerts.push({ unit: agent.name, reason: 'not reachable' });
  }

  return {
    server: serverDisplayName(inventory.server, env),
    snapshotAt: inventory.generatedAt,
    snapshotAgeMs: snapshotAgeMs(inventory.generatedAt, options.now),
    inventory: { available: true, droppedUnits: inventory.droppedUnits },
    agents,
    main,
    last24hUsd: withSpend.length ? withSpend.reduce((sum, a) => sum + (a.last24hUsd ?? 0), 0) : null,
    todayUsd: isBudgetFallbackEnabled(env) && all.length > 0 && all.every((a) => a.todayUsd !== null)
      ? all.reduce((sum, a) => sum + (a.todayUsd ?? 0), 0)
      : null,
    alerts,
    systemAppsEnabled: isSystemAppsEnabled(env),
    newUnitEnabled: isV1NewUnitEnabled(env),
    privateMode: isPrivateUnit(env),
  };
}
