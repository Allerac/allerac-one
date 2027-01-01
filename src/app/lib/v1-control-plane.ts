import { AsyncLocalStorage } from 'async_hooks';
/**
 * V1 control-plane principal kind and management scopes (decision D2).
 *
 * Off unless ALLERAC_V1_CONTROL_PLANE_ENABLED is exactly "true". When off,
 * manage:* scopes are unknown, so no key can hold or use them, and every
 * existing key behaves exactly as before.
 *
 * When on:
 * - A service principal with kind "control-plane" (main managing this Unit)
 *   may hold only manage:* scopes.
 * - Peer principals and human keys never get manage:* scopes, at key
 *   creation or at request time.
 * - Management calls are written to control_plane_audit_log (migration 167).
 */


export const CONTROL_PLANE_KIND = 'control-plane';

export const MANAGE_SCOPES = [
  'manage:draft',
  'manage:publish',
  'manage:rollback',
  'manage:pause',
  'manage:keys',
  'manage:logs',
  'manage:status',
] as const;

export type ManageScope = (typeof MANAGE_SCOPES)[number];

const MANAGE: ReadonlySet<string> = new Set(MANAGE_SCOPES);

export function isControlPlaneEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_CONTROL_PLANE_ENABLED === 'true';
}

export function isManageScope(scope: unknown): scope is ManageScope {
  return typeof scope === 'string' && MANAGE.has(scope);
}

/** True when the scope is a management scope and the control-plane flag is on. */
export function isEnabledManageScope(scope: unknown): boolean {
  return isControlPlaneEnabled() && isManageScope(scope);
}

export function isControlPlaneKind(kind: unknown): boolean {
  return kind === CONTROL_PLANE_KIND;
}

import pool from '@/app/clients/db';
import { isControlPlaneBridgeEnabled } from '@/app/lib/control-plane-bridge-config';

export interface ControlPlaneAuditEntry {
  principalId: string | null;
  keyId: string | null;
  /** The signed-in admin on main, when main names one in X-Allerac-Admin. */
  adminRef: string | null;
  scope: string;
  operation: string;
  target?: string | null;
  outcome: 'ok' | 'denied' | 'error';
  httpStatus: number;
  requestId?: string | null;
}

/** Writes one management audit row. Best effort: never throws. */
export async function writeControlPlaneAudit(entry: ControlPlaneAuditEntry): Promise<void> {
  if (!isControlPlaneEnabled() && !isControlPlaneBridgeEnabled()) return;
  try {
    await pool.query(
      `INSERT INTO control_plane_audit_log
         (principal_id, key_id, admin_ref, scope, operation, target, outcome, http_status, request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        entry.principalId,
        entry.keyId,
        entry.adminRef,
        entry.scope,
        entry.operation,
        entry.target ?? null,
        entry.outcome,
        entry.httpStatus,
        entry.requestId ?? null,
      ],
    );
  } catch (error) {
    console.error('[v1-control-plane] Could not write the management audit row:', error);
  }
}

/** Reads a short admin reference sent by main; anything unusual is dropped. */
export function adminRefFromRequest(request: Request): string | null {
  const value = request.headers.get('x-allerac-admin')?.trim();
  return value && /^[A-Za-z0-9@._:+-]{1,120}$/.test(value) ? value : null;
}

/** Key id of the control-plane key that authenticated the current management request. */
const keyStorage = new AsyncLocalStorage<{ keyId: string | null }>();

export function runWithControlPlaneKey<T>(fn: () => Promise<T>): Promise<T> {
  if (!isControlPlaneEnabled()) return fn();
  return keyStorage.run({ keyId: null }, fn);
}

/** Called by API key validation once a key is authenticated. No-op outside a management request. */
export function noteControlPlaneKey(keyId: string): void {
  const store = keyStorage.getStore();
  if (store) store.keyId = keyId;
}

export function currentControlPlaneKeyId(): string | null {
  return keyStorage.getStore()?.keyId ?? null;
}
