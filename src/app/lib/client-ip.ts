const MAX_CLIENT_IP_LENGTH = 128;

export type TrustedProxyMode = 'none' | 'cloudflare' | 'reverse-proxy';

/**
 * Reads ALLERAC_TRUSTED_PROXY and returns which proxy, if any, sits in front of
 * the app. Unknown or empty values fall back to 'none'.
 */
export function getTrustedProxyMode(): TrustedProxyMode {
  const value = (process.env.ALLERAC_TRUSTED_PROXY ?? '').trim().toLowerCase();
  if (value === 'cloudflare') return 'cloudflare';
  if (value === 'reverse-proxy' || value === 'proxy') return 'reverse-proxy';
  return 'none';
}

function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_CLIENT_IP_LENGTH);
}

/** Returns the rightmost non-empty entry of an X-Forwarded-For header. */
function rightmostForwardedFor(header: string | null): string | null {
  if (!header) return null;
  const parts = header.split(',');
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const candidate = normalizeIp(parts[i]);
    if (candidate) return candidate;
  }
  return null;
}

/**
 * Returns the client IP used for per-IP rate limiting, or null when it cannot
 * be determined from a trusted source.
 *
 * Client-supplied proxy headers are only meaningful when a known proxy in front
 * of the app overwrites them, so they are trusted only according to
 * ALLERAC_TRUSTED_PROXY:
 * - `cloudflare`: only `cf-connecting-ip` (set by Cloudflare).
 * - `reverse-proxy` (or `proxy`): `x-real-ip`, otherwise the rightmost
 *   non-empty `x-forwarded-for` entry, i.e. the address appended by the
 *   trusted proxy closest to the app.
 * - `none`, unset (default), or any other value: proxy headers are ignored and
 *   null is returned, so the per-IP limit is skipped while the per-API-key and
 *   per-email limits still apply.
 */
export function extractClientIp(
  headers: { get(name: string): string | null } | null | undefined,
): string | null {
  if (!headers) return null;
  switch (getTrustedProxyMode()) {
    case 'cloudflare':
      return normalizeIp(headers.get('cf-connecting-ip'));
    case 'reverse-proxy':
      return normalizeIp(headers.get('x-real-ip'))
        ?? rightmostForwardedFor(headers.get('x-forwarded-for'));
    case 'none':
    default:
      return null;
  }
}
