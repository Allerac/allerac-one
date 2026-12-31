import { observeTraceEvent, saveTrace } from '@/app/lib/v1-traces';
import { currentReleaseContext, filterToolsByReleasePolicy, formatReleaseRulesBlock, recordMessageRelease, resolveReleaseRuntime } from '@/app/lib/v1-releases';
import { resolveTimeZone } from '@/app/lib/timezone';
import { acquireConversationLock, loadPrimaryPromptHistory, scheduleCompaction, type Summarize } from './primary-conversation';
import { makeSegmentSummarizer } from './segment-summarizer';
import { botMemoryScope, memoryReadDomain } from '@/app/services/memory/memory-scope';
import type { User } from '@/app/services/auth/auth.service';
import { ChatService } from '@/app/services/database/chat.service';
import { loadChatKnowledgeContext } from '@/app/services/knowledge/chat-knowledge-context';
import { REDACTION_UNAVAILABLE_PLACEHOLDER } from '@/app/services/privacy/piino-client';
import { loadChatSoulIdentity, loadUnitProfile } from '@/federation/unit-profile.repository';
import type { UnitAgent } from '@/app/services/agent/unit-agents';
import { botSoulIdentity, explicitBotToolSettings } from '@/app/services/agent/bot-runtime';
import { listUnitAgents } from '@/app/services/agent/unit-agents.repository';
import { skillsService } from '@/app/services/skills/skills.service';
import { buildChatSystemPrompt } from '@/app/services/chat/prompt-builder';
import { PUBLIC_DOMAINS, canUseFederationTools, resolveChatTools, type ChatToolPolicy } from '@/app/services/chat/chat-tool-registry';
import { hasActivePeers, listActivePeerLabels } from '@/federation/peer-presence';
import { isShellAllowedFor } from '@/app/lib/shell-policy';
import { resolveActiveChatSkill } from '@/app/services/chat/chat-skill-resolver';
import { runChatPipeline } from '@/app/services/chat/chat-pipeline';
import { loadChatRuntimeContext } from '@/app/services/chat/chat-runtime-context';
import { processChatImages } from '@/app/services/chat/chat-image-processor';
import type { ChatImageAttachment, ChatProvider } from '@/app/services/chat/chat-request-parser';

const chatService = new ChatService();

export interface ChatExecutionInput {
  user: User;
  conversationId: string;
  domain: string;
  message: string;
  /**
   * Optional override for the user message text persisted to PostgreSQL.
   * Used when local Ollama answers during a PIIno outage so raw PII is never
   * stored in 30-day public conversation history.
   */
  persistedMessage?: string;
  modelId: string;
  provider: ChatProvider;
  locale: string;
  imageAttachments?: ChatImageAttachment[];
  preSelectedSkillId?: string;
  defaultSkillName?: string;
  postContext?: string;
  emit?: (event: Record<string, any>) => void;
  keepalive?: () => void;
  /** 'federated' when answering a paired Unit (federation P3); 'consult' when the Manager consults a bot (multi-bot PR 7). */
  toolPolicy?: ChatToolPolicy;
  /**
   * Run the turn as this non-default bot (multi-bot PR 7): its soul, explicit
   * tools, memory scope and skills. `domain` must be the bot's slug and the
   * caller already resolved the bot's model. Never shell, federation or Manager tools.
   */
  bot?: UnitAgent;
  /**
   * IANA timezone for dates in the prompt and tools. Overrides the user's
   * setting, e.g. when a home Unit forwards its user's timezone.
   */
  timeZone?: string;
}

export interface ChatExecutionResult {
  conversationId: string;
  content: string;
  events: Array<Record<string, any>>;
}

export class ChatConversationNotFoundError extends Error {
  constructor() {
    super('Conversation not found');
    this.name = 'ChatConversationNotFoundError';
  }
}

export class ChatMessagePersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatMessagePersistenceError';
  }
}

export async function executeChatMessage(input: ChatExecutionInput): Promise<ChatExecutionResult> {
  const conversation = await chatService.getConversationForUser(input.conversationId, input.user.id);
  if (!conversation || conversation.domain_slug !== input.domain) {
    throw new ChatConversationNotFoundError();
  }
  if (conversation.is_primary !== true) return executeChatTurn(input, false);
  // Phase 4a: one writer at a time on the primary conversation (web, Telegram, federation).
  const release = await acquireConversationLock(input.conversationId);
  let result: ChatExecutionResult;
  let summarizer = null as Summarize | null;
  try {
    result = await executeChatTurn(input, true, s => { summarizer = s; });
  } finally {
    await release();
  }
  if (summarizer) scheduleCompaction(input.conversationId, summarizer);
  return result;
}

