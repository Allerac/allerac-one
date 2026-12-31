import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';
/**
 * /api/chat — SSE streaming chat Route Handler
 *
 * Handles the full AI pipeline server-side so Cloudflare sees a 200 + text/event-stream
 * immediately (<1 ms), eliminating 524 timeouts regardless of model speed.
 *
 * SSE event protocol:
 *   data: {"type":"model","model":{"id":"...","name":"...","provider":"...","local":true},"source":"user","skipped":[...]}
 *   data: {"type":"model_fallback","model":"...","name":"...","local":false,"failedModel":"..."}
 *   data: {"type":"token","content":"..."}
 *   data: {"type":"tool_call","name":"...","args":{...}}
 *   data: {"type":"tool_result","name":"...","success":true}
 *   data: {"type":"done","conversationId":"..."}
 *   data: {"type":"error","message":"..."}
 */

import { acquireConversationLock, getOrCreatePrimaryConversation, loadPrimaryPromptHistory, scheduleCompaction } from '@/app/services/chat/primary-conversation';
import { makeSegmentSummarizer } from '@/app/services/chat/segment-summarizer';
import { botMemoryScope, domainMemoryScope } from '@/app/services/memory/memory-scope';
import { cookies } from 'next/headers';
import {
  authenticationErrorResponse,
  assertDomainAccess,
  ForbiddenError,
  requireCurrentUser,
  UnauthorizedError,
} from '@/app/lib/auth-session';
import { ChatService } from '@/app/services/database/chat.service';
import { loadChatKnowledgeContext } from '@/app/services/knowledge/chat-knowledge-context';
import { skillsService } from '@/app/services/skills/skills.service';
import {
  InvalidChatRequestError,
  parseChatRequestBody,
} from '@/app/services/chat/chat-request-parser';
import {
  encodeSseEvent as encode,
  SSE_RESPONSE_HEADERS,
  SseWriter,
} from '@/app/services/chat/sse-writer';
import { buildChatSystemPrompt } from '@/app/services/chat/prompt-builder';
import { PUBLIC_DOMAINS, canUseFederationTools, canUseManagerTools, resolveChatTools } from '@/app/services/chat/chat-tool-registry';
import { hasActivePeers, listActivePeerLabels } from '@/federation/peer-presence';
import { loadChatSoulIdentity, loadUnitProfile } from '@/federation/unit-profile.repository';
import { isShellAllowedFor } from '@/app/lib/shell-access';
import { resolveActiveChatSkill } from '@/app/services/chat/chat-skill-resolver';
import { runChatPipeline } from '@/app/services/chat/chat-pipeline';
import {
  ChatProviderConfigurationError,
  loadChatRuntimeContext,
} from '@/app/services/chat/chat-runtime-context';
import { processChatImages } from '@/app/services/chat/chat-image-processor';
import {
  acquireOperationLimitAsync,
  operationLimitResponse,
} from '@/app/lib/operation-limiter';
import { describeModel, NoChatModelError, resolveChatModel, type ResolvedChatModel } from '@/app/services/llm/chat-model-resolver';
import { botRequestErrorResponse, resolveBotRequest } from '@/app/services/agent/bot-request';
import { BotModelError, botSoulIdentity, botsEnabled, explicitBotToolSettings, resolveBotModel } from '@/app/services/agent/bot-runtime';
import { consultableBots } from '@/app/services/agent/bot-consult';
import { listUnitAgents } from '@/app/services/agent/unit-agents.repository';

