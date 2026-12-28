/**
 * Control Plane (one.allerac.ai) dispatch helpers for the V2.1 Bridge, Batch 2.
 *
 * Decides whether an /agents/<unit> tab or an admin API call targets a remote
 * Unit (an inventory row with role === 'unit') and, if so, which remote state
 * applies: live public, private, unenrolled, or unreachable.
 *
 * Invariants:
 * - When ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED is not "true", every target is
 *   'local' and callers keep their existing local-database behavior.
 * - Remote Units never fall back to this installation's local database.
 * - The inventory mode is only a hint: a Unit that answers 403 to a content
 *   request is treated as private (the stricter of the two wins).
 */

import { isControlPlaneBridgeEnabled } from '@/app/lib/control-plane-bridge-config';
import {
  type BridgeErrorKind,
  fetchUnitBridgeHealth,
} from '@/app/lib/control-plane-bridge-client';
import { getControlPlaneUnitCredential } from '@/app/lib/control-plane-keyring';
import {
  type InventoryUnitMode,
  UNIT_NAME_RE,
  readUnitsInventory,
} from '@/app/lib/units-inventory';
import { writeControlPlaneAudit } from '@/app/lib/v1-control-plane';

export type RemoteBridgeAccess =
  | { kind: 'local' }
  | {
    kind: 'remote';
    unit: string;
    mode: InventoryUnitMode;
    state: 'live' | 'private' | 'unenrolled' | 'unreachable';
    hostname: string | null;
    message: string;
  };

export const PRIVATE_MONITOR_MESSAGE =
  'Private Unit: Monitor conversation logs and traces are visible only to its members and are never exposed to the Control Plane.';
export const PRIVATE_TEST_MESSAGE =
  'Private Units cannot be tested remotely from the Control Plane.';
export const PRIVATE_CONFIGURE_MESSAGE =
  'Private Units are strictly read-only on the Control Plane Bridge. Configure this Unit directly on its own admin UI.';
export const PRIVATE_KNOWLEDGE_MESSAGE =
  'Private Units keep their knowledge strictly private and read-only on the Control Plane Bridge. Manage knowledge directly on the Unit.';
export const PRIVATE_PUBLISH_MESSAGE =
  'Private Units are strictly read-only on the Control Plane Bridge. Publish releases and manage settings directly on the Unit.';
export const PRIVATE_PAUSE_MESSAGE =
  'Private Units are strictly read-only on the Control Plane Bridge. Pause or resume directly on the Unit.';

export function unenrolledMessage(unit: string): string {
  return `Unit "${unit}" is not enrolled in the Control Plane Bridge yet (Control Plane Bridge not connected). Nothing is read from or written to this installation's local database.`;
}

export function unreachableMessage(unit: string, detail?: string): string {
  return `Unit "${unit}" is currently unreachable over the Control Plane Bridge${detail ? ` (${detail})` : ''}. Nothing is read from or written to this installation's local database.`;
}

/**
 * True when `unit` names this installation itself: ALLERAC_UNIT_NAME or
 * ALLERAC_UNIT (if set), 'allerac' or 'main', compared case-insensitively
 * after trimming.
 */
export function isLocalInstallationSlug(
  unit: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const slug = unit.trim().toLowerCase();
  const ownUnit = env.ALLERAC_UNIT?.trim().toLowerCase();
  const ownUnitName = env.ALLERAC_UNIT_NAME?.trim().toLowerCase();
  return (
    slug === 'allerac'
    || slug === 'main'
    || (!!ownUnit && slug === ownUnit)
    || (!!ownUnitName && slug === ownUnitName)
  );
}

/**
 * Resolves the remote bridge access for a unit/domain slug without contacting
 * the Unit. Enrollment is decided from the Control Plane keyring (read token).
 */
