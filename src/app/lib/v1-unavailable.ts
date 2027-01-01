/**
 * Detects errors caused by a model provider or the local embeddings service
 * being unreachable (connection refused, DNS failure, timeout, fetch failure).
 * Only the error chain shape is inspected; nothing from the error is returned
 * to the client, so no stack traces, URLs or secrets can leak.
 */

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const NETWORK_MESSAGE = /fetch failed|econnrefused|econnreset|enotfound|eai_again|etimedout|socket hang up|network error|connection error|timed out/i;

export function isServiceUnavailableError(error: unknown, depth = 0): boolean {
  if (!error || depth > 5) return false;
  if (typeof error === 'string') return NETWORK_MESSAGE.test(error);
  if (typeof error !== 'object') return false;
  const e = error as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (typeof e.code === 'string' && NETWORK_CODES.has(e.code)) return true;
  if (e.name === 'TimeoutError' || e.name === 'APIConnectionError' || e.name === 'APIConnectionTimeoutError') return true;
  if (typeof e.message === 'string' && NETWORK_MESSAGE.test(e.message)) return true;
  if (Array.isArray(e.errors) && e.errors.some((inner) => isServiceUnavailableError(inner, depth + 1))) return true;
  return isServiceUnavailableError(e.cause, depth + 1);
}

export const MODEL_UNAVAILABLE_MESSAGE =
  'The model is unavailable: the configured model provider could not be reached. Check that the provider (for example the local Ollama server) is running, then try again.';

export const EMBEDDINGS_UNAVAILABLE_MESSAGE =
  'The local embeddings service is unavailable, so the retrieval test could not run. Check that the local embeddings server is running, then try again.';
