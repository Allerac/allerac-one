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
import {
  createPrivateConversation,
  listPrivateConversations,
  PRIVATE_CONVERSATION_MAX_TITLE_LENGTH,
  type PrivateConversationVisibility,
} from '@/app/services/private/private-chat-access';

const createConversationSchema = z.object({
  visibility: z.enum(['private', 'team']).default('private'),
  title: z.string().trim().max(PRIVATE_CONVERSATION_MAX_TITLE_LENGTH).optional(),
});

export async function GET(request: Request): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  try {
    const user = await requireCurrentUser();
    const url = new URL(request.url);
    const visParam = url.searchParams.get('visibility');
    let visibility: PrivateConversationVisibility | undefined;
    if (visParam === 'private' || visParam === 'team') {
      visibility = visParam;
    } else if (visParam !== null && visParam !== '') {
      return Response.json({ error: 'Invalid visibility filter' }, { status: 400 });
    }

    const conversations = await listPrivateConversations(user, { visibility });
    const privateConversations = conversations.filter((c) => c.visibility === 'private');
    const teamConversations = conversations.filter((c) => c.visibility === 'team');

    return Response.json({
      conversations,
      privateConversations,
      teamConversations,
    });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateConversations] GET failed:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: Request): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  const csrf = rejectCrossOriginRequest(request);
  if (csrf) return csrf;

  let limitResult: OperationLimitResult | null = null;
  try {
    const user = await requireCurrentUser();
    limitResult = await acquireOperationLimitAsync('conversation-create', user.id);
    if (!limitResult.allowed) {
      return Response.json(
        { error: 'rate_limited', retryAfterSeconds: limitResult.retryAfterSeconds },
        { status: 429, headers: limitResult.headers },
      );
    }

    let body: unknown = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }

    const parsed = createConversationSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: 'validation_error', details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const conversation = await createPrivateConversation(user, {
      visibility: parsed.data.visibility,
      title: parsed.data.title,
    });

    return Response.json({ conversation }, { status: 201 });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateConversations] POST failed:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  } finally {
    if (limitResult?.allowed) {
      limitResult.lease.release();
    }
  }
}
