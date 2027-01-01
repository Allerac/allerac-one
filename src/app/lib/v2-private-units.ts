import { ForbiddenError, UnauthorizedError } from '@/app/lib/auth-errors';

export type UnitMode = 'public' | 'private';

export const PRIVATE_SESSION_IDLE_MS = 12 * 60 * 60 * 1000; // 12 hours
export const PRIVATE_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const PRIVATE_SESSION_TOUCH_INTERVAL_MS = 60 * 1000; // update last_seen_at at most once per minute

/**
 * Strict parser for ALLERAC_UNIT_MODE.
 * - Unset, empty, or exact "public" -> 'public'
 * - Exact "private" -> 'private'
 * - Anything else (including case variants or typos) -> throws configuration error.
 */
export function parseUnitMode(
  env: Record<string, string | undefined> = process.env,
): UnitMode {
  const raw = env.ALLERAC_UNIT_MODE;
  if (raw === undefined) return 'public';
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'public') return 'public';
  if (trimmed === 'private') return 'private';
  throw new Error(
    `Invalid ALLERAC_UNIT_MODE "${raw}": must be "public", "private", or unset`,
  );
}

/** Whether the V2 private-units feature flag is enabled (requires exact "true"). */
export function isPrivateUnitsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.ALLERAC_V2_PRIVATE_UNITS_ENABLED === 'true';
}

/**
 * Returns true when this Unit is actively running in Private Unit mode
 * (ALLERAC_UNIT_MODE=private and ALLERAC_V2_PRIVATE_UNITS_ENABLED=true).
 */
export function isPrivateUnit(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.ALLERAC_UNIT_MODE?.trim();
  return raw === 'private' && isPrivateUnitsEnabled(env);
}

/**
 * Runtime fail-closed predicate: returns true if ALLERAC_UNIT_MODE is set to
 * "private" (even when the V2 flag is off) OR set to any unrecognized value.
 * Only unset/empty or exact "public" returns false.
 */
export function isPrivateOrMisconfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.ALLERAC_UNIT_MODE;
  if (raw === undefined) return false;
  const trimmed = raw.trim();
  return trimmed !== '' && trimmed !== 'public';
}

/**
 * Startup validation (called from runtime-config / instrumentation.ts).
 * Throws if ALLERAC_UNIT_MODE has an invalid value, or if ALLERAC_UNIT_MODE=private
 * is set without ALLERAC_V2_PRIVATE_UNITS_ENABLED=true.
 */
export function assertPrivateUnitConfig(
  env: Record<string, string | undefined> = process.env,
): void {
  const mode = parseUnitMode(env);
  if (mode === 'private' && !isPrivateUnitsEnabled(env)) {
    throw new Error(
      'ALLERAC_UNIT_MODE=private requires ALLERAC_V2_PRIVATE_UNITS_ENABLED=true',
    );
  }
}

/**
 * Throws UnauthorizedError (401) if Bearer/API-key auth is attempted on a
 * private or misconfigured Unit.
 */
export function assertPrivateUnitAllowsApiKeys(
  env: Record<string, string | undefined> = process.env,
): void {
  if (isPrivateOrMisconfigured(env)) {
    throw new UnauthorizedError('API key authentication is disabled in private mode');
  }
}

/**
 * Throws ForbiddenError (403) when a blocked action or legacy surface is
 * invoked on a private or misconfigured Unit.
 */
export function assertNotPrivateUnit(
  message = 'Not available in private mode',
  env: Record<string, string | undefined> = process.env,
): void {
  if (isPrivateOrMisconfigured(env)) {
    throw new ForbiddenError(message);
  }
}

/**
 * Route guard returning a JSON error Response when the Unit is private or
 * misconfigured, or null when public.
 */
export function privateUnitBlockedResponse(
  status: 401 | 403 | 404 = 403,
  message?: string,
  env: Record<string, string | undefined> = process.env,
): Response | null {
  if (!isPrivateOrMisconfigured(env)) return null;
  const defaultMsg =
    status === 401
      ? 'Unauthorized'
      : status === 404
        ? 'Not found'
        : 'Forbidden';
  return Response.json({ error: message ?? defaultMsg }, { status });
}

/**
 * Whether forwarded host/proto headers may be trusted, following the same
 * ALLERAC_TRUSTED_PROXY convention as client IP extraction: only
 * "cloudflare", "reverse-proxy" or "proxy" enable trust.
 */
function trustsForwardedHeaders(env: Record<string, string | undefined>): boolean {
  const value = (env.ALLERAC_TRUSTED_PROXY ?? '').trim().toLowerCase();
  return value === 'cloudflare' || value === 'reverse-proxy' || value === 'proxy';
}

/**
 * Validates Origin and Sec-Fetch-Site headers for mutating private-mode
 * endpoints (CSRF protection).
 *
 * - Requests carrying neither Origin nor Sec-Fetch-Site are rejected.
 * - Without Origin, only Sec-Fetch-Site: same-origin is accepted.
 * - x-forwarded-host / x-forwarded-proto are only trusted behind a configured
 *   trusted proxy; otherwise the expected origin comes from Host / request.url.
 */
export function isSameOriginRequest(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase().trim();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }

  const origin = request.headers.get('origin')?.trim();
  if (!origin) {
    return fetchSite === 'same-origin';
  }
  if (origin.toLowerCase() === 'null') return false;

  const allowedOrigins = new Set<string>();
  try {
    allowedOrigins.add(new URL(request.url).origin);
  } catch {
    // ignore malformed URL
  }

  const trustForwarded = trustsForwardedHeaders(env);
  const forwardedHost = trustForwarded
    ? request.headers.get('x-forwarded-host')?.split(',')[0]?.trim()
    : undefined;
  const host = forwardedHost || request.headers.get('host')?.trim();
  const forwardedProto = trustForwarded
    ? request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
    : undefined;
  if (host) {
    if (forwardedProto) {
      allowedOrigins.add(`${forwardedProto}://${host}`);
    } else {
      allowedOrigins.add(`https://${host}`);
      allowedOrigins.add(`http://${host}`);
    }
  }

  for (const configured of [env.APP_URL, env.NEXT_PUBLIC_APP_URL]) {
    if (configured) {
      try {
        allowedOrigins.add(new URL(configured).origin);
      } catch {
        // ignore invalid configured URL
      }
    }
  }

  return allowedOrigins.has(origin);
}

export function rejectCrossOriginRequest(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): Response | null {
  if (!isSameOriginRequest(request, env)) {
    return Response.json({ error: 'Cross-origin request rejected' }, { status: 403 });
  }
  return null;
}
