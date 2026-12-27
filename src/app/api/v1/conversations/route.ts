import { privateUnitBlockedResponse } from '@/app/lib/v2-private-units';
import { z } from 'zod';
import { ChatService } from '@/app/services/database/chat.service';
import { assertDomainAccess } from '@/app/lib/auth-session';
import { requireApiUser } from '../_lib/auth';
import { conversationDto } from '../_lib/conversations';
import { attributeConversation, currentKeyAttribution, runWithKeyAttribution } from '@/app/lib/v1-attribution';
import { apiAuthError, apiData, apiError, apiInternalError } from '../_lib/responses';
import { acquireOperationLimitAsync, type OperationLimitResult } from '@/app/lib/operation-limiter';
import { extractClientIp } from '@/app/lib/client-ip';

const chatService = new ChatService();

const listQuerySchema = z.object({
  domainSlug: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(200),
  domainSlug: z.string().trim().min(1).optional(),
});

export async function GET(request: Request): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  try {
    const user = await requireApiUser('chat:read', request);
    const parsed = listQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) {
      return apiError('validation_error', 'Invalid conversation filters', 400, parsed.error.flatten());
    }

    const conversations = await chatService.loadConversations(user.id, parsed.data.domainSlug);
    const limited = conversations.slice(0, parsed.data.limit ?? 50);
    return apiData({ conversations: limited.map(conversationDto) });
  } catch (error: unknown) {
    const authError = apiAuthError(error);
    if (authError) return authError;
    return apiInternalError('GET /api/v1/conversations failed', error);
  }
}

export async function POST(request: Request): Promise<Response> {
  const _privateBlocked = privateUnitBlockedResponse(403);
  if (_privateBlocked) return _privateBlocked;
  return runWithKeyAttribution(
    { apiKeyId: null, source: 'public' },
    () => createConversation(request),
  );
}

async function createConversation(request: Request): Promise<Response> {
  let keyLimitResult: OperationLimitResult | null = null;
  let ipLimitResult: OperationLimitResult | null = null;
  try {
    const user = await requireApiUser('chat:write', request);
    const parsed = createConversationSchema.safeParse(await request.json());
    if (!parsed.success) {
      return apiError('validation_error', 'Invalid conversation payload', 400, parsed.error.flatten());
    }

    const domainSlug = parsed.data.domainSlug ?? 'chat';
    await assertDomainAccess({
      id: user.id,
      is_admin: user.isAdmin,
    }, domainSlug);

    const apiKeyId = user.apiKeyId ?? currentKeyAttribution()?.apiKeyId ?? null;
    const rateSubject = apiKeyId ? `key:${apiKeyId}` : user.id;
    keyLimitResult = await acquireOperationLimitAsync('conversation-create', rateSubject);
    if (!keyLimitResult.allowed) {
      const code = keyLimitResult.reason === 'concurrency' ? 'concurrency_limited' : 'rate_limited';
      const message = keyLimitResult.reason === 'concurrency'
        ? 'Too many concurrent conversation requests'
        : 'Conversation creation rate limit exceeded';
      return Response.json(
        {
          error: {
            code,
            message,
            details: { retryAfterSeconds: keyLimitResult.retryAfterSeconds },
          },
        },
        { status: 429, headers: keyLimitResult.headers },
      );
    }

    const clientIp = extractClientIp(request.headers);
    if (clientIp) {
      ipLimitResult = await acquireOperationLimitAsync('conversation-create-ip', `ip:${domainSlug}:${clientIp}`);
      if (!ipLimitResult.allowed) {
        const code = ipLimitResult.reason === 'concurrency' ? 'concurrency_limited' : 'rate_limited';
        const message = ipLimitResult.reason === 'concurrency'
          ? 'Too many concurrent conversation requests'
          : 'Conversation creation rate limit exceeded';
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

    const id = await chatService.createConversation(
      user.id,
      parsed.data.title,
      domainSlug,
    );

    if (!id) {
      return apiError('internal_error', 'Failed to create conversation', 500);
    }

    await attributeConversation(id, apiKeyId);

    const conversation = await chatService.getConversationForUser(id, user.id);
    return apiData({
      conversation: conversation ? conversationDto(conversation) : {
        id,
        title: parsed.data.title,
        domainSlug,
        pinned: false,
        createdAt: null,
        updatedAt: null,
      },
    }, { status: 201, headers: keyLimitResult.headers });
  } catch (error: unknown) {
    const authError = apiAuthError(error);
    if (authError) return authError;
    return apiInternalError('POST /api/v1/conversations failed', error);
  } finally {
    if (keyLimitResult?.allowed) {
      keyLimitResult.lease.release();
    }
    if (ipLimitResult?.allowed) {
      ipLimitResult.lease.release();
    }
  }
}
