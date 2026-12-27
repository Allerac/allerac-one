import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';
import { runWithTrace } from '@/app/lib/v1-traces';
import { isReleasesEnabled, resolveReleaseRuntime, runWithReleaseContext } from '@/app/lib/v1-releases';
import { getAgentPause, isAgentPauseEnabled } from '@/app/lib/v1-agent-page';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { ChatService } from '@/app/services/database/chat.service';
import { assertDomainAccess } from '@/app/lib/auth-session';
import { requireApiUser } from '../../../_lib/auth';
import { messageDto } from '../../../_lib/conversations';
import {
  attributeLatestUserMessage,
  currentKeyAttribution,
  runWithKeyAttribution,
} from '@/app/lib/v1-attribution';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../_lib/responses';
import { CHAT_PROVIDERS } from '@/app/services/chat/chat-request-parser';
import {
  getPublicChatMaxMessageLength,
  validateImageAttachments,
} from '@/app/services/chat/image-attachment-validation';
import {
  ChatConversationNotFoundError,
  ChatMessagePersistenceError,
  executeChatMessage,
} from '@/app/services/chat/chat-execution.service';
import { ChatProviderConfigurationError } from '@/app/services/chat/chat-runtime-context';
import { acquireOperationLimitAsync, type OperationLimitResult } from '@/app/lib/operation-limiter';
import { extractClientIp } from '@/app/lib/client-ip';
import { findModel, NoChatModelError, resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import { PUBLIC_DOMAINS } from '@/app/services/chat/chat-tool-registry';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import { domainRateLimitSettingsService } from '@/app/services/domains/domain-rate-limit-settings.service';
import { assertWithinSpendLimit, isSpendLimitExceededError } from '@/app/services/llm/spend-limit';
import {
  fallbackModelId,
  isBudgetFallbackEnabled,
  isMonthlySpendError,
  alertBudgetMode,
  noteNormalTurn,
  pauseMessage,
  runWithBudgetContext,
  setBudgetMode,
  type BudgetContext,
} from '@/app/lib/v1-budget';
import {
  isExternalLlmProvider,
  isPiinoEnabled,
  piinoRetryAfterHeader,
  PiinoUnavailableError,
  pseudonymizeText,
  REDACTION_UNAVAILABLE_PLACEHOLDER,
} from '@/app/services/privacy/piino-client';

const chatService = new ChatService();
const userSettingsService = new UserSettingsService();

// Anonymous website visitors share one service account per public domain — cap how
// long a single conversation can run so no visitor can turn one thread into an
// unbounded, ever-growing (and ever more expensive) context. See
// docs/domains/expose-agent-to-website.md.
const PUBLIC_DOMAIN_MAX_MESSAGES_PER_CONVERSATION = 40;

const sendMessageSchema = z.object({
  message: z.string().max(100_000).optional(),
  // Optional: omit to use the account's configured model (domain model → main
  // model → the Unit's default; see resolveChatModel below) instead of naming one.
  // Ignored for public domains, which always use the configured model.
  model: z.string().trim().min(1).max(200).optional(),
  provider: z.enum(CHAT_PROVIDERS).optional(),
  imageAttachments: z.array(z.object({
    url: z.string().max(8 * 1024 * 1024).refine(
      value => value.startsWith('data:image/') || value.startsWith('https://'),
      'Image attachments must be data:image or https URLs',
    ),
  })).max(5).optional(),
  preSelectedSkillId: z.string().uuid().optional(),
  defaultSkillName: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,49}$/).optional(),
  postContext: z.string().max(20_000).optional(),
  // Server-to-server callers (e.g. the website's Worker) have no browser session/cookie to read
  // locale from — let them state it explicitly. Falls back to the locale cookie, then 'en'.
  locale: z.string().trim().regex(/^[a-z]{2}(-[A-Z]{2})?$/).optional(),
}).refine(
  value => Boolean(value.message?.trim()) || Boolean(value.imageAttachments?.length),
  { message: 'Message or imageAttachments is required', path: ['message'] },
);

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  try {
    const user = await requireApiUser('chat:read', request);
    const { id } = await context.params;

    const conversation = await chatService.getConversationForUser(id, user.id);
    if (!conversation) {
      return apiError('not_found', 'Conversation not found', 404);
    }

    const messages = await chatService.loadMessages(id, user.id);
    return apiData({ messages: messages.map(messageDto) });
  } catch (error: unknown) {
    const authError = apiAuthError(error);
    if (authError) return authError;
    return apiInternalError('GET /api/v1/conversations/:id/messages failed', error);
  }
}

