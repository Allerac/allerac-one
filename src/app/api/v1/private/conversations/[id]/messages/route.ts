import { cookies } from 'next/headers';
import { z } from 'zod';
import {
  authenticationErrorResponse,
  requireCurrentUser,
} from '@/app/lib/auth-session';
import {
  isPrivateUnit,
  rejectCrossOriginRequest,
} from '@/app/lib/v2-private-units';
import { acquireOperationLimitAsync, type OperationLimitResult } from '@/app/lib/operation-limiter';
import { runWithTrace } from '@/app/lib/v1-traces';
import {
  isReleasesEnabled,
  resolveReleaseRuntime,
  runWithReleaseContext,
} from '@/app/lib/v1-releases';
import {
  isBudgetFallbackEnabled,
  runWithBudgetContext,
  type BudgetContext,
} from '@/app/lib/v1-budget';
import {
  findModel,
  NoChatModelError,
  resolveChatModel,
} from '@/app/services/llm/chat-model-resolver';
import { isSpendLimitExceededError } from '@/app/services/llm/spend-limit';
import { ChatProviderConfigurationError } from '@/app/services/chat/chat-runtime-context';
import type { ChatProvider } from '@/app/services/chat/chat-request-parser';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import {
  acquireTeamAiLease,
  getAccessiblePrivateConversation,
  loadPrivateMessages,
  releaseTeamAiLease,
  savePrivateMessage,
} from '@/app/services/private/private-chat-access';
import {
  detectAtAiMention,
  executePrivateChatTurn,
  PrivateConversationNotFoundError,
  PrivatePiinoUnavailableError,
} from '@/app/services/private/private-chat-execution.service';

const userSettingsService = new UserSettingsService();

const sendPrivateMessageSchema = z.object({
  message: z.string().trim().min(1, 'Message is required').max(50_000),
  askAi: z.boolean().optional(),
  locale: z.string().trim().regex(/^[a-z]{2}(-[A-Z]{2})?$/).optional(),
});

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  try {
    const user = await requireCurrentUser();
    const { id } = await context.params;
    const url = new URL(request.url);
    const after = url.searchParams.get('after');

    const loaded = await loadPrivateMessages(id, user, { after });
    if (!loaded) {
      return Response.json({ error: 'Conversation not found' }, { status: 404 });
    }

    return Response.json({
      conversationId: id,
      messages: loaded.messages,
      aiBusy: loaded.aiBusy,
    });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateMessages] GET failed:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  const csrf = rejectCrossOriginRequest(request);
  if (csrf) return csrf;

  const budget: BudgetContext = { publicPath: true, mode: 'normal' };
  return runWithTrace(null, () =>
    runWithReleaseContext({ releaseId: null }, () =>
      runWithBudgetContext(budget, () => handlePostPrivateMessage(request, context, budget)),
    ),
  );
}

