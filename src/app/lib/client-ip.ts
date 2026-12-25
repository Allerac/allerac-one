const MAX_CLIENT_IP_LENGTH = 128;

/**
 * Extracts a normalized client IP from common proxy headers, or null if absent.
 */
export function extractClientIp(
  headers: { get(name: string): string | null } | null | undefined,
): string | null {
  if (!headers) return null;
  const raw = headers.get('cf-connecting-ip')
    ?? headers.get('x-forwarded-for')?.split(',')[0]
    ?? headers.get('x-real-ip')
    ?? null;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_CLIENT_IP_LENGTH);
}
