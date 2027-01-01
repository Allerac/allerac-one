import type { User } from '@/app/services/auth/auth.service';
import type { ChatProvider } from '@/app/services/chat/chat-request-parser';
import { loadChatRuntimeContext } from '@/app/services/chat/chat-runtime-context';
import { loadChatKnowledgeContext } from '@/app/services/knowledge/chat-knowledge-context';
import { resolveChatTools } from '@/app/services/chat/chat-tool-registry';
import { buildChatSystemPrompt } from '@/app/services/chat/prompt-builder';
import { runChatPipeline, type ChatPipelineMessage } from '@/app/services/chat/chat-pipeline';
import { loadChatSoulIdentity } from '@/federation/unit-profile.repository';
import { resolveTimeZone } from '@/app/lib/timezone';
import { observeTraceEvent, saveTrace } from '@/app/lib/v1-traces';
import {
  currentReleaseContext,
  filterToolsByReleasePolicy,
  formatReleaseRulesBlock,
  recordMessageRelease,
  resolveReleaseRuntime,
} from '@/app/lib/v1-releases';
import {
  alertBudgetMode,
  fallbackModelId,
  isBudgetFallbackEnabled,
  isMonthlySpendError,
  noteNormalTurn,
  setBudgetMode,
  type BudgetContext,
} from '@/app/lib/v1-budget';
import { assertWithinSpendLimit } from '@/app/services/llm/spend-limit';
import {
  isExternalLlmProvider,
  isPiinoEnabled,
  piinoRetryAfterHeader,
  PiinoUnavailableError,
  pseudonymizeText,
  REDACTION_UNAVAILABLE_PLACEHOLDER,
} from '@/app/services/privacy/piino-client';
import {
  loadPrivateMessages,
  savePrivateMessage,
  type PrivateConversation,
  type PrivateMessage,
} from './private-chat-access';

/**
 * Explicit fail-closed tool allowlist for Private Units V2.0:
 * text + RAG only. Web tools (search_web, read_url), memory tools, notes,
 * shell, GitHub, federation, and channel tools are strictly excluded.
 * search_knowledge is excluded too: it ignores documentsOnly, accepts
 * caller-chosen source_types (notes, memories) and returns raw text to the
 * LLM without PIIno masking. Document context comes only from the
 * document-only auto-RAG injection.
 */
export const PRIVATE_UNIT_ALLOWED_TOOL_NAMES: readonly string[] = [
  'get_today_info',
];

export const DEFAULT_PRIVATE_FALLBACK_MODEL = 'qwen2.5:3b';

/**
 * Detects an explicit @ai mention in a team chat message.
 * - Case-insensitive (@ai, @AI, @Ai)
 * - Word-boundary aware: ignores email addresses (foo@ai.com, bob@ai-corp.io)
 *   and longer handles (@airlines, @ai_bot).
 */
const AT_AI_PATTERN = /(?:^|[^\w.@+-])@ai(?=$|[^\w-])/i;

export function detectAtAiMention(text: string): boolean {
  if (!text) return false;
  return AT_AI_PATTERN.test(text);
}

/**
 * Filters a resolved tool list down to the Private Unit V2.0 allowlist.
 */
export function filterPrivateUnitTools<T extends { function?: { name?: string }; name?: string }>(
  tools: T[],
): T[] {
  return tools.filter((tool) => {
    const name = tool.function?.name ?? tool.name ?? '';
    return PRIVATE_UNIT_ALLOWED_TOOL_NAMES.includes(name);
  });
}

export class PrivateConversationNotFoundError extends Error {
  constructor() {
    super('Conversation not found');
    this.name = 'PrivateConversationNotFoundError';
  }
}

export class PrivatePiinoUnavailableError extends Error {
  readonly retryAfter: string;

  constructor(message: string, retryAfter: string) {
    super(message);
    this.name = 'PrivatePiinoUnavailableError';
    this.retryAfter = retryAfter;
  }
}

export interface AnonymizedTeamAuthorMap {
  labelForUser(userId: string | null | undefined): string;
}

