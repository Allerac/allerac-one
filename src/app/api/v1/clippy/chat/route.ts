import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { apiAuthError, apiError, apiData } from '@/app/api/v1/_lib/responses';
import { isV1ClippyEnabled } from '@/app/lib/v1-clippy';
import { ClippyOllamaError } from '@/app/services/clippy/clippy-ollama';
import {
  CLIPPY_MAX_HISTORY_CHARS,
  CLIPPY_MAX_HISTORY_ITEMS,
  CLIPPY_MAX_MESSAGE_CHARS,
  runClippyChat,
  type ClippyHistoryItem,
} from '@/app/services/clippy/clippy-service';

export const dynamic = 'force-dynamic';

function parseHistory(value: unknown): ClippyHistoryItem[] | Response {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    return apiError('validation_error', 'history must be an array', 400);
  }
  if (value.length > CLIPPY_MAX_HISTORY_ITEMS) {
    return apiError('validation_error', 'history is too long', 400);
  }
  const history: ClippyHistoryItem[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      return apiError('validation_error', 'history items must be objects', 400);
    }
    const role = (item as { role?: unknown }).role;
    const content = (item as { content?: unknown }).content;
    if (role !== 'user' && role !== 'assistant') {
      return apiError('validation_error', 'history role must be user or assistant', 400);
    }
    if (typeof content !== 'string' || content.length === 0 || content.length > CLIPPY_MAX_HISTORY_CHARS) {
      return apiError('validation_error', 'history content is invalid', 400);
    }
    history.push({ role, content });
  }
  return history;
}

/** Admin session only. 404 while ALLERAC_V1_CLIPPY_ENABLED is not "true". */
export async function POST(request: Request): Promise<Response> {
  try {
    if (!isV1ClippyEnabled()) return apiError('not_found', 'Not found', 404);
    await requireSessionAdmin();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError('validation_error', 'Invalid JSON body', 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return apiError('validation_error', 'Invalid JSON body', 400);
    }

    const message = (body as { message?: unknown }).message;
    if (typeof message !== 'string' || message.trim().length === 0) {
      return apiError('validation_error', 'message is required', 400);
    }
    if (message.length > CLIPPY_MAX_MESSAGE_CHARS) {
      return apiError('validation_error', 'message is too long', 400);
    }

    const history = parseHistory((body as { history?: unknown }).history);
    if (history instanceof Response) return history;

    const result = await runClippyChat({ message: message.trim(), history });
    return apiData(result);
  } catch (error) {
    const auth = apiAuthError(error);
    if (auth) return auth;
    if (error instanceof ClippyOllamaError) {
      const status = error.code === 'bad_response' ? 502 : 503;
      return apiError(
        error.code === 'bad_response' ? 'bad_gateway' : 'service_unavailable',
        'Local Ollama is unavailable. Please try again shortly.',
        status,
      );
    }
    console.error('[Clippy] chat failed');
    return apiError('internal_error', 'Internal server error', 500);
  }
}