export async function resolveRemoteBridgeAccess(unit: string): Promise<RemoteBridgeAccess> {
  if (!isControlPlaneBridgeEnabled()) return { kind: 'local' };
  if (!UNIT_NAME_RE.test(unit)) return { kind: 'local' };
  const inv = await readUnitsInventory();
  if (!inv.available) {
    // Fail closed: without the inventory we cannot tell a remote Unit from a
    // local agent, so only this installation's own slug stays local.
    if (isLocalInstallationSlug(unit)) return { kind: 'local' };
    return {
      kind: 'remote',
      unit,
      mode: 'public',
      state: 'unreachable',
      hostname: null,
      message: unreachableMessage(unit, 'Units inventory unavailable'),
    };
  }
  const row = inv.inventory.units.find((u) => u.name === unit && u.role === 'unit');
  if (!row) return { kind: 'local' };

  const mode: InventoryUnitMode = row.mode ?? 'public';
  const hostname = row.hostname ?? null;
  if (mode !== 'public') {
    return {
      kind: 'remote',
      unit,
      mode,
      state: 'private',
      hostname,
      message: PRIVATE_MONITOR_MESSAGE,
    };
  }

  const cred = await getControlPlaneUnitCredential(unit);
  if (!cred?.readToken) {
    return { kind: 'remote', unit, mode, state: 'unenrolled', hostname, message: unenrolledMessage(unit) };
  }
  return { kind: 'remote', unit, mode, state: 'live', hostname, message: '' };
}

/**
 * Like resolveRemoteBridgeAccess, but also probes the Unit health endpoint so
 * pages can show "Unit unreachable" before rendering a remote tab.
 */
export async function probeRemoteBridgeAccess(unit: string, adminIdentity: string): Promise<RemoteBridgeAccess> {
  const access = await resolveRemoteBridgeAccess(unit);
  if (access.kind !== 'remote' || access.state !== 'live') return access;
  const health = await fetchUnitBridgeHealth(unit, adminIdentity);
  if (health.ok) {
    if (health.data.mode === 'private') {
      return { ...access, mode: 'private', state: 'private', message: PRIVATE_MONITOR_MESSAGE };
    }
    return access;
  }
  if (health.kind === 'unenrolled') {
    return { ...access, state: 'unenrolled', message: unenrolledMessage(unit) };
  }
  return { ...access, state: 'unreachable', message: unreachableMessage(unit, health.message) };
}

export interface RemoteFailureResponse {
  status: number;
  code: string;
  message: string;
}

/** Maps a failed bridge call on a remote Unit to the HTTP response returned to the browser. */
export function remoteFailureResponse(
  unit: string,
  kind: BridgeErrorKind,
  detail: string,
  status?: number,
  options?: { privateMessage?: string; notFoundMessage?: string; code?: string },
): RemoteFailureResponse {
  switch (kind) {
    case 'unenrolled':
    case 'disabled':
      return { status: 409, code: 'bridge_not_connected', message: unenrolledMessage(unit) };
    case 'forbidden':
      return { status: 403, code: 'private_unit', message: options?.privateMessage ?? PRIVATE_MONITOR_MESSAGE };
    case 'not_found':
      return { status: 404, code: 'not_found', message: options?.notFoundMessage ?? 'Resource not found' };
    case 'conflict':
      return { status: 409, code: options?.code ?? 'conflict', message: detail };
    case 'unavailable':
      return { status: 503, code: options?.code ?? 'service_unavailable', message: detail };
    case 'invalid_request':
      return {
        status: status && status >= 400 && status < 500 ? status : 400,
        code: options?.code ?? 'bridge_rejected',
        message: detail,
      };
    case 'unauthorized':
      return { status: 502, code: 'bridge_unauthorized', message: unreachableMessage(unit, 'bridge authentication failed') };
    default:
      return { status: 502, code: 'unit_unreachable', message: unreachableMessage(unit, detail) };
  }
}

/** Records a Control Plane side audit row for a remote Monitor/Test action. Best effort. */
export async function auditControlPlaneRemoteCall(entry: {
  adminRef: string | null;
  scope: 'bridge:read' | 'bridge:write';
  operation: string;
  target: string;
  outcome: 'ok' | 'denied' | 'error';
  httpStatus: number;
}): Promise<void> {
  await writeControlPlaneAudit({
    principalId: null,
    keyId: null,
    adminRef: entry.adminRef,
    scope: entry.scope,
    operation: entry.operation,
    target: entry.target,
    outcome: entry.outcome,
    httpStatus: entry.httpStatus,
    requestId: null,
  });
}