async function executeChatTurn(
  input: ChatExecutionInput,
  isPrimary: boolean,
  onSummarizer?: (summarize: Summarize) => void,
): Promise<ChatExecutionResult> {
  const events: Array<Record<string, any>> = [];
  const bot = input.bot ?? null;
  if (bot && bot.slug !== input.domain) throw new Error('A bot turn runs in the domain of that bot');
  const botToolSettings = bot ? explicitBotToolSettings(bot.toolSettings) : undefined;
  // Which model wrote the reply (a fallback takes over on model_fallback); saved with it.
  let answeredBy = { id: input.modelId, fallback: false };
  const emit = (event: Record<string, any>) => {
    if (event.type === 'model_fallback' && typeof event.model === 'string') answeredBy = { id: event.model, fallback: true };
    events.push(event);
    observeTraceEvent(event);
    input.emit?.(event);
  };

  const conversation = await chatService.getConversationForUser(input.conversationId, input.user.id);
  if (!conversation || conversation.domain_slug !== input.domain) {
    throw new ChatConversationNotFoundError();
  }

  const history = isPrimary
    ? await loadPrimaryPromptHistory(input.conversationId)
    : await chatService.loadMessages(input.conversationId, input.user.id);
  const isNewConversation = isPrimary
    ? (await chatService.countMessages(input.conversationId)) === 0
    : history.length === 0;
  const isPublicDomain = PUBLIC_DOMAINS.includes(input.domain);
  const processedImages = await processChatImages(input.imageAttachments);
  const runtimeContext = await loadChatRuntimeContext(input.user.id, input.domain, input.provider);
  const {
    githubToken,
    tavilyApiKey,
    googleApiKey,
    anthropicApiKey,
    openaiApiKey,
    userLocation,
    userInstructions,
    modelBaseUrl,
  } = runtimeContext;
  const timeZone = resolveTimeZone(input.timeZone ?? runtimeContext.timezone);

  const activeSkill = await resolveActiveChatSkill({
    conversationId: input.conversationId,
    userId: input.user.id,
    message: input.message,
    domain: input.domain,
    isNewConversation,
    preSelectedSkillId: input.preSelectedSkillId,
    defaultSkillName: input.defaultSkillName,
    publicDomain: isPublicDomain,
    agentToolSettings: botToolSettings,
    emit,
  });

  let finalMessage = input.message;
  if (processedImages && processedImages.length > 0) {
    const imageUrls = processedImages.map(img => img.url);
    finalMessage += `\n\n[Image URLs: ${imageUrls.join(', ')}]`;
  }

  const messageToSave = input.persistedMessage !== undefined
    ? input.persistedMessage
    : processedImages && processedImages.length > 0
      ? `${finalMessage} [Image attached: ${processedImages.length} file(s)]`
      : input.message;
  const savedUserMessage = await chatService.saveMessage(input.conversationId, 'user', messageToSave, { userId: input.user.id });
  if (!savedUserMessage.success) {
    throw new ChatMessagePersistenceError('Failed to save user message');
  }

  let relevantContext = '';
  if (!isPublicDomain) {
    try {
      // A bot reads by its memory mode (multi-bot PR 3).
      const scope = bot ? botMemoryScope(bot) : null;
      relevantContext = await loadChatKnowledgeContext({
        userId: input.user.id,
        isAdmin: input.user.is_admin === true,
        query: input.message,
        // One memory for the chat agent; paired Units keep the domain-scoped reach.
        domainSlug: scope ? scope.domainSlug : memoryReadDomain(input.domain, { federated: input.toolPolicy === 'federated' }),
        ...(scope && { includeShared: scope.includeShared, includeNotes: scope.includeNotes, memories: scope.memories }),
      });
    } catch (error) {
      console.log('[ChatExecution] RAG search failed:', error);
    }
  }

  let skillContent = '';
  // V1 releases: a managed domain answers with its active release (or an admin
  // preview), never with the skill file content. Null while the flag is off.
  const releaseRuntime = await resolveReleaseRuntime(input.domain);
  const releaseInstructions = releaseRuntime ? releaseRuntime.instructions : null;
  if (releaseRuntime !== null) {
    skillContent = releaseRuntime.instructions + formatReleaseRulesBlock(releaseRuntime.rules);
  } else if (activeSkill) {
    try {
      // Public skills get only their reviewed static content. Enrichment can
      // append account-scoped learned memories or documents.
      skillContent = isPublicDomain
        ? activeSkill.content
        : await skillsService.getEnrichedSkillContent(activeSkill.id, input.user.id, input.message);
    } catch (error) {
      console.error('[ChatExecution] Skill content failed:', error);
    }
  }

  // Career answers public visitors only from its published Knowledge documents.
  // Runs after the release is resolved so both use the same published revision.
  let publicKnowledgeContext: string | undefined;
  if (
    input.domain === 'career'
    && releaseRuntime !== null
    && input.persistedMessage !== REDACTION_UNAVAILABLE_PLACEHOLDER
  ) {
    try {
      publicKnowledgeContext = await loadChatKnowledgeContext({
        userId: input.user.id,
        isAdmin: false,
        query: input.message,
        domainSlug: 'career',
        includeShared: false,
        includeNotes: false,
        memories: false,
        publicDomain: true,
        documentsOnly: true,
        sharedUnitScope: true,
        careerPublishedOnly: true,
      });
    } catch {
      console.warn('[ChatExecution] Career Knowledge search failed; answering without context.');
      publicKnowledgeContext = undefined;
    }
  }

  const federationOffered = !bot && canUseFederationTools({
    isAdmin: input.user.is_admin === true,
    domain: input.domain,
    policy: input.toolPolicy,
  }) && await hasActivePeers();

  const enrichedSystemMessage = buildChatSystemPrompt({
    user: isPublicDomain ? { ...input.user, name: '' } : input.user,
    locale: input.locale,
    domain: input.domain,
    userLocation: isPublicDomain ? null : userLocation,
    timezone: timeZone,
    tavilyConfigured: Boolean(tavilyApiKey),
    userInstructions: isPublicDomain ? '' : userInstructions,
    postContext: isPublicDomain ? undefined : input.postContext,
    activeSkill,
    skillContent,
    releaseInstructions: releaseInstructions !== null,
    relevantContext,
    ...(input.domain === 'career' ? { publicKnowledgeContext } : {}),
    unitIdentity: bot
      ? botSoulIdentity(bot, await loadUnitProfile(), await listUnitAgents())
      : await loadChatSoulIdentity(input.domain, federationOffered, listActivePeerLabels),
  });

  const resolvedTools = await resolveChatTools(activeSkill?.id, input.domain, bot
    ? { allowShell: false, allowFederation: false, bot: true, agentToolSettings: botToolSettings, toolPolicy: input.toolPolicy }
    : { allowShell: isShellAllowedFor(input.user), toolPolicy: input.toolPolicy, allowFederation: federationOffered });
  const activeTools = releaseRuntime !== null
    ? filterToolsByReleasePolicy(resolvedTools, releaseRuntime.tools)
    : resolvedTools;
  const conversationMessages: Array<{
    role: string;
    content: string | any[];
    tool_call_id?: string;
    tool_calls?: any;
  }> = [
    { role: 'system', content: enrichedSystemMessage },
    ...history.map((message: any) => ({ role: message.role, content: message.content })),
  ];

  if (processedImages && processedImages.length > 0) {
    const imageUrls = processedImages.map(img => img.url);
    const contentParts: any[] = [{
      type: 'text',
      text: `${input.message}\n\n[Image URLs for reference: ${imageUrls.join(', ')}]`,
    }];
    for (const image of processedImages) {
      contentParts.push({ type: 'image_url', image_url: { url: image.url } });
    }
    conversationMessages.push({ role: 'user', content: contentParts });
  } else {
    conversationMessages.push({ role: 'user', content: input.message });
  }

  const content = await runChatPipeline({
    provider: input.provider,
    modelBaseUrl,
    modelId: input.modelId,
    ...(releaseRuntime?.model?.temperature != null ? { temperature: releaseRuntime.model.temperature } : {}),
    ...(releaseRuntime?.model?.maxTokens != null ? { maxTokens: releaseRuntime.model.maxTokens } : {}),
    githubToken,
    googleApiKey,
    anthropicApiKey,
    openaiApiKey,
    tavilyApiKey,
    user: input.user,
    domain: input.domain,
    conversationId: input.conversationId,
    message: input.message,
    locale: input.locale,
    activeSkill,
    activeTools,
    messages: conversationMessages,
    emit,
    keepalive: input.keepalive ?? (() => undefined),
    toolPolicy: input.toolPolicy,
    timeZone,
  });

  const savedAssistantMessage = await chatService.saveMessage(input.conversationId, 'assistant', content, { userId: input.user.id, model: answeredBy });
  if (!savedAssistantMessage.success) {
    throw new ChatMessagePersistenceError('Failed to save assistant message');
  }

  await recordMessageRelease(input.conversationId, currentReleaseContext()?.releaseId ?? null);
  await saveTrace(input.conversationId, input.domain, answeredBy.id, input.provider);

  if (activeSkill) {
    try {
      await skillsService.completeSkillUsage(input.conversationId, true, undefined, 0);
    } catch (error) {
      console.error('[ChatExecution] Skill usage tracking failed:', error);
    }
  }

  onSummarizer?.(makeSegmentSummarizer({
    provider: input.provider,
    baseUrl: modelBaseUrl,
    modelId: input.modelId,
    githubToken,
    geminiToken: googleApiKey,
    anthropicToken: anthropicApiKey,
    openaiToken: openaiApiKey,
    userId: input.user.id,
    conversationId: input.conversationId,
    domain: input.domain,
  }));

  return {
    conversationId: input.conversationId,
    content,
    events,
  };
}
