import { OLLAMA_BASE_URL } from './provider-credentials';

const CACHE_MS = 30_000;
const TIMEOUT_MS = 2_000;

let cache: { at: number; models: Set<string> | null } | null = null;

/**
 * The models Ollama has pulled, cached for 30 s. null when Ollama did not
 * answer in time: then nobody can say a model is missing, and the chat tries it.
 */
export async function installedOllamaModels(now = Date.now()): Promise<Set<string> | null> {
  if (cache && now - cache.at < CACHE_MS) return cache.models;
  let models: Set<string> | null = null;
  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/tags`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    });
    if (response.ok) {
      const data = await response.json() as { models?: Array<{ name?: string; model?: string }> };
      models = new Set((data.models ?? []).map((entry) => String(entry.name ?? entry.model ?? '')).filter(Boolean));
    }
  } catch {
    models = null;
  }
  cache = { at: now, models };
  return models;
}

/** "gemma4" is installed as "gemma4:latest". */
export function isOllamaModelInstalled(modelId: string, installed: Set<string>): boolean {
  if (installed.has(modelId) || installed.has(`${modelId}:latest`)) return true;
  return modelId.endsWith(':latest') && installed.has(modelId.slice(0, -':latest'.length));
}

/** Tests only. */
export function resetInstalledOllamaModelsCache(): void {
  cache = null;
}
