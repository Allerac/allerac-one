/**
 * Configuration and constants for the V2.1 Control Plane Bridge.
 *
 * The bridge is strictly opt-in: off unless ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED
 * is exactly "true". When off, no internal listener is started and all pages
 * keep their existing local-database behavior.
 */

export const DEFAULT_CONTROL_PLANE_BRIDGE_PORT = 8090;
export const DEFAULT_CONTROL_PLANE_BRIDGE_HOST = '0.0.0.0';
export const DEFAULT_CONTROL_PLANE_KEYRING_DIR = '/app/control-plane';

/** Max request body size for JSON bridge endpoints (1 MiB). */
export const BRIDGE_JSON_MAX_BYTES = 1 * 1024 * 1024;
/** Max request body size reserved for Batch 3 knowledge uploads (22 MiB). */
export const BRIDGE_KNOWLEDGE_MAX_BYTES = 22 * 1024 * 1024;
/** Max response size accepted by the Control Plane client (2 MiB). */
export const BRIDGE_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

export const BRIDGE_CLIENT_TIMEOUT_MS = 5_000;
/** Bounded timeout for remote Test inference turns (Batch 2). */
export const BRIDGE_TEST_TIMEOUT_MS = 45_000;
export const BRIDGE_SERVER_HEADERS_TIMEOUT_MS = 10_000;
export const BRIDGE_SERVER_REQUEST_TIMEOUT_MS = 15_000;
export const BRIDGE_SERVER_KEEPALIVE_TIMEOUT_MS = 5_000;

export const DOMAIN_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const BRIDGE_HOSTNAME_RE = /^[a-z0-9][a-z0-9.-]{0,126}$/;
export const BRIDGE_ADMIN_REF_RE = /^[A-Za-z0-9@._:+-]{1,120}$/;

/**
 * Proxy headers that must never appear on internal bridge traffic.
 * Any request carrying one of these headers (or any cf-* header) is rejected
 * with 403 as defense in depth.
 */
export const FORBIDDEN_PROXY_HEADERS = [
  'cf-connecting-ip',
  'cf-ray',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'forwarded',
] as const;

export function isControlPlaneBridgeEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED === 'true';
}

export function controlPlaneBridgePort(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.ALLERAC_CONTROL_PLANE_BRIDGE_PORT?.trim();
  if (!raw) return DEFAULT_CONTROL_PLANE_BRIDGE_PORT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return DEFAULT_CONTROL_PLANE_BRIDGE_PORT;
  }
  return parsed;
}

export function controlPlaneBridgeHost(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = env.ALLERAC_CONTROL_PLANE_BRIDGE_HOST?.trim();
  return raw || DEFAULT_CONTROL_PLANE_BRIDGE_HOST;
}

export function controlPlaneKeyringDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = env.ALLERAC_CONTROL_PLANE_KEYRING_DIR?.trim();
  return raw || DEFAULT_CONTROL_PLANE_KEYRING_DIR;
}

export function sanitizeBridgeAdminRef(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const prefixed = trimmed.startsWith('control-plane:') ? trimmed : `control-plane:${trimmed}`;
  return BRIDGE_ADMIN_REF_RE.test(prefixed) ? prefixed : null;
}
