jest.mock('@/app/services/llm/llm.service', () => ({ LLMService: jest.fn() }));
jest.mock('@/app/services/chat/chat-tool-runner', () => ({ executeChatTool: jest.fn() }));
jest.mock('@/app/services/domains/domain-rate-limit-settings.service', () => ({
  domainRateLimitSettingsService: { get: jest.fn(async () => ({ telegramBotToken: null, telegramChatId: null })) },
}));
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: jest.fn() } }));

import { LLMService } from '@/app/services/llm/llm.service';
import { runChatPipeline } from '@/app/services/chat/chat-pipeline';
import { SpendLimitExceededError } from '@/app/services/llm/spend-limit';
import {
  currentBudgetMode,
  resetBudgetAlertState,
  runWithBudgetContext,
  type BudgetContext,
} from '@/app/lib/v1-budget';

const user = { id: 'user-1', email: 'u@example.com', name: 'U', is_admin: false, created_at: new Date() };
const chatCompletion = jest.fn();
const streamChatCompletion = jest.fn();
const saved = { flag: process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED, model: process.env.ALLERAC_V1_FALLBACK_MODEL };

function input(emit = jest.fn()) {
  return {
    provider: 'anthropic' as const,
    modelBaseUrl: 'https://anthropic.example',
    modelId: 'claude-sonnet-4-6',
    githubToken: '', googleApiKey: '', anthropicApiKey: 'k', openaiApiKey: '',
    user,
    conversationId: 'conv-1',
    domain: 'openworld',
    message: 'oi',
    locale: 'pt',
    activeSkill: null,
    activeTools: [
      { type: 'function', function: { name: 'search_web', parameters: {} } },
      { type: 'function', function: { name: 'search_knowledge', parameters: {} } },
      { type: 'function', function: { name: 'create_memory', parameters: {} } },
    ],
    messages: [{ role: 'user', content: 'oi' }],
    emit,
    keepalive: jest.fn(),
  };
}

const monthly = () => new SpendLimitExceededError('openworld', 'monthly', 10, 10);

beforeEach(() => {
  jest.clearAllMocks();
  resetBudgetAlertState();
  (LLMService as jest.Mock).mockImplementation(() => ({ chatCompletion, streamChatCompletion }));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED = 'true';
  process.env.ALLERAC_V1_FALLBACK_MODEL = 'qwen2.5:3b';
});

afterEach(() => {
  for (const [key, value] of [['ALLERAC_V1_BUDGET_FALLBACK_ENABLED', saved.flag], ['ALLERAC_V1_FALLBACK_MODEL', saved.model]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  jest.restoreAllMocks();
});

function onPublicPath<T>(fn: () => Promise<T>, ctx: BudgetContext = { publicPath: true, mode: 'normal' }) {
  return runWithBudgetContext(ctx, async () => ({ value: await fn(), mode: currentBudgetMode() }));
}

describe('chat pipeline budget fallback', () => {
  test('answers from the local model, without paid tools, when the monthly budget is reached on the public path', async () => {
    chatCompletion
      .mockRejectedValueOnce(monthly())
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Resposta curta.' } }] });
    const emit = jest.fn();

    const result = await onPublicPath(() => runChatPipeline(input(emit)));

    expect(result.value).toBe('Resposta curta.');
    expect(result.mode).toBe('fallback');
    expect(LLMService).toHaveBeenLastCalledWith('ollama', expect.anything(), {});
    const retry = chatCompletion.mock.calls[1][0];
    expect(retry.model).toBe('qwen2.5:3b');
    expect(retry.max_tokens).toBeLessThanOrEqual(400);
    expect(retry.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(['search_knowledge']);
    expect(retry.messages.at(-1)).toEqual(expect.objectContaining({ role: 'system' }));
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'model_fallback', reason: 'monthly_budget' }));
  });

  test('rethrows the monthly error when the flag is off', async () => {
    delete process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED;
    chatCompletion.mockRejectedValue(monthly());
    await expect(runWithBudgetContext({ publicPath: true, mode: 'normal' }, () => runChatPipeline(input()))).rejects.toThrow(/monthly|month/);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  test('rethrows the monthly error outside the public path', async () => {
    chatCompletion.mockRejectedValue(monthly());
    await expect(runChatPipeline(input())).rejects.toThrow();
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  test('does not fall back on the rolling 24-hour limit', async () => {
    chatCompletion.mockRejectedValue(new SpendLimitExceededError('openworld', 'daily', 5, 5));
    await expect(onPublicPath(() => runChatPipeline(input()))).rejects.toThrow();
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  test('rethrows when no local fallback model is configured', async () => {
    delete process.env.ALLERAC_V1_FALLBACK_MODEL;
    chatCompletion.mockRejectedValue(monthly());
    await expect(onPublicPath(() => runChatPipeline(input()))).rejects.toThrow();
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  test('falls back when the streamed answer hits the budget before any token', async () => {
    chatCompletion.mockResolvedValue({ choices: [{ message: { role: 'assistant', content: '' } }] });
    streamChatCompletion
      .mockImplementationOnce(() => ({ async *[Symbol.asyncIterator]() { throw monthly(); } }))
      .mockImplementationOnce(() => ({ async *[Symbol.asyncIterator]() { yield 'local'; } }));
    const result = await onPublicPath(() => runChatPipeline(input()));
    expect(result.value).toBe('local');
    expect(result.mode).toBe('fallback');
  });

  test('refuses a non-retrieval tool call made by the fallback model', async () => {
    const { executeChatTool } = jest.requireMock('@/app/services/chat/chat-tool-runner') as { executeChatTool: jest.Mock };
    chatCompletion
      .mockRejectedValueOnce(monthly())
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'search_web', arguments: '{}' } }] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Local.' } }] });
    const result = await onPublicPath(() => runChatPipeline(input()));
    expect(result.value).toBe('Local.');
    expect(executeChatTool).not.toHaveBeenCalled();
  });
});