/**
 * Assigns deterministic per-conversation anonymous labels ("Member 1", "Member 2", ...)
 * in chronological order of appearance so real names and emails are never sent to
 * external LLMs.
 */
export function buildAnonymousTeamAuthorMap(
  history: ReadonlyArray<Pick<PrivateMessage, 'role' | 'authorUserId'>>,
  currentUserId: string,
): AnonymizedTeamAuthorMap {
  const labels = new Map<string, string>();
  let nextIndex = 1;

  const register = (userId: string | null | undefined): string => {
    if (!userId) return 'Member';
    const existing = labels.get(userId);
    if (existing) return existing;
    const assigned = `Member ${nextIndex++}`;
    labels.set(userId, assigned);
    return assigned;
  };

  for (const msg of history) {
    if (msg.role === 'user' && msg.authorUserId) {
      register(msg.authorUserId);
    }
  }
  register(currentUserId);

  return {
    labelForUser: register,
  };
}

export interface PrivateChatExecutionInput {
  user: User;
  conversation: PrivateConversation;
  message: string;
  aiInvoked: boolean;
  modelId: string;
  provider: ChatProvider;
  locale: string;
  budget: BudgetContext;
  env?: Record<string, string | undefined>;
}

export interface PrivateChatExecutionResult {
  conversationId: string;
  userMessage: PrivateMessage;
  assistantMessage: PrivateMessage;
  modelId: string;
  provider: ChatProvider;
}

/**
 * Executes a Private Unit AI turn (for both 'private' and AI-invoked 'team' chats).
 *
 * Security & privacy invariants:
 * - Loads context strictly via private-chat-access.ts (never trusts a conversation id alone).
 * - Long-term memory (memory-scope.ts), notes, and memory extraction are disabled.
 * - Web tools (search_web, read_url) and all non-RAG tools are disabled.
 * - When PIIno is enabled and calling an external LLM, masks the current message,
 *   all prior DB history messages (including assistant replies), and RAG excerpts;
 *   replaces team author names/emails with stable "Member N" labels; fails closed
 *   with PrivatePiinoUnavailableError (503) if PIIno is unreachable.
 * - Reuses V1/V1.1 Unit budget fallback to local Ollama and 80% alerts.
 * - Records user_id on message_traces and tokens_usage.
 */
