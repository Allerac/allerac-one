import { z } from 'zod';
import {
  authenticationErrorResponse,
  requireCurrentUser,
} from '@/app/lib/auth-session';
import {
  isPrivateUnit,
  rejectCrossOriginRequest,
} from '@/app/lib/v2-private-units';
import {
  deletePrivateConversation,
  getAccessiblePrivateConversation,
  PRIVATE_CONVERSATION_MAX_TITLE_LENGTH,
  renamePrivateConversation,
} from '@/app/services/private/private-chat-access';

const renameSchema = z.object({
  title: z.string().trim().min(1).max(PRIVATE_CONVERSATION_MAX_TITLE_LENGTH),
});

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(_request: Request, context: RouteContext): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  try {
    const user = await requireCurrentUser();
    const { id } = await context.params;
    const conversation = await getAccessiblePrivateConversation(id, user);
    if (!conversation) {
      return Response.json({ error: 'Conversation not found' }, { status: 404 });
    }
    return Response.json({ conversation, aiBusy: conversation.aiBusy });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateConversationById] GET failed:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PATCH(request: Request, context: RouteContext): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  const csrf = rejectCrossOriginRequest(request);
  if (csrf) return csrf;

  try {
    const user = await requireCurrentUser();
    const { id } = await context.params;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsed = renameSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: 'validation_error', details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const result = await renamePrivateConversation(id, user, parsed.data.title);
    if (result.status === 'not_found') {
      return Response.json({ error: 'Conversation not found' }, { status: 404 });
    }
    if (result.status === 'forbidden') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    return Response.json({ conversation: result.conversation });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateConversationById] PATCH failed:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  const csrf = rejectCrossOriginRequest(request);
  if (csrf) return csrf;

  try {
    const user = await requireCurrentUser();
    const { id } = await context.params;
    const result = await deletePrivateConversation(id, user);
    if (result.status === 'not_found') {
      return Response.json({ error: 'Conversation not found' }, { status: 404 });
    }
    if (result.status === 'forbidden') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    return Response.json({ deleted: true });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateConversationById] DELETE failed:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}