const chatService = new ChatService();
export async function POST(request: Request): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  let user;
  try {
    user = await requireCurrentUser();
  } catch (error) {
    const authError = authenticationErrorResponse(error);
    if (authError) return authError;
    return Response.json({ error: 'Authentication failed' }, { status: 500 });
  }

  let body;
  try {
    body = parseChatRequestBody(await request.json());
  } catch (error) {
    const message = error instanceof SyntaxError ? 'Invalid JSON' : 'Invalid chat request';
    const status = error instanceof SyntaxError || error instanceof InvalidChatRequestError ? 400 : 500;
    return Response.json({ error: message }, { status });
  }

  const {
    message,
    conversationId: requestedConversationId,
    imageAttachments,
    preSelectedSkillId,
    defaultSkillName,
    domain: effectiveDomain,
    postContext,
    surface,
  } = body;
  let inputConversationId = requestedConversationId;

  // Multi-bot PR 2: a slug that names a bot of this Unit runs as that bot
  // (admin only for now). Everything else keeps the domain path below.
  const botRequest = await resolveBotRequest(user, effectiveDomain);
  const botError = botRequestErrorResponse(botRequest);
  if (botError) return botError;
  const bot = botRequest.kind === 'bot' ? botRequest.bot : null;

  if (!bot) {
    try {
      await assertDomainAccess(user, effectiveDomain);
    } catch (error) {
      const authError = authenticationErrorResponse(error);
      if (authError) return authError;
      return Response.json({ error: 'Failed to verify domain access' }, { status: 500 });
    }
  }

  // The server picks the model (services/llm/chat-model-resolver.ts); the
  // browser no longer sends one.
  let resolvedModel: ResolvedChatModel | null = null;
  let noModelMessage: string | null = null;
  try {
    resolvedModel = await resolveChatModel({ userId: user.id, domainSlug: effectiveDomain });
  } catch (error) {
    if (!(error instanceof NoChatModelError)) {
      console.error('[ChatRoute] Failed to resolve the chat model:', error);
      return Response.json({ error: 'Failed to resolve the chat model' }, { status: 500 });
    }
    noModelMessage = error.message;
  }

  if (bot && (resolvedModel || bot.modelId)) {
    try {
      // A bot's own model wins; without one it runs on the resolved model.
      const choice = resolveBotModel(bot, resolvedModel ?? { modelId: bot.modelId!, provider: 'ollama' });
      resolvedModel = {
        temperature: 0.7,
        maxTokens: 2000,
        localOnly: false,
        skipped: [],
        ...resolvedModel,
        modelId: choice.modelId,
        provider: choice.provider as ResolvedChatModel['provider'],
        source: bot.modelId ? 'bot' : resolvedModel!.source,
        // A per-domain fallback could be a cloud model: bots do not use one yet.
        fallbackModelId: null,
      };
    } catch (error) {
      if (error instanceof BotModelError) return Response.json({ error: error.message }, { status: 400 });
      throw error;
    }
  }

  if (!resolvedModel) {
    // Shown in the chat like any other answer error.
    console.log(`[ChatRoute] ► ${effectiveDomain} — no usable model`);
    return new Response(`data: ${JSON.stringify({ type: 'error', message: noModelMessage ?? 'No model can answer this chat.' })}

`, {
      headers: SSE_RESPONSE_HEADERS,
    });
  }
  const chatModel = resolvedModel;
  const botToolSettings = bot ? explicitBotToolSettings(bot.toolSettings) : undefined;

  const userId = user.id;

  // Phase 4b: in the agent chat only the primary conversation is writable;
  // older conversations are a read-only archive. Other surfaces (domain
  // panels, /code, /tickets, federation) are not affected by this rule.
  if (surface === 'agent') {
    try {
      if (!inputConversationId) {
        inputConversationId = await getOrCreatePrimaryConversation({ userId, domain: effectiveDomain });
      } else {
        const target = await chatService.getConversationForUser(inputConversationId, userId);
        if (target && target.is_primary !== true) {
          return Response.json({ error: 'This conversation is archived and read-only' }, { status: 409 });
        }
      }
    } catch (error) {
      console.error('[ChatRoute] Failed to resolve the primary conversation:', error);
      return Response.json({ error: 'Failed to open the conversation' }, { status: 500 });
    }
  }

  const limitResult = await acquireOperationLimitAsync('chat', userId);
  if (!limitResult.allowed) {
    return operationLimitResponse(limitResult);
  }

  const cookieStore = await cookies();
  const locale = cookieStore.get('locale')?.value || 'en';

  const stream = new ReadableStream({
    async start(controller) {
      const writer = new SseWriter(controller, request.signal);
      writer.keepalive();
      const safeEnqueue = (data: Uint8Array) => writer.write(data);
      let releaseLock: (() => Promise<void>) | null = null;

      try {
        // Log domain entry — visible in System Monitor
        const providerLabel = chatModel.provider === 'ollama'
          ? `● LOCAL · ${chatModel.modelId}`
          : `◌ ${chatModel.provider} · ${chatModel.modelId}`;
        const skippedLabel = chatModel.skipped.length
          ? ` (skipped: ${chatModel.skipped.map((s) => `${s.modelId}=${s.reason}`).join(', ')})`
          : '';
        console.log(`[ChatRoute] ► ${effectiveDomain} — ${providerLabel} [${chatModel.source}]${skippedLabel}`);
        // Which model answers, before any token: the chat shows it on the reply.
        writer.event({
          type: 'model',
          model: describeModel(chatModel.modelId),
          source: chatModel.source,
          skipped: chatModel.skipped,
        });
        let answeredBy = { id: chatModel.modelId, fallback: false };

        const processedImages = await processChatImages(imageAttachments);
        let runtimeContext;
        try {
          runtimeContext = await loadChatRuntimeContext(userId, effectiveDomain, chatModel.provider);
        } catch (error) {
          if (error instanceof ChatProviderConfigurationError) {
            writer.event({ type: 'error', message: error.message });
            writer.close();
            return;
          }
          throw error;
        }
        const {
          githubToken,
          tavilyApiKey,
          googleApiKey,
          anthropicApiKey,
          openaiApiKey,
          userLocation,
          userInstructions,
          modelBaseUrl,
          timezone,
        } = runtimeContext;

        // 4. Create or find conversation
        let convId = inputConversationId ?? null;
        let isPrimary = false;
        if (!convId) {
          const title = message.slice(0, 50) + (message.length > 50 ? '...' : '');
          convId = await chatService.createConversation(userId, title, effectiveDomain);
          if (!convId) throw new Error('Failed to create conversation');
        } else {
          const conversation = await chatService.getConversationForUser(convId, userId);
          if (!conversation) {
            safeEnqueue(encode({ type: 'error', message: 'Conversation not found' }));
            writer.close();
            return;
          }
          if (conversation.domain_slug !== effectiveDomain) {
            safeEnqueue(encode({ type: 'error', message: 'Conversation not found' }));
            writer.close();
            return;
          }
          isPrimary = conversation.is_primary === true;
        }
        // Phase 4a: serialize writes to the primary conversation across channels.
        if (isPrimary) releaseLock = await acquireConversationLock(convId);

        const activeSkill = await resolveActiveChatSkill({
          conversationId: convId,
          domain: effectiveDomain,
          userId,
          message,
          isNewConversation: !inputConversationId,
          preSelectedSkillId,
          defaultSkillName,
          agentToolSettings: botToolSettings,
          emit: (event) => safeEnqueue(encode(event)),
        });

        // 6. Build final message with image URLs
        let finalMessage = message;
        if (processedImages && processedImages.length > 0) {
          const imageUrls = processedImages.map(img => img.url);
          finalMessage += `\n\n[Image URLs: ${imageUrls.join(', ')}]`;
        }

        // 7. Save user message
        const messageToSave = processedImages && processedImages.length > 0
          ? `${finalMessage} [Image attached: ${processedImages.length} file(s)]`
          : message;
        const savedUserMessage = await chatService.saveMessage(convId, 'user', messageToSave, { userId });
        if (!savedUserMessage.success) throw new Error('Failed to save user message');

        // 8. Load RAG context (domain-scoped)
        let relevantContext = '';
        try {
          if (effectiveDomain === 'career') {
            // Same scope as the Control API: published career Knowledge documents only.
            relevantContext = await loadChatKnowledgeContext({
              userId,
              isAdmin: false,
              query: message,
              domainSlug: 'career',
              includeShared: false,
              includeNotes: false,
              memories: false,
              publicDomain: true,
              documentsOnly: true,
              sharedUnitScope: true,
              careerPublishedOnly: true,
            });
          } else {
            // The chat agent has one memory: reads are not filtered by domain.
            // A bot reads by its memory mode (multi-bot PR 3).
            const scope = bot ? botMemoryScope(bot) : domainMemoryScope(effectiveDomain);
            relevantContext = await loadChatKnowledgeContext({
              userId,
              isAdmin: user.is_admin === true,
              query: message,
              domainSlug: scope.domainSlug,
              ...(bot && { includeShared: scope.includeShared, includeNotes: scope.includeNotes, memories: scope.memories }),
              publicDomain: PUBLIC_DOMAINS.includes(effectiveDomain),
            });
          }
        } catch (e) {
          if (effectiveDomain === 'career') {
            relevantContext = '';
            console.warn('[ChatRoute] Career Knowledge search failed; answering without context.');
          } else {
            console.log('[ChatRoute] RAG search failed:', e);
          }
        }

        // 9. Build enriched system message
        let skillContent = '';
        if (activeSkill) {
          try {
            skillContent = await skillsService.getEnrichedSkillContent(activeSkill.id, userId, message);
            console.log(`[ChatRoute] Loaded skill: ${activeSkill.name}`);
          } catch (e) {
            console.error('[ChatRoute] Skill content failed:', e);
          }
        }

        // Bots do not call paired Units yet (multi-bot PR 2).
        const federationOffered = !bot && canUseFederationTools({
          isAdmin: user.is_admin === true,
          domain: effectiveDomain,
        }) && await hasActivePeers();

        // Multi-bot PR 7: the default agent of an admin is the Manager of the bots.
        const managedBots = !bot && botsEnabled() && canUseManagerTools({ isAdmin: user.is_admin === true, domain: effectiveDomain })
          ? consultableBots(await listUnitAgents().catch(() => []))
          : [];
        const chatIdentity = bot ? null : await loadChatSoulIdentity(effectiveDomain, federationOffered, listActivePeerLabels);

        const isPublicDomain = PUBLIC_DOMAINS.includes(effectiveDomain);
        const enrichedSystemMessage = buildChatSystemPrompt({
          user,
          locale,
          domain: effectiveDomain,
          userLocation,
          timezone,
          tavilyConfigured: Boolean(tavilyApiKey),
          userInstructions,
          postContext,
          activeSkill,
          skillContent,
          ...(isPublicDomain ? { publicKnowledgeContext: relevantContext } : { relevantContext }),
          unitIdentity: bot
            ? botSoulIdentity(bot, await loadUnitProfile(), await listUnitAgents())
            : chatIdentity && managedBots.length > 0
              ? { ...chatIdentity, managedBots: managedBots.map((b) => ({ id: b.slug, name: b.displayName, emoji: b.emoji, role: b.role })) }
              : chatIdentity ?? undefined,
        });

        const activeTools = await resolveChatTools(activeSkill?.id, effectiveDomain, bot
          // No shell for bots until a code capability exists for them.
          ? { allowShell: false, allowFederation: false, bot: true, agentToolSettings: botToolSettings }
          : { allowShell: isShellAllowedFor(user), allowFederation: federationOffered, allowManager: managedBots.length > 0 });

        // Load conversation history and build messages array. Primary
        // conversations use the bounded window (segments + recent messages);
        // the just-saved user message is appended below, so drop it here.
        let history: Array<{ role: string; content: string }>;
        if (isPrimary) {
          history = await loadPrimaryPromptHistory(convId);
          const last = history[history.length - 1];
          if (last?.role === 'user' && last.content === messageToSave) history.pop();
        } else {
          history = await chatService.loadMessages(convId, userId);
        }
        const conversationMessages: Array<{
          role: string;
          content: string | any[];
          tool_call_id?: string;
          tool_calls?: any;
        }> = [
          { role: 'system', content: enrichedSystemMessage },
          ...history.map((m: any) => ({ role: m.role, content: m.content })),
        ];

        // Append the new user message (with multimodal content if images provided)
        if (processedImages && processedImages.length > 0) {
          const contentParts: any[] = [{ type: 'text', text: message }];

          // Add image URLs to the message so LLM knows them
          const imageUrls = processedImages.map(img => img.url);
          if (imageUrls.length > 0) {
            contentParts[0].text += `\n\n[Image URLs for reference: ${imageUrls.join(', ')}]`;
          }

          for (const img of processedImages) {
            contentParts.push({ type: 'image_url', image_url: { url: img.url } });
          }
          conversationMessages.push({ role: 'user', content: contentParts });
        } else {
          // Text-only message
          conversationMessages.push({ role: 'user', content: message });
        }

        const fullContent = await runChatPipeline({
          provider: chatModel.provider,
          modelBaseUrl,
          modelId: chatModel.modelId,
          temperature: chatModel.temperature,
          maxTokens: chatModel.maxTokens,
          fallbackModelId: chatModel.fallbackModelId,
          githubToken,
          googleApiKey,
          anthropicApiKey,
          openaiApiKey,
          tavilyApiKey,
          user,
          domain: effectiveDomain,
          conversationId: convId,
          message,
          locale,
          activeSkill,
          activeTools,
          messages: conversationMessages,
          emit: (event) => {
            const fallback = event as { type?: string; model?: unknown };
            if (fallback.type === 'model_fallback' && typeof fallback.model === 'string') {
              answeredBy = { id: fallback.model, fallback: true };
            }
            safeEnqueue(encode(event));
          },
          keepalive: () => writer.keepalive(),
          timeZone: timezone,
        });

        // 13. Save assistant message to DB, with the model that wrote it
        const savedAssistantMessage = await chatService.saveMessage(convId, 'assistant', fullContent, { userId, model: answeredBy });
        if (!savedAssistantMessage.success) throw new Error('Failed to save assistant message');

        // Track skill usage
        if (activeSkill) {
          try {
            await skillsService.completeSkillUsage(convId, true, undefined, 0);
          } catch (e) {
            console.error('[ChatRoute] Skill usage tracking failed:', e);
          }
        }

        if (releaseLock) { await releaseLock(); releaseLock = null; }
        if (isPrimary) {
          scheduleCompaction(convId, makeSegmentSummarizer({
            provider: chatModel.provider,
            baseUrl: modelBaseUrl,
            modelId: chatModel.modelId,
            githubToken,
            geminiToken: googleApiKey,
            anthropicToken: anthropicApiKey,
            openaiToken: openaiApiKey,
            userId,
            conversationId: convId,
            domain: effectiveDomain,
          }));
        }

        // 14. Signal completion
        safeEnqueue(encode({ type: 'done', conversationId: convId }));
        writer.close();
      } catch (error: any) {
        console.error('[ChatRoute] Caught error:', {
          message: error.message,
          code: error.code,
          stack: error.stack,
        });
        try {
          safeEnqueue(encode({ type: 'error', message: error.message || 'Internal server error' }));
          writer.close();
        } catch (closeError: any) {
          console.error('[ChatRoute] Failed to send error event (controller already closed):', closeError.message);
        }
      } finally {
        if (releaseLock) await releaseLock().catch(() => undefined);
        limitResult.lease.release();
      }
    },
  });

  return new Response(stream, {
    headers: {
      ...SSE_RESPONSE_HEADERS,
      ...limitResult.headers,
    },
  });
}
