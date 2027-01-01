jest.mock('@/app/services/llm/llm.service', () => ({
  LLMService: jest.fn(),
}));
jest.mock('@/app/services/chat/chat-tool-runner', () => ({
  executeChatTool: jest.fn(),
}));

import { LLMService } from '@/app/services/llm/llm.service';
import { runChatPipeline } from '@/app/services/chat/chat-pipeline';
import { executeChatTool } from '@/app/services/chat/chat-tool-runner';

const user = {
  id: 'user-1',
  email: 'user@example.com',
  name: 'Ada',
  is_admin: false,
  created_at: new Date(),
};

function asyncTokens(tokens: string[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const token of tokens) yield token;
    },
  };
}

describe('runChatPipeline', () => {
  const chatCompletion = jest.fn();
  const streamChatCompletion = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    (LLMService as jest.Mock).mockImplementation(() => ({
      chatCompletion,
      streamChatCompletion,
    }));
  });

  test('streams a direct response', async () => {
    chatCompletion.mockResolvedValue({ choices: [{ message: { role: 'assistant', content: '' } }] });
    streamChatCompletion.mockReturnValue(asyncTokens(['hello', ' world']));
    const emit = jest.fn();

    await expect(runChatPipeline({
      provider: 'ollama',
      modelBaseUrl: 'http://ollama',
      modelId: 'model',
      githubToken: '',
      googleApiKey: '',
      anthropicApiKey: '',
      openaiApiKey: '',
      user,
      conversationId: 'conv-1',
      message: 'hi',
      locale: 'en',
      activeSkill: null,
      activeTools: [],
      messages: [{ role: 'user', content: 'hi' }],
      emit,
      keepalive: jest.fn(),
    })).resolves.toBe('hello world');

    expect(emit).toHaveBeenCalledWith({ type: 'token', content: 'hello' });
  });

  test('uses a first answer that asks for no tool instead of generating it again', async () => {
    chatCompletion.mockResolvedValue({ choices: [{ message: { role: 'assistant', content: 'Olá!' } }] });
    const emit = jest.fn();

    await expect(runChatPipeline({
      provider: 'anthropic',
      modelBaseUrl: 'https://anthropic.example',
      modelId: 'claude-sonnet-4-6',
      githubToken: '',
      googleApiKey: '',
      anthropicApiKey: 'k',
      openaiApiKey: '',
      user,
      conversationId: 'conv-1',
      domain: 'openworld',
      message: 'oi',
      locale: 'pt',
      activeSkill: null,
      activeTools: [{ type: 'function', function: { name: 'search_web', parameters: {} } }],
      messages: [{ role: 'user', content: 'oi' }],
      emit,
      keepalive: jest.fn(),
    })).resolves.toBe('Olá!');

    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(chatCompletion).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'chat', domain: 'openworld' }));
    expect(streamChatCompletion).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith({ type: 'token', content: 'Olá!' });
  });

  test('never sends tool_choice when there are no tools available (e.g. NO_TOOL_DOMAINS)', async () => {
    // OpenAI rejects the whole request with 'tool_choice is only allowed when tools are
    // specified' if tool_choice is present without tools — regressed for domains with
    // zero tools (like openworld) on any non-gemini provider.
    chatCompletion.mockResolvedValue({ choices: [{ message: { role: 'assistant', content: '' } }] });
    streamChatCompletion.mockReturnValue(asyncTokens(['ok']));

    await runChatPipeline({
      provider: 'openai',
      modelBaseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-5.6-sol',
      githubToken: '',
      googleApiKey: '',
      anthropicApiKey: '',
      openaiApiKey: 'key',
      user,
      conversationId: 'conv-1',
      message: 'hi',
      locale: 'en',
      activeSkill: null,
      activeTools: [],
      messages: [{ role: 'user', content: 'hi' }],
      emit: jest.fn(),
      keepalive: jest.fn(),
    });

    const callArgs = chatCompletion.mock.calls[0][0];
    expect(callArgs.tool_choice).toBeUndefined();
    expect(callArgs.tools).toBeUndefined();
  });

  test('does not force a skill tool that was not offered (e.g. shell for non-admins)', async () => {
    chatCompletion.mockResolvedValue({ choices: [{ message: { role: 'assistant', content: '' } }] });
    streamChatCompletion.mockReturnValue(asyncTokens(['ok']));
    const baseInput = {
      provider: 'ollama' as const,
      modelBaseUrl: 'http://ollama',
      modelId: 'model',
      githubToken: '',
      googleApiKey: '',
      anthropicApiKey: '',
      openaiApiKey: '',
      user,
      conversationId: 'conv-1',
      message: 'hi',
      locale: 'en',
      activeSkill: { force_tool: 'execute_shell' } as unknown as Parameters<typeof runChatPipeline>[0]['activeSkill'],
      messages: [{ role: 'user', content: 'hi' }],
      emit: jest.fn(),
      keepalive: jest.fn(),
    };

    await runChatPipeline({ ...baseInput, activeTools: [{ function: { name: 'search_web' } }] });
    expect(chatCompletion.mock.calls[0][0].tool_choice).toBe('auto');

    chatCompletion.mockClear();
    await runChatPipeline({ ...baseInput, activeTools: [{ function: { name: 'execute_shell' } }] });
    expect(chatCompletion.mock.calls[0][0].tool_choice).toEqual({
      type: 'function',
      function: { name: 'execute_shell' },
    });
  });

  test('executes tools before streaming', async () => {
    chatCompletion
      .mockResolvedValueOnce({
        choices: [{
          message: {
            role: 'assistant',
            tool_calls: [{
              id: 'call-1',
              function: { name: 'search_web', arguments: '{"query":"news"}' },
            }],
          },
        }],
      })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: '' } }] });
    (executeChatTool as jest.Mock).mockResolvedValue({ answer: 'result' });
    streamChatCompletion.mockReturnValue(asyncTokens(['done']));
    const messages: any[] = [{ role: 'user', content: 'news' }];
    const emit = jest.fn();

    await runChatPipeline({
      provider: 'github',
      modelBaseUrl: 'https://models',
      modelId: 'model',
      githubToken: 'token',
      googleApiKey: '',
      anthropicApiKey: '',
      openaiApiKey: '',
      tavilyApiKey: 'tavily',
      user,
      conversationId: 'conv-1',
      message: 'news',
      locale: 'en',
      activeSkill: null,
      activeTools: [{ type: 'function', function: { name: 'search_web' } }],
      messages,
      emit,
      keepalive: jest.fn(),
    });

    expect(executeChatTool).toHaveBeenCalledWith(
      'search_web',
      { query: 'news' },
      expect.objectContaining({ user, tavilyApiKey: 'tavily' }),
    );
    expect(messages).toContainEqual(expect.objectContaining({
      role: 'tool',
      tool_call_id: 'call-1',
    }));
  });

  test('refuses a tool call that was not in the active allowlist', async () => {
    chatCompletion
      .mockResolvedValueOnce({
        choices: [{
          message: {
            role: 'assistant',
            tool_calls: [{
              id: 'call-1',
              function: { name: 'execute_shell', arguments: '{"command":"whoami"}' },
            }],
          },
        }],
      })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: '' } }] });
    streamChatCompletion.mockReturnValue(asyncTokens(['denied']));
    const messages: any[] = [{ role: 'user', content: 'run this' }];
    const emit = jest.fn();

    await expect(runChatPipeline({
      provider: 'openai',
      modelBaseUrl: 'https://api.openai.com/v1',
      modelId: 'model',
      githubToken: '',
      googleApiKey: '',
      anthropicApiKey: '',
      openaiApiKey: 'key',
      user,
      conversationId: 'conv-1',
      domain: 'alleracweb',
      message: 'run this',
      locale: 'en',
      activeSkill: null,
      activeTools: [],
      messages,
      emit,
      keepalive: jest.fn(),
    })).resolves.toBe('denied');

    expect(executeChatTool).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith({
      type: 'tool_result',
      name: 'execute_shell',
      success: false,
    });
    expect(messages).toContainEqual(expect.objectContaining({
      role: 'tool',
      content: expect.stringContaining('not allowed'),
    }));
  });

  test('forces create_memory when the user explicitly asks to remember something', async () => {
    chatCompletion.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: '' } }],
    });
    streamChatCompletion.mockReturnValue(asyncTokens(['saved']));

    await runChatPipeline({
      provider: 'anthropic',
      modelBaseUrl: 'https://anthropic',
      modelId: 'model',
      githubToken: '',
      googleApiKey: '',
      anthropicApiKey: 'token',
      openaiApiKey: '',
      user,
      conversationId: 'conv-1',
      domain: 'chat',
      message: 'Guarde na sua memória que eu torço para o Barcelona',
      locale: 'pt',
      activeSkill: null,
      activeTools: [{ type: 'function', function: { name: 'create_memory' } }],
      messages: [{ role: 'user', content: 'Guarde na sua memória que eu torço para o Barcelona' }],
      emit: jest.fn(),
      keepalive: jest.fn(),
    });

    expect(chatCompletion).toHaveBeenCalledWith(expect.objectContaining({
      tool_choice: { type: 'function', function: { name: 'create_memory' } },
    }));
  });

  test.each([
    'Guarda isso: também torço para o Barcelona',
    'Não esqueça que prefiro respostas curtas',
  ])('forces create_memory for natural memory request: %s', async (message) => {
    chatCompletion.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: '' } }],
    });
    streamChatCompletion.mockReturnValue(asyncTokens(['saved']));

    await runChatPipeline({
      provider: 'anthropic',
      modelBaseUrl: 'https://anthropic',
      modelId: 'model',
      githubToken: '',
      googleApiKey: '',
      anthropicApiKey: 'token',
      openaiApiKey: '',
      user,
      conversationId: 'conv-1',
      domain: 'chat',
      message,
      locale: 'pt',
      activeSkill: null,
      activeTools: [{ type: 'function', function: { name: 'create_memory' } }],
      messages: [{ role: 'user', content: message }],
      emit: jest.fn(),
      keepalive: jest.fn(),
    });

    expect(chatCompletion).toHaveBeenLastCalledWith(expect.objectContaining({
      tool_choice: { type: 'function', function: { name: 'create_memory' } },
    }));
  });

  test.each([
    ['Anota que preciso comprar azeite', 'save_note'],
    ['Me lembre amanhã que tenho médico', 'schedule_task'],
    ['Daqui para frente, sempre responda de forma curta', 'learn_instruction'],
  ])('routes persistence intent "%s" to %s', async (message, expectedTool) => {
    chatCompletion.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: '' } }],
    });
    streamChatCompletion.mockReturnValue(asyncTokens(['done']));

    await runChatPipeline({
      provider: 'anthropic',
      modelBaseUrl: 'https://anthropic',
      modelId: 'model',
      githubToken: '',
      googleApiKey: '',
      anthropicApiKey: 'token',
      openaiApiKey: '',
      user,
      conversationId: 'conv-1',
      domain: 'chat',
      message,
      locale: 'pt',
      activeSkill: null,
      activeTools: [
        { type: 'function', function: { name: 'create_memory' } },
        { type: 'function', function: { name: 'save_note' } },
        { type: 'function', function: { name: 'schedule_task' } },
        { type: 'function', function: { name: 'learn_instruction' } },
      ],
      messages: [{ role: 'user', content: message }],
      emit: jest.fn(),
      keepalive: jest.fn(),
    });

    expect(chatCompletion).toHaveBeenLastCalledWith(expect.objectContaining({
      tool_choice: { type: 'function', function: { name: expectedTool } },
    }));
  });

  test('switches to the configured fallback before emitting content', async () => {
    const primaryCompletion = jest.fn().mockRejectedValue(new Error('provider unavailable'));
    const fallbackCompletion = jest.fn().mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: '' } }],
    });
    const fallbackStream = jest.fn().mockReturnValue(asyncTokens(['fallback']));
    (LLMService as jest.Mock)
      .mockImplementationOnce(() => ({
        chatCompletion: primaryCompletion,
        streamChatCompletion: jest.fn(),
      }))
      .mockImplementationOnce(() => ({
        chatCompletion: fallbackCompletion,
        streamChatCompletion: fallbackStream,
      }));
    const emit = jest.fn();

    const result = await runChatPipeline({
      provider: 'github',
      modelBaseUrl: 'https://models',
      modelId: 'gpt-4o',
      fallbackModelId: 'qwen2.5:3b',
      githubToken: 'token',
      googleApiKey: '',
      anthropicApiKey: '',
      openaiApiKey: '',
      user,
      conversationId: 'conv-1',
      message: 'hi',
      locale: 'en',
      activeSkill: null,
      activeTools: [],
      messages: [{ role: 'user', content: 'hi' }],
      emit,
      keepalive: jest.fn(),
    });

    expect(result).toBe('fallback');
    expect(emit).toHaveBeenCalledWith({
      type: 'model_fallback',
      model: 'qwen2.5:3b',
      name: expect.any(String),
      provider: 'ollama',
      local: true,
      failedModel: 'gpt-4o',
    });
    // The server talks to Ollama directly, never through the browser proxy (/api/ollama).
    const fallbackBaseUrl = (LLMService as jest.Mock).mock.calls[1][1];
    expect(fallbackBaseUrl.startsWith('http://') || fallbackBaseUrl.startsWith('https://')).toBe(true);
    expect(fallbackBaseUrl).not.toContain('/api/ollama');
  });
});