/** Additive meta.mode, only when the V1 budget flag is on. */
function budgetMeta(budget: BudgetContext): { meta?: { mode: string } } {
  return isBudgetFallbackEnabled() ? { meta: { mode: budget.mode } } : {};
}

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  // V1 per-key attribution: usage rows written while handling this request carry
  // the API key that sent the message. No-op unless the attribution flag is on.
  // V1 budget fallback: the monthly cap answers from the local model instead
  // of 429. No-op unless the budget flag is on.
  const budget: BudgetContext = { publicPath: true, mode: 'normal' };
  // V1 releases: each public answer records the release it used. No-op unless the releases flag is on.
  return runWithTrace(null, () => runWithReleaseContext({ releaseId: null }, () => runWithBudgetContext(budget, () => runWithKeyAttribution(
    { apiKeyId: null, source: 'public' },
    () => postMessage(request, context, budget),
  ))));
}

async function postMessage(request: Request, context: RouteContext, budget: BudgetContext): Promise<Response> {
  let limitResult: OperationLimitResult | null = null;
  let limitDomain: string | null = null;
  let limitLocale: string | undefined;
  let publicLimitResult: OperationLimitResult | null = null;
  let ipLimitResult: OperationLimitResult | null = null;
  try {
    const user = await requireApiUser('chat:write', request);
    const { id } = await context.params;
    const parsed = sendMessageSchema.safeParse(await request.json());
    if (!parsed.success) {
      return apiError('validation_error', 'Invalid message payload', 400, parsed.error.flatten());
    }

    const conversation = await chatService.getConversationForUser(id, user.id);
    if (!conversation) {
      return apiError('not_found', 'Conversation not found', 404);
    }

    const domain = conversation.domain_slug ?? 'chat';
    limitDomain = domain;
    await assertDomainAccess({
      id: user.id,
      email: user.email,
      name: user.name,
      is_admin: user.isAdmin,
      created_at: new Date(),
    }, domain);

    if (isAgentPauseEnabled()) {
      const pause = await getAgentPause(domain);
      if (pause.paused) {
        const cookieStore = await cookies();
        const requestLocale = parsed.data.locale ?? cookieStore.get('locale')?.value;
        const msg = pause.customMessage?.trim() || pauseMessage(requestLocale);
        return apiData({
          conversationId: id,
          message: { id: null, role: 'assistant', content: msg, createdAt: new Date().toISOString() },
          meta: { mode: 'paused' },
        }, { status: 201 });
      }
    }

    const isPublicDomain = PUBLIC_DOMAINS.includes(domain);

    if (isPublicDomain && (
      parsed.data.preSelectedSkillId
      || parsed.data.defaultSkillName
      || parsed.data.postContext
    )) {
      return apiError(
        'validation_error',
        'Skill selection and post context are not allowed for public domains',
        400,
      );
    }

    if (isPublicDomain) {
      if (parsed.data.imageAttachments?.length) {
        return apiError(
          'invalid_request',
          'Attachments are not supported on public domains',
          400,
        );
      }

      const maxPublicMessageLength = getPublicChatMaxMessageLength();
      if ((parsed.data.message?.length ?? 0) > maxPublicMessageLength) {
        return apiError(
          'invalid_request',
          `Message exceeds maximum length of ${maxPublicMessageLength} characters`,
          400,
        );
      }
    } else if (parsed.data.imageAttachments?.length) {
      const imageCheck = validateImageAttachments(parsed.data.imageAttachments);
      if (!imageCheck.ok) {
        return apiError('invalid_request', imageCheck.error, 400);
      }
    }

    if (isPublicDomain) {
      const existingCount = await chatService.countMessages(id);
      if (existingCount >= PUBLIC_DOMAIN_MAX_MESSAGES_PER_CONVERSATION) {
        return apiError(
          'conversation_limit_reached',
          'This conversation has reached its message limit. Please start a new conversation.',
          403,
        );
      }
    }

    const apiKeyId = user.apiKeyId ?? currentKeyAttribution()?.apiKeyId ?? null;
    const chatRateSubject = apiKeyId ? `key:${apiKeyId}` : user.id;
    limitResult = await acquireOperationLimitAsync('chat', chatRateSubject);
    if (!limitResult.allowed) {
      const code = limitResult.reason === 'concurrency' ? 'concurrency_limited' : 'rate_limited';
      const message = limitResult.reason === 'concurrency'
        ? 'Too many concurrent chat operations'
        : 'Chat rate limit exceeded';
      return Response.json(
        {
          error: {
            code,
            message,
            details: { retryAfterSeconds: limitResult.retryAfterSeconds },
          },
        },
        { status: 429, headers: limitResult.headers },
      );
    }

    const clientIp = extractClientIp(request.headers);
    if (isPublicDomain && clientIp) {
      ipLimitResult = await acquireOperationLimitAsync('public-chat-ip', `ip:${domain}:${clientIp}`);
      if (!ipLimitResult.allowed) {
        const code = ipLimitResult.reason === 'concurrency' ? 'concurrency_limited' : 'rate_limited';
        const message = ipLimitResult.reason === 'concurrency'
          ? 'Too many concurrent chat operations'
          : 'Chat rate limit exceeded';
        return Response.json(
          {
            error: {
              code,
              message,
              details: { retryAfterSeconds: ipLimitResult.retryAfterSeconds },
            },
          },
          { status: 429, headers: ipLimitResult.headers },
        );
      }
    }

    // Extra daily volume cap for public domains — every anonymous visitor shares this
    // one service account, so 'chat's per-minute window alone doesn't stop sustained
    // traffic from running up real LLM spend over a day.
    let domainRateLimitSettings: Awaited<ReturnType<typeof domainRateLimitSettingsService.get>> | null = null;
    if (isPublicDomain) {
      domainRateLimitSettings = await domainRateLimitSettingsService.get(domain);
      const override = domainRateLimitSettingsService.toOverride(domainRateLimitSettings);
      publicLimitResult = await acquireOperationLimitAsync('public-chat', user.id, Date.now(), override);
      if (!publicLimitResult.allowed) {
        // `finally` below releases the already-acquired 'chat' lease.
        return Response.json(
          {
            error: {
              code: 'rate_limited',
              message: 'Daily chat volume limit exceeded for this domain',
              details: { retryAfterSeconds: publicLimitResult.retryAfterSeconds },
            },
          },
          { status: 429, headers: publicLimitResult.headers },
        );
      }

      // Fire-and-forget: never let alert delivery affect the chat response.
      const usage = domainRateLimitSettingsService.usageFromSettings(domainRateLimitSettings, user.id);
      void domainRateLimitSettingsService.checkAndAlert(domain, usage, domainRateLimitSettings);
    }

    // Public domains are reached by anonymous website visitors through public
    // API keys, so they always answer with the unit's configured model. A
    // model/provider named in the request is only honoured for other domains
    // (for example the CLI).
    const callerModelAllowed = !isPublicDomain;
    let modelId = callerModelAllowed ? parsed.data.model : undefined;
    let provider = callerModelAllowed ? parsed.data.provider : undefined;
    if ((!modelId || !provider) && isReleasesEnabled()) {
      const releaseRuntime = await resolveReleaseRuntime(domain);
      const releaseModel = findModel(releaseRuntime?.model?.primaryModelId);
      if (releaseModel) {
        modelId = releaseModel.id;
        provider = releaseModel.provider as typeof provider;
      }
    }
    if (!modelId || !provider) {
      // No model named: the account's configured one (domain model → main model
      // → the Unit's default; see services/llm/chat-model-resolver.ts).
      try {
        const configured = await resolveChatModel({ userId: user.id, domainSlug: domain });
        modelId = configured.modelId;
        provider = configured.provider;
      } catch (error) {
        if (!(error instanceof NoChatModelError)) throw error;
        return apiError('provider_not_configured', error.message, 422);
      }
    }

    // Tagged '[ChatRoute]' (same context the internal /api/chat route uses) so this
    // shows up under the /logs viewer's existing "CHAT" filter — previously this
    // endpoint (used by the CLI and public-facing domains like alleracweb/openworld)
    // logged nothing at all, making it impossible to see which model actually
    // answered a given request.
    const providerLabel = provider === 'ollama' ? `● LOCAL · ${modelId}` : `◌ ${provider} · ${modelId}`;
    console.log(`[ChatRoute] ► ${domain} — ${providerLabel} (api-v1)`);

    const cookieStore = await cookies();
    // API-key callers (e.g. the CLI) send no session cookies at all, so the
    // locale cookie is never present for them — fall back to the account's
    // saved language (user_settings.language, set via the Hub's language
    // picker) before defaulting to English, so non-browser clients still get
    // the right language instead of silently always landing on 'en'.
    const cookieLocale = cookieStore.get('locale')?.value;
    let rawLocale = parsed.data.locale || cookieLocale;
    if (!rawLocale) {
      const settings = await userSettingsService.loadUserSettings(user.id);
      rawLocale = settings?.language || 'en';
    }
    // prompt-builder.ts only recognizes bare 2-letter codes (LANGUAGE_NAMES) — strip any
    // region suffix (e.g. the website's 'pt-BR' -> 'pt') or the language instruction silently
    // falls back to English.
    const locale = rawLocale.split('-')[0];
    limitLocale = locale;
    const rawUserMessage = parsed.data.message || 'What do you see in this image?';
    let llmUserMessage = rawUserMessage;
    let persistedUserMessage: string | undefined;

    if (isPublicDomain && isPiinoEnabled()) {
      try {
        const masked = await pseudonymizeText({
          text: rawUserMessage,
          mappingId: id,
          maskOrganizations: false,
        });
        llmUserMessage = masked.text;
        persistedUserMessage = masked.text;
      } catch (piinoError) {
        const reason = piinoError instanceof PiinoUnavailableError
          ? `${piinoError.code}${piinoError.status ? `:${piinoError.status}` : ''}`
          : 'unexpected_error';

        // If monthly budget fallback to local Ollama is already active, route
        // directly to local Ollama so no data leaves the server.
        if (isExternalLlmProvider(provider) && isBudgetFallbackEnabled()) {
          const localFallbackModel = fallbackModelId();
          if (localFallbackModel) {
            try {
              await assertWithinSpendLimit(domain, provider ?? '');
            } catch (spendError) {
              if (isMonthlySpendError(spendError)) {
                modelId = localFallbackModel;
                provider = 'ollama';
                setBudgetMode('fallback');
                void alertBudgetMode(domain, 'fallback');
              }
            }
          }
        }

        if (isExternalLlmProvider(provider)) {
          console.error(
            '[PIIno] Privacy service unavailable for external provider (%s) on public domain "%s" (%s); failing closed.',
            provider ?? 'unknown',
            domain,
            reason,
          );
          const retryAfter = piinoError instanceof PiinoUnavailableError
            ? piinoRetryAfterHeader(piinoError.retryAfter)
            : piinoRetryAfterHeader();
          return Response.json(
            {
              error: 'service_unavailable',
              message: 'Privacy protection service is temporarily unavailable. Please try again shortly.',
            },
            { status: 503, headers: { 'Retry-After': retryAfter } },
          );
        }

        console.warn(
          '[PIIno] Privacy service unavailable for local provider (%s) on public domain "%s" (%s); continuing locally and persisting redaction placeholder.',
          provider,
          domain,
          reason,
        );
        persistedUserMessage = REDACTION_UNAVAILABLE_PLACEHOLDER;
      }
    }

    const events: Array<Record<string, any>> = [];
    const result = await executeChatMessage({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        is_admin: user.isAdmin,
        created_at: new Date(),
      },
      conversationId: id,
      domain,
      message: llmUserMessage,
      ...(persistedUserMessage !== undefined ? { persistedMessage: persistedUserMessage } : {}),
      modelId,
      provider,
      locale,
      imageAttachments: parsed.data.imageAttachments,
      preSelectedSkillId: parsed.data.preSelectedSkillId,
      defaultSkillName: parsed.data.defaultSkillName,
      postContext: parsed.data.postContext,
      emit: event => events.push(event),
    });

    await attributeLatestUserMessage(id, currentKeyAttribution()?.apiKeyId ?? null);

    if (budget.mode === 'normal' && isBudgetFallbackEnabled()) noteNormalTurn(domain);
    return apiData({
      message: {
        conversationId: result.conversationId,
        role: 'assistant',
        content: result.content,
      },
      events,
      ...budgetMeta(budget),
    }, { status: 201, headers: limitResult.headers });
  } catch (error: unknown) {
    const authError = apiAuthError(error);
    if (authError) return authError;
    if (error instanceof ChatConversationNotFoundError) {
      return apiError('not_found', 'Conversation not found', 404);
    }
    if (error instanceof ChatProviderConfigurationError) {
      return apiError('provider_not_configured', error.message, 422);
    }
    if (error instanceof ChatMessagePersistenceError) {
      return apiError('message_persistence_failed', error.message, 500);
    }
    // Budget fallback: the monthly cap is answered with a pause-style message
    // when the local fallback could not answer (not configured or failing).
    if (isBudgetFallbackEnabled() && (isMonthlySpendError(error) || budget.mode === 'fallback')) {
      setBudgetMode('paused');
      await alertBudgetMode(limitDomain ?? 'unknown', 'paused');
      const paused = pauseMessage(limitLocale);
      // Saved like a normal assistant reply, so the conversation shows it.
      try {
        await chatService.saveMessage((await context.params).id, 'assistant', paused);
      } catch (saveError) {
        console.error('[v1-budget] Could not save the paused reply:', saveError);
      }
      return apiData({
        message: { conversationId: (await context.params).id, role: 'assistant', content: paused },
        events: [],
        ...budgetMeta(budget),
      }, { status: 201, headers: limitResult?.headers });
    }
    if (isSpendLimitExceededError(error)) {
      return apiError('spend_limit_exceeded', error.message, 429, { window: error.window });
    }
    return apiInternalError('POST /api/v1/conversations/:id/messages failed', error);
  } finally {
    if (limitResult?.allowed) {
      limitResult.lease.release();
    }
    if (publicLimitResult?.allowed) {
      publicLimitResult.lease.release();
    }
    if (ipLimitResult?.allowed) {
      ipLimitResult.lease.release();
    }
  }
}
