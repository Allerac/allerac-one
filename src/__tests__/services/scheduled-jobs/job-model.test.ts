import {
  legacyAutomaticJobModel,
  resolveJobModel,
  resolveJobRunModel,
  validateJobModelSelection,
} from '@/app/services/scheduled-jobs/job-model';
import { NoChatModelError, resolveChatModel } from '@/app/services/llm/chat-model-resolver';

jest.mock('@/app/services/llm/chat-model-resolver', () => {
  const actual = jest.requireActual('@/app/services/llm/chat-model-resolver');
  return { ...actual, resolveChatModel: jest.fn() };
});

const mockResolveChatModel = resolveChatModel as jest.MockedFunction<typeof resolveChatModel>;

const noCredentials = {
  githubToken: '',
  googleApiKey: '',
  anthropicApiKey: '',
  openaiApiKey: '',
};

const runInput = (job: { llm_model?: string | null; llm_provider?: string | null; domain_slug?: string | null }) => ({
  job,
  userId: 'user-1',
  userSettings: null,
  systemSettings: undefined,
  credentials: noCredentials,
});

describe('scheduled job model selection', () => {
  beforeEach(() => mockResolveChatModel.mockReset());

  it('has no model of its own when none was picked for the job', () => {
    expect(resolveJobModel(null, null, noCredentials)).toBeNull();
  });

  it('keeps the legacy automatic choice compatible by falling back to Ollama', () => {
    expect(legacyAutomaticJobModel(noCredentials)).toMatchObject({
      selectedModel: 'qwen2.5:3b',
      modelProvider: 'ollama',
    });
  });

  it('respects an explicitly selected local model', () => {
    expect(resolveJobModel('deepseek-r1:7b', 'ollama', noCredentials)).toMatchObject({
      selectedModel: 'deepseek-r1:7b',
      modelProvider: 'ollama',
    });
  });

  it('does not silently replace an unavailable explicit cloud model', () => {
    expect(() => resolveJobModel('gemini-2.5-flash', 'gemini', noCredentials))
      .toThrow('requires a configured Google API key');
  });

  it('rejects model and provider mismatches', () => {
    expect(validateJobModelSelection('deepseek-r1:7b', 'gemini'))
      .toBe('Invalid model selection');
  });

  it('uses the job model without asking the chat rule', async () => {
    await expect(resolveJobRunModel(runInput({ llm_model: 'deepseek-r1:7b', llm_provider: 'ollama' })))
      .resolves.toMatchObject({ selectedModel: 'deepseek-r1:7b' });
    expect(mockResolveChatModel).not.toHaveBeenCalled();
  });

  it('otherwise uses the owner chat model in the job domain', async () => {
    mockResolveChatModel.mockResolvedValue({
      modelId: 'claude-haiku-4-5-20251001', provider: 'anthropic', source: 'unit',
      temperature: 0.7, maxTokens: 2000, fallbackModelId: null, localOnly: false, skipped: [],
    });

    await expect(resolveJobRunModel(runInput({ domain_slug: 'health' }))).resolves.toEqual({
      selectedModel: 'claude-haiku-4-5-20251001',
      modelProvider: 'anthropic',
      modelBaseUrl: 'https://api.anthropic.com',
    });
    expect(mockResolveChatModel).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', domainSlug: 'health' }));
  });

  it('falls back to the legacy choice when no model is configured anywhere', async () => {
    mockResolveChatModel.mockRejectedValue(new NoChatModelError([], false));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(resolveJobRunModel(runInput({}))).resolves.toMatchObject({ selectedModel: 'qwen2.5:3b' });
    expect(mockResolveChatModel).toHaveBeenCalledWith(expect.objectContaining({ domainSlug: 'jobs' }));
    warn.mockRestore();
  });
});