export async function executePrivateChatTurn(
  input: PrivateChatExecutionInput,
): Promise<PrivateChatExecutionResult> {
  const env = input.env ?? process.env;
  const loaded = await loadPrivateMessages(input.conversation.id, input.user);
  if (!loaded) {
    throw new PrivateConversationNotFoundError();
  }

  const { conversation, messages: history } = loaded;
  const domain = conversation.domainSlug || 'chat';
  let modelId = input.modelId;
  let provider: ChatProvider = input.provider;

  // Check monthly Unit budget proactively so fallback to local Ollama happens
  // before PIIno/external LLM calls (allowing local continuity if PIIno is down).
  const tryBudgetFallback = async (): Promise<boolean> => {
    if (!isExternalLlmProvider(provider) || !isBudgetFallbackEnabled(env)) {
      return false;
    }
    const localModel = fallbackModelId(env) ?? DEFAULT_PRIVATE_FALLBACK_MODEL;
    try {
      await assertWithinSpendLimit(domain, provider);
      return false;
    } catch (spendError) {
      if (!isMonthlySpendError(spendError)) {
        throw spendError;
      }
      modelId = localModel;
      provider = 'ollama';
      input.budget.mode = 'fallback';
      setBudgetMode('fallback');
      void alertBudgetMode(domain, 'fallback');
      return true;
    }
  };

  await tryBudgetFallback();

  const authorMap =
    conversation.visibility === 'team'
      ? buildAnonymousTeamAuthorMap(history, input.user.id)
      : null;

  let llmCurrentMessage = input.message;
  let persistedUserMessage = input.message;
  let llmHistory = history.map((msg) => ({
    role: msg.role,
    content: msg.content,
    authorUserId: msg.authorUserId,
  }));
  // True once the current message has been masked by PIIno.
  let currentMessageMasked = false;

  // Full PIIno coverage for external LLMs: current message + all prior history
  // (including assistant replies) + RAG excerpts.
  if (isPiinoEnabled(env)) {
    const maskText = async (text: string): Promise<string> => {
      if (!text.trim()) return text;
      const result = await pseudonymizeText(
        {
          text,
          mappingId: conversation.id,
          maskOrganizations: false,
        },
        env,
      );
      return result.text;
    };

    try {
      const maskedCurrent = await maskText(input.message);
      llmCurrentMessage = maskedCurrent;
      persistedUserMessage = maskedCurrent;
      currentMessageMasked = true;

      if (isExternalLlmProvider(provider)) {
        const maskedHistory: typeof llmHistory = [];
        for (const msg of llmHistory) {
          maskedHistory.push({
            ...msg,
            content: await maskText(msg.content),
          });
        }
        llmHistory = maskedHistory;
      }
    } catch (piinoError) {
      // Re-check budget fallback in case the Unit hit its cap concurrently.
      await tryBudgetFallback();

      if (isExternalLlmProvider(provider)) {
        const retryAfter =
          piinoError instanceof PiinoUnavailableError
            ? piinoRetryAfterHeader(piinoError.retryAfter)
            : piinoRetryAfterHeader();
        throw new PrivatePiinoUnavailableError(
          'Privacy protection service is temporarily unavailable. Please try again shortly.',
          retryAfter,
        );
      }

      // Local Ollama fallback continues without leaking raw PII to external providers.
      persistedUserMessage = REDACTION_UNAVAILABLE_PLACEHOLDER;
    }
  }

  // Load document-only RAG context (NO memories, NO notes in Private Units V2.0).
  // Runs after the PIIno check so that, when PIIno is active and the LLM is
  // external, the retrieval query (which may reach an external embedding
  // provider) is the masked message, never the raw text. A PIIno failure for an
  // external LLM has already thrown above, so no raw query is sent in that case.
  const ragQuery =
    isPiinoEnabled(env) && isExternalLlmProvider(provider) && currentMessageMasked
      ? llmCurrentMessage
      : input.message;
  let relevantContext = '';
  try {
    relevantContext = await loadChatKnowledgeContext({
      userId: input.user.id,
      isAdmin: input.user.is_admin === true,
      query: ragQuery,
      domainSlug: domain,
      includeShared: false,
      includeNotes: false,
      memories: false,
      documentsOnly: true,
      sharedUnitScope: true,
    });
  } catch (error) {
    console.warn('[PrivateChatExecution] Document RAG search failed:', error);
  }

  let llmRagContext = relevantContext;
  if (
    isPiinoEnabled(env) &&
    isExternalLlmProvider(provider) &&
    currentMessageMasked &&
    llmRagContext.trim()
  ) {
    try {
      const maskedRag = await pseudonymizeText(
        { text: llmRagContext, mappingId: conversation.id, maskOrganizations: false },
        env,
      );
      llmRagContext = maskedRag.text;
    } catch (piinoError) {
      const retryAfter =
        piinoError instanceof PiinoUnavailableError
          ? piinoRetryAfterHeader(piinoError.retryAfter)
          : piinoRetryAfterHeader();
      throw new PrivatePiinoUnavailableError(
        'Privacy protection service is temporarily unavailable. Please try again shortly.',
        retryAfter,
      );
    }
  }

  // Persist user message after PIIno check passes (fail-closed means 503 never saves partial data).
  const savedUserMessage = await savePrivateMessage(conversation.id, input.user, {
    role: 'user',
    content: persistedUserMessage,
    authorUserId: input.user.id,
    aiInvoked: input.aiInvoked,
  });
  if (!savedUserMessage) {
    throw new PrivateConversationNotFoundError();
  }

  const runtimeContext = await loadChatRuntimeContext(input.user.id, domain, provider);
  const timeZone = resolveTimeZone(runtimeContext.timezone);

  const releaseRuntime = await resolveReleaseRuntime(domain);
  const skillContent =
    releaseRuntime !== null
      ? releaseRuntime.instructions + formatReleaseRulesBlock(releaseRuntime.rules)
      : '';

  // Never pass real member names/emails or personal instructions to the system prompt in private mode.
  const anonymousPromptUser: User = {
    id: input.user.id,
    email: '',
    name: '',
    is_admin: false,
    created_at: input.user.created_at,
  };

  const teamContextNote =
    conversation.visibility === 'team'
      ? '\n\nTeam workspace chat: participants are labeled anonymously as Member 1, Member 2, etc. Address the team naturally without trying to guess personal identities.'
      : '';

  const enrichedSystemMessage =
    buildChatSystemPrompt({
      user: anonymousPromptUser,
      locale: input.locale,
      domain,
      userLocation: null,
      timezone: timeZone,
      tavilyConfigured: false,
      userInstructions: '',
      activeSkill: null,
      skillContent,
      releaseInstructions: releaseRuntime !== null,
      relevantContext: llmRagContext,
      unitIdentity: await loadChatSoulIdentity(domain, false, async () => []),
    }) + teamContextNote;

  const resolvedTools = await resolveChatTools(undefined, domain, {
    allowShell: false,
    allowFederation: false,
  });
  const releaseFilteredTools =
    releaseRuntime !== null
      ? filterToolsByReleasePolicy(resolvedTools, releaseRuntime.tools)
      : resolvedTools;
  const activeTools = filterPrivateUnitTools(releaseFilteredTools);

  const formatForLlm = (role: string, content: string, authorUserId: string | null): string => {
    if (conversation.visibility === 'team' && role === 'user' && authorMap) {
      return `[${authorMap.labelForUser(authorUserId)}]: ${content}`;
    }
    return content;
  };

  const conversationMessages: ChatPipelineMessage[] = [
    { role: 'system', content: enrichedSystemMessage },
    ...llmHistory.map((msg) => ({
      role: msg.role,
      content: formatForLlm(msg.role, msg.content, msg.authorUserId),
    })),
    {
      role: 'user',
      content: formatForLlm('user', llmCurrentMessage, input.user.id),
    },
  ];

  let answeredBy = { id: modelId, fallback: provider === 'ollama' && input.budget.mode === 'fallback' };
  const emit = (event: object) => {
    const traceEvent: Record<string, unknown> = { ...event };
    if (traceEvent.type === 'model_fallback' && typeof traceEvent.model === 'string') {
      answeredBy = { id: traceEvent.model, fallback: true };
    }
    observeTraceEvent(traceEvent);
  };

  const assistantContent = await runChatPipeline({
    provider,
    modelBaseUrl: runtimeContext.modelBaseUrl,
    modelId,
    ...(releaseRuntime?.model?.temperature != null ? { temperature: releaseRuntime.model.temperature } : {}),
    ...(releaseRuntime?.model?.maxTokens != null ? { maxTokens: releaseRuntime.model.maxTokens } : {}),
    githubToken: runtimeContext.githubToken,
    googleApiKey: runtimeContext.googleApiKey,
    anthropicApiKey: runtimeContext.anthropicApiKey,
    openaiApiKey: runtimeContext.openaiApiKey,
    tavilyApiKey: undefined, // Web search disabled in Private Units V2.0
    user: input.user,
    domain,
    conversationId: conversation.id,
    message: llmCurrentMessage,
    locale: input.locale,
    activeSkill: null,
    activeTools,
    messages: conversationMessages,
    emit,
    keepalive: () => undefined,
    timeZone,
  });

  const savedAssistantMessage = await savePrivateMessage(conversation.id, input.user, {
    role: 'assistant',
    content: assistantContent,
    model: answeredBy,
  });
  if (!savedAssistantMessage) {
    throw new PrivateConversationNotFoundError();
  }

  await recordMessageRelease(conversation.id, currentReleaseContext()?.releaseId ?? null);
  // Record user_id on message_traces for Private Unit attribution.
  await saveTrace(conversation.id, domain, answeredBy.id, provider, input.user.id);

  if (input.budget.mode === 'normal' && isBudgetFallbackEnabled(env)) {
    noteNormalTurn(domain);
  }

  return {
    conversationId: conversation.id,
    userMessage: savedUserMessage,
    assistantMessage: savedAssistantMessage,
    modelId: answeredBy.id,
    provider,
  };
}
