import {
  authenticationErrorResponse,
  requireCurrentUser,
} from '@/app/lib/auth-session';
import { isPrivateUnit } from '@/app/lib/v2-private-units';
import { loadPrivateMessages } from '@/app/services/private/private-chat-access';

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
    console.error('[PrivatePoll] GET failed:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}
