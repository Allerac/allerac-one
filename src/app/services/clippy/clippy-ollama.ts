/**
 * Local Ollama chat client for the V1 Clippy helper.
 * Never calls external paid LLM providers.
 */

import { OLLAMA_BASE_URL } from '@/app/services/llm/provider-credentials';

export const CLIPPY_OLLAMA_TIMEOUT_MS = 20_000;

export class ClippyOllamaError extends Error {
  readonly code: 'unreachable' | 'timeout' | 'bad_response';

  constructor(code: ClippyOllamaError['code'], message: string) {
    super(message);
    this.name = 'ClippyOllamaError';
    this.code = code;
  }
}

export interface ClippyChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

function localOllamaBase(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export async function chatWithLocalOllama(
  model: string,
  messages: ClippyChatMessage[],
  timeoutMs: number = CLIPPY_OLLAMA_TIMEOUT_MS,
): Promise<string> {
  const base = localOllamaBase(OLLAMA_BASE_URL);
  if (!base) {
    throw new ClippyOllamaError('unreachable', 'Local Ollama is not configured');
  }

  let response: Response;
  try {
    response = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model,
        stream: false,
        messages,
        options: { temperature: 0.2, num_predict: 320 },
      }),
    });
  } catch (error: unknown) {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      throw new ClippyOllamaError('timeout', 'Local Ollama request timed out');
    }
    throw new ClippyOllamaError('unreachable', 'Local Ollama is unreachable');
  }

  if (!response.ok) {
    throw new ClippyOllamaError('bad_response', 'Local Ollama returned an error');
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new ClippyOllamaError('bad_response', 'Local Ollama returned invalid JSON');
  }

  const content = (data as { message?: { content?: unknown } })?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new ClippyOllamaError('bad_response', 'Local Ollama returned an empty reply');
  }
  return content.trim();
}
