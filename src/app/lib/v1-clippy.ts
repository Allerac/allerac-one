/**
 * Feature flag for the V1 admin Clippy helper on the main desktop.
 * Off unless ALLERAC_V1_CLIPPY_ENABLED is exactly "true".
 */

const OLLAMA_TAG = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,120}$/;
export const DEFAULT_CLIPPY_MODEL = 'qwen2.5:3b';

export function isV1ClippyEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_CLIPPY_ENABLED === 'true';
}

function usableOllamaModel(raw: string | undefined): string | null {
  const configured = raw?.trim();
  if (!configured || !OLLAMA_TAG.test(configured)) return null;
  return configured;
}

/**
 * Local Ollama model for Clippy.
 * ALLERAC_V1_CLIPPY_MODEL, then ALLERAC_V1_FALLBACK_MODEL, then qwen2.5:3b.
 */
export function clippyModelId(env: Record<string, string | undefined> = process.env): string {
  return usableOllamaModel(env.ALLERAC_V1_CLIPPY_MODEL)
    ?? usableOllamaModel(env.ALLERAC_V1_FALLBACK_MODEL)
    ?? DEFAULT_CLIPPY_MODEL;
}
