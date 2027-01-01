/**
 * Client for the local PIIno privacy-protection container.
 *
 * Feature-flagged via ALLERAC_V1_PIINO_ENABLED === 'true' (off by default).
 * Designed to mask PII in public-domain user messages before they are sent
 * to external LLMs or persisted to 30-day PostgreSQL conversation history.
 */

export const DEFAULT_PIINO_TIMEOUT_MS = 5000;
export const DEFAULT_PIINO_READINESS_TIMEOUT_MS = 2000;
export const DEFAULT_PIINO_COUNTRY_PACKS = ['BR', 'ES', 'PT'] as const;
export const REDACTION_UNAVAILABLE_PLACEHOLDER = '[REDACTION_UNAVAILABLE]';

const MAPPING_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export type PiinoLanguage = 'auto' | 'pt' | 'en' | 'es';

export type PiinoErrorCode =
  | 'unconfigured'
  | 'timeout'
  | 'http_error'
  | 'network_error'
  | 'invalid_response';

export class PiinoUnavailableError extends Error {
  readonly code: PiinoErrorCode;
  readonly status?: number;
  readonly retryAfter?: string;

  constructor(
    message: string,
    options: {
      code: PiinoErrorCode;
      status?: number;
      retryAfter?: string;
    },
  ) {
    super(message);
    this.name = 'PiinoUnavailableError';
    this.code = options.code;
    this.status = options.status;
    this.retryAfter = options.retryAfter;
  }
}

export interface PseudonymizeTextInput {
  text: string;
  mappingId?: string | null;
  language?: PiinoLanguage;
  maskOrganizations?: boolean;
  countryPacks?: string[];
  timeoutMs?: number;
}

export interface PseudonymizeTextResult {
  text: string;
  report?: Record<string, unknown>;
}

export interface PiinoReadinessResult {
  ok: boolean;
  status: number | null;
}

export function isPiinoEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_PIINO_ENABLED === 'true';
}

/**
 * Returns false ONLY for local Ollama; returns true for all external providers
 * and for unknown/empty providers (fail-closed default).
 */
export function isExternalLlmProvider(provider: string | undefined | null): boolean {
  if (typeof provider !== 'string') return true;
  return provider.trim().toLowerCase() !== 'ollama';
}

export function normalizeMappingId(mappingId: string | null | undefined): string | undefined {
  if (typeof mappingId !== 'string') return undefined;
  const trimmed = mappingId.trim();
  if (!trimmed || !MAPPING_ID_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

export function parsePiinoTimeoutMs(
  raw: string | undefined,
  fallback: number = DEFAULT_PIINO_TIMEOUT_MS,
): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parsePiinoCountryPacks(raw: string | undefined): string[] {
  if (!raw?.trim()) return [...DEFAULT_PIINO_COUNTRY_PACKS];
  const packs = raw
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
  return packs.length > 0 ? packs : [...DEFAULT_PIINO_COUNTRY_PACKS];
}

export const DEFAULT_PIINO_RETRY_AFTER_SECONDS = 30;
const MAX_PIINO_RETRY_AFTER_SECONDS = 3600;

/**
 * Accepts only absolute http: or https: PIINO_URL values.
 * Invalid URLs and other schemes are treated as unconfigured (fail-closed).
 */
export function resolvePiinoBaseUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return trimmed.replace(/\/+$/, '');
}

function resolveBaseUrl(env: Record<string, string | undefined>): string | null {
  return resolvePiinoBaseUrl(env.PIINO_URL);
}

/**
 * Safe Retry-After value for the external-LLM fail-closed 503.
 * Forwards a bounded positive integer from PIIno when present; otherwise 30.
 */
export function piinoRetryAfterHeader(retryAfter?: string | null): string {
  const trimmed = retryAfter?.trim();
  if (trimmed && /^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= MAX_PIINO_RETRY_AFTER_SECONDS) {
      return String(seconds);
    }
  }
  return String(DEFAULT_PIINO_RETRY_AFTER_SECONDS);
}

function resolveApiKey(env: Record<string, string | undefined>): string | null {
  const raw = env.PIINO_API_KEY?.trim();
  return raw || null;
}

/**
 * Calls POST <PIINO_URL>/v1/pseudonymize with strict schema fields (extra="forbid").
 * Never includes raw user text or API keys in error messages.
 */
export async function pseudonymizeText(
  input: PseudonymizeTextInput,
  env: Record<string, string | undefined> = process.env,
): Promise<PseudonymizeTextResult> {
  const baseUrl = resolveBaseUrl(env);
  const apiKey = resolveApiKey(env);
  if (!baseUrl || !apiKey) {
    throw new PiinoUnavailableError('PIIno service is not configured', {
      code: 'unconfigured',
    });
  }

  const timeoutMs = input.timeoutMs ?? parsePiinoTimeoutMs(env.PIINO_TIMEOUT_MS);
  const countryPacks = input.countryPacks && input.countryPacks.length > 0
    ? input.countryPacks
    : parsePiinoCountryPacks(env.PIINO_COUNTRY_PACKS);
  const normalizedMappingId = normalizeMappingId(input.mappingId);

  const payload: {
    text: string;
    language: PiinoLanguage;
    country_packs: string[];
    mask_organizations: boolean;
    mapping_id?: string;
  } = {
    text: input.text,
    language: input.language ?? 'auto',
    country_packs: countryPacks,
    mask_organizations: input.maskOrganizations ?? false,
  };
  if (normalizedMappingId !== undefined) {
    payload.mapping_id = normalizedMappingId;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/pseudonymize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: 'error',
    });
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new PiinoUnavailableError(`PIIno request timed out after ${timeoutMs}ms`, {
        code: 'timeout',
      });
    }
    throw new PiinoUnavailableError('PIIno service request failed', {
      code: 'network_error',
    });
  } finally {
    clearTimeout(timer);
  }

  if (response.status !== 200) {
    const retryAfter = response.headers?.get?.('retry-after') ?? undefined;
    throw new PiinoUnavailableError(`PIIno service returned HTTP ${response.status}`, {
      code: 'http_error',
      status: response.status,
      ...(retryAfter ? { retryAfter } : {}),
    });
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new PiinoUnavailableError('PIIno service returned invalid JSON', {
      code: 'invalid_response',
      status: response.status,
    });
  }

  if (
    typeof data !== 'object'
    || data === null
    || typeof (data as { text?: unknown }).text !== 'string'
  ) {
    throw new PiinoUnavailableError('PIIno service response missing text field', {
      code: 'invalid_response',
      status: response.status,
    });
  }

  const record = data as { text: string; report?: unknown };
  return {
    text: record.text,
    ...(record.report && typeof record.report === 'object' && !Array.isArray(record.report)
      ? { report: record.report as Record<string, unknown> }
      : {}),
  };
}

/**
 * Calls GET <PIINO_URL>/readyz (no auth) with a short timeout.
 */
export async function checkPiinoReadiness(
  env: Record<string, string | undefined> = process.env,
  timeoutMs: number = DEFAULT_PIINO_READINESS_TIMEOUT_MS,
): Promise<PiinoReadinessResult> {
  const baseUrl = resolveBaseUrl(env);
  if (!baseUrl) {
    return { ok: false, status: null };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}/readyz`, {
      method: 'GET',
      signal: controller.signal,
      redirect: 'error',
    });
    return {
      ok: response.status === 200,
      status: response.status,
    };
  } catch {
    return { ok: false, status: null };
  } finally {
    clearTimeout(timer);
  }
}
