/** @jest-environment node */
import { chatWithLocalOllama, ClippyOllamaError } from '@/app/services/clippy/clippy-ollama';
import { selectClippyTools } from '@/app/services/clippy/clippy-service';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

describe('clippy local Ollama client', () => {
  it('posts to local Ollama chat and returns the reply', async () => {
    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ message: { content: '  2 units  ' } }),
    });
    global.fetch = mockFetch as unknown as typeof fetch;
    await expect(chatWithLocalOllama('qwen2.5:3b', [{ role: 'user', content: 'How many units?' }]))
      .resolves.toBe('2 units');
    expect(mockFetch.mock.calls[0][0]).toMatch(/\/api\/chat$/);
    expect(mockFetch.mock.calls[0][1]).toEqual(expect.objectContaining({
      method: 'POST',
      redirect: 'error',
    }));
    const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
    expect(body.model).toBe('qwen2.5:3b');
    expect(body.stream).toBe(false);
  });

  it('maps network failures to an unreachable error', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    await expect(chatWithLocalOllama('qwen2.5:3b', [{ role: 'user', content: 'hi' }]))
      .rejects.toBeInstanceOf(ClippyOllamaError);
  });
});

describe('clippy tool selection', () => {
  it('grounds unit-count and server-health questions with the matching tools', () => {
    expect(selectClippyTools('How many units?')).toEqual(['get_units_summary']);
    expect(selectClippyTools('Units status')).toEqual(['get_units_summary', 'get_unit_health']);
    expect(selectClippyTools('Server health')).toEqual(['get_server_health']);
  });
});