async function handlePostPrivateMessage(
  request: Request,
  context: RouteContext,
  budget: BudgetContext,
): Promise<Response> {
  let limitResult: OperationLimitResult | null = null;
  let leaseToken: string | null = null;
  let leaseConversationId: string | null = null;

  try {
    const user = await requireCurrentUser();
    const { id } = await context.params;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsed = sendPrivateMessageSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: 'validation_error', details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const conversation = await getAccessiblePrivateConversation(id, user);
    if (!conversation) {
      return Response.json({ error: 'Conversation not found' }, { status: 404 });
    }

    limitResult = await acquireOperationLimitAsync('chat', user.id);
    if (!limitResult.allowed) {
      return Response.json(
        {
          error: limitResult.reason === 'concurrency' ? 'concurrency_limited' : 'rate_limited',
          retryAfterSeconds: limitResult.retryAfterSeconds,
        },
        { status: 429, headers: limitResult.headers },
      );
    }

    const rawMessage = parsed.data.message;
    const isTeamChat = conversation.visibility === 'team';
    const shouldInvokeAi = isTeamChat
      ? parsed.data.askAi === true || detectAtAiMention(rawMessage)
      : true;

    // Regular team chat message without AI invocation: persist and return immediately.
    if (isTeamChat && !shouldInvokeAi) {
      const userMessage = await savePrivateMessage(id, user, {
        role: 'user',
        content: rawMessage,
        authorUserId: user.id,
        aiInvoked: false,
      });
      if (!userMessage) {
        return Response.json({ error: 'Conversation not found' }, { status: 404 });
      }
      return Response.json(
        {
          conversationId: id,
          userMessage,
          assistantMessage: null,
          aiInvoked: false,
        },
        { status: 201 },
      );
    }

    // Team AI invocation: acquire per-conversation lease so only one AI reply runs at a time.
    if (isTeamChat) {
      const lease = await acquireTeamAiLease(id);
      if (!lease) {
        return Response.json(
          {
            error: 'ai_busy',
            message: 'AI is replying to another message.',
          },
          { status: 409 },
        );
      }
      leaseToken = lease.token;
      leaseConversationId = id;
    }

    const domain = conversation.domainSlug || 'chat';
    let modelId: string | undefined;
    let provider: ChatProvider | undefined;

    if (isReleasesEnabled()) {
      const releaseRuntime = await resolveReleaseRuntime(domain);
      const releaseModel = findModel(releaseRuntime?.model?.primaryModelId);
      if (releaseModel) {
        modelId = releaseModel.id;
        provider = releaseModel.provider as ChatProvider;
      }
    }

    if (!modelId || !provider) {
      try {
        const configured = await resolveChatModel({ userId: user.id, domainSlug: domain });
        modelId = configured.modelId;
        provider = configured.provider;
      } catch (error) {
        if (error instanceof NoChatModelError) {
          return Response.json(
            { error: 'provider_not_configured', message: error.message },
            { status: 422 },
          );
        }
        throw error;
      }
    }

    const cookieStore = await cookies();
    let rawLocale = parsed.data.locale || cookieStore.get('locale')?.value;
    if (!rawLocale) {
      const settings = await userSettingsService.loadUserSettings(user.id).catch(() => null);
      rawLocale = settings?.language || 'en';
    }
    const locale = (rawLocale || 'en').split('-')[0];

    const result = await executePrivateChatTurn({
      user,
      conversation,
      message: rawMessage,
      aiInvoked: true,
      modelId,
      provider,
      locale,
      budget,
    });

    return Response.json(
      {
        conversationId: result.conversationId,
        userMessage: result.userMessage,
        assistantMessage: result.assistantMessage,
        aiInvoked: true,
        ...(isBudgetFallbackEnabled() ? { meta: { mode: budget.mode } } : {}),
      },
      { status: 201 },
    );
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;

    if (error instanceof PrivateConversationNotFoundError) {
      return Response.json({ error: 'Conversation not found' }, { status: 404 });
    }
    if (error instanceof PrivatePiinoUnavailableError) {
      return Response.json(
        { error: 'privacy_unavailable', message: error.message },
        { status: 503, headers: { 'Retry-After': error.retryAfter } },
      );
    }
    if (error instanceof ChatProviderConfigurationError) {
      return Response.json(
        { error: 'provider_not_configured', message: error.message },
        { status: 422 },
      );
    }
    if (isSpendLimitExceededError(error)) {
      return Response.json(
        { error: 'spend_limit_exceeded', message: 'Workspace usage limit exceeded. Please try again later.' },
        { status: 429 },
      );
    }

    console.error('[PrivateMessages] POST failed:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  } finally {
    if (leaseConversationId && leaseToken) {
      await releaseTeamAiLease(leaseConversationId, leaseToken).catch((releaseError) => {
        console.error('[PrivateMessages] Failed to release team AI lease:', releaseError);
      });
    }
    if (limitResult?.allowed) {
      limitResult.lease.release();
    }
  }
}
