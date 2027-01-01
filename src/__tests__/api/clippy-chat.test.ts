/** @jest-environment node */
import { POST } from '@/app/api/v1/clippy/chat/route';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { ForbiddenError, UnauthorizedError } from '@/app/lib/auth-session';
import { runClippyChat } from '@/app/services/clippy/clippy-service';
import { ClippyOllamaError } from '@/app/services/clippy/clippy-ollama';

jest.mock('@/app/api/v1/_lib/auth', () => ({
  requireSessionAdmin: jest.fn(),
}));

jest.mock('@/app/lib/auth-session', () => ({
  UnauthorizedError: class UnauthorizedError extends Error {},
  ForbiddenError: class ForbiddenError extends Error {},
}));

jest.mock('@/app/services/clippy/clippy-service', () => ({
  CLIPPY_MAX_HISTORY_CHARS: 2000,
  CLIPPY_MAX_HISTORY_ITEMS: 8,
  CLIPPY_MAX_MESSAGE_CHARS: 2000,
  runClippyChat: jest.fn(),
}));

const admin = requireSessionAdmin as jest.Mock;
const chat = runClippyChat as jest.Mock;

function request(body: unknown): Request {
  return new Request('http://localhost/api/v1/clippy/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/v1/clippy/chat', () => {
  const previous = process.env.ALLERAC_V1_CLIPPY_ENABLED;

  afterEach(() => {
    if (previous === undefined) delete process.env.ALLERAC_V1_CLIPPY_ENABLED;
    else process.env.ALLERAC_V1_CLIPPY_ENABLED = previous;
    jest.clearAllMocks();
  });

  it('returns 404 when the Clippy flag is off', async () => {
    delete process.env.ALLERAC_V1_CLIPPY_ENABLED;
    const res = await POST(request({ message: 'How many units?' }));
    expect(res.status).toBe(404);
    expect(admin).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
  });

  it('returns 401 for unauthenticated callers', async () => {
    process.env.ALLERAC_V1_CLIPPY_ENABLED = 'true';
    admin.mockRejectedValue(new UnauthorizedError('no session'));
    const res = await POST(request({ message: 'How many units?' }));
    expect(res.status).toBe(401);
  });

  it('returns 403 for non-admin callers', async () => {
    process.env.ALLERAC_V1_CLIPPY_ENABLED = 'true';
    admin.mockRejectedValue(new ForbiddenError('Admin access required'));
    const res = await POST(request({ message: 'How many units?' }));
    expect(res.status).toBe(403);
  });

  it('rejects oversized messages', async () => {
    process.env.ALLERAC_V1_CLIPPY_ENABLED = 'true';
    admin.mockResolvedValue({ id: 'admin' });
    const res = await POST(request({ message: 'x'.repeat(2001) }));
    expect(res.status).toBe(400);
    expect(chat).not.toHaveBeenCalled();
  });

  it('returns reply, latency, model and tools for an admin', async () => {
    process.env.ALLERAC_V1_CLIPPY_ENABLED = 'true';
    admin.mockResolvedValue({ id: 'admin' });
    chat.mockResolvedValue({
      reply: 'There are 2 units.',
      latencyMs: 42,
      model: 'qwen2.5:3b',
      toolsUsed: ['get_units_summary'],
    });
    const res = await POST(request({ message: 'How many units?' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: {
        reply: 'There are 2 units.',
        latencyMs: 42,
        model: 'qwen2.5:3b',
        toolsUsed: ['get_units_summary'],
      },
    });
  });

  it('returns a clean 503 when local Ollama is unreachable', async () => {
    process.env.ALLERAC_V1_CLIPPY_ENABLED = 'true';
    admin.mockResolvedValue({ id: 'admin' });
    chat.mockRejectedValue(new ClippyOllamaError('unreachable', 'Local Ollama is unreachable'));
    const res = await POST(request({ message: 'Server health' }));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.message).toBe('Local Ollama is unavailable. Please try again shortly.');
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|11434|stack/i);
  });
});
