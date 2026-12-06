import { MODELS } from '@/app/services/llm/models';
import { NoChatModelError, resolveChatModel, type ResolveChatModelInput } from '@/app/services/llm/chat-model-resolver';
import { providerBaseUrl } from '@/app/services/llm/provider-credentials';

const JOB_OLLAMA_BASE_URL = () => process.env.OLLAMA_BASE_URL || 'http://ollama:11434';

export type JobModelProvider = 'github' | 'ollama' | 'gemini' | 'anthropic' | 'openai';

export interface JobModelCredentials {
  githubToken: string;
  googleApiKey: string;
  anthropicApiKey: string;
  openaiApiKey: string;
}

export interface ResolvedJobModel {
  selectedModel: string;
  modelProvider: JobModelProvider;
  modelBaseUrl: string;
}

export function validateJobModelSelection(model: string | null | undefined, provider: string | null | undefined): string | null {
  if (!model && !provider) return null;
  if (!model || !provider) return 'Model and provider must be selected together';

  const configured = MODELS.find((candidate) => candidate.id === model);
  if (!configured || configured.provider !== provider) return 'Invalid model selection';
  if (!['github', 'ollama', 'gemini', 'anthropic', 'openai'].includes(provider)) return 'Unsupported model provider';
  return null;
}

/**
 * The model picked for the job itself, if any. Throws when it cannot run
 * (it is never silently replaced). null: the job has no model of its own.
 */
export function resolveJobModel(
  requestedModel: string | null | undefined,
  requestedProvider: string | null | undefined,
  credentials: JobModelCredentials,
): ResolvedJobModel | null {
  const validationError = validateJobModelSelection(requestedModel, requestedProvider);
  if (validationError) throw new Error(validationError);

  if (requestedModel && requestedProvider) {
    if (requestedProvider === 'github' && !credentials.githubToken) throw new Error('The selected GitHub model requires a configured GitHub token');
    if (requestedProvider === 'gemini' && !credentials.googleApiKey) throw new Error('The selected Gemini model requires a configured Google API key');
    if (requestedProvider === 'anthropic' && !credentials.anthropicApiKey) throw new Error('The selected Anthropic model requires a configured Anthropic API key');
    if (requestedProvider === 'openai' && !credentials.openaiApiKey) throw new Error('The selected OpenAI model requires a configured OpenAI API key');

    const configured = MODELS.find((candidate) => candidate.id === requestedModel)!;
    return {
      selectedModel: requestedModel,
      modelProvider: requestedProvider as JobModelProvider,
      modelBaseUrl: requestedProvider === 'ollama'
        ? JOB_OLLAMA_BASE_URL()
        : configured.baseUrl || (requestedProvider === 'anthropic' ? 'https://api.anthropic.com' : ''),
    };
  }
  return null;
}

/**
 * Last resort for a job with no model of its own when the owner has no usable
 * main model and the Unit has no default: the pre-2026-12 automatic choice,
 * kept so unattended jobs do not stop. Prefer setting the Unit's default.
 */
export function legacyAutomaticJobModel(credentials: JobModelCredentials): ResolvedJobModel {
  if (credentials.googleApiKey) {
    return { selectedModel: 'gemini-2.5-flash', modelProvider: 'gemini', modelBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' };
  }
  if (credentials.githubToken) {
    return { selectedModel: 'gpt-4o-mini', modelProvider: 'github', modelBaseUrl: 'https://models.inference.ai.azure.com' };
  }
  if (credentials.anthropicApiKey) {
    return { selectedModel: 'claude-haiku-4-5-20251001', modelProvider: 'anthropic', modelBaseUrl: 'https://api.anthropic.com' };
  }
  if (credentials.openaiApiKey) {
    return { selectedModel: 'gpt-5.6-luna', modelProvider: 'openai', modelBaseUrl: 'https://api.openai.com/v1' };
  }
  return { selectedModel: 'qwen2.5:3b', modelProvider: 'ollama', modelBaseUrl: JOB_OLLAMA_BASE_URL() };
}

/**
 * The model a job run uses: the job's own model; else the owner's chat model
 * in the job's domain (domain model → main model → the Unit's default, see
 * services/llm/chat-model-resolver.ts); else legacyAutomaticJobModel.
 */
export async function resolveJobRunModel(input: {
  job: { llm_model?: string | null; llm_provider?: string | null; domain_slug?: string | null };
  userId: string;
  userSettings: ResolveChatModelInput['userSettings'];
  systemSettings: ResolveChatModelInput['systemSettings'];
  credentials: JobModelCredentials;
}): Promise<ResolvedJobModel> {
  const own = resolveJobModel(input.job.llm_model, input.job.llm_provider, input.credentials);
  if (own) return own;
  try {
    const chosen = await resolveChatModel({
      userId: input.userId,
      domainSlug: input.job.domain_slug ?? 'jobs',
      userSettings: input.userSettings,
      systemSettings: input.systemSettings,
    });
    return {
      selectedModel: chosen.modelId,
      modelProvider: chosen.provider,
      modelBaseUrl: chosen.provider === 'ollama' ? JOB_OLLAMA_BASE_URL() : providerBaseUrl(chosen.provider),
    };
  } catch (error) {
    if (!(error instanceof NoChatModelError)) throw error;
    const legacy = legacyAutomaticJobModel(input.credentials);
    console.warn(`[Jobs] No main model or Unit default for user ${input.userId}; using ${legacy.selectedModel}. Set Admin → API keys → Default chat model.`);
    return legacy;
  }
}
