import {
  authenticationErrorResponse,
  requireCurrentUser,
} from '@/app/lib/auth-session';
import {
  isPrivateUnit,
  rejectCrossOriginRequest,
} from '@/app/lib/v2-private-units';
import { deletePrivateKnowledgeDocument } from '@/app/services/private/private-knowledge.service';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };

export async function DELETE(request: Request, context: Context): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  const csrf = rejectCrossOriginRequest(request);
  if (csrf) return csrf;

  try {
    const user = await requireCurrentUser();
    const { id } = await context.params;
    const result = await deletePrivateKnowledgeDocument(user, id);

    if (result.status === 'invalid_id') {
      return Response.json({ error: 'Invalid document id' }, { status: 400 });
    }
    if (result.status === 'not_found') {
      return Response.json({ error: 'Document not found' }, { status: 404 });
    }
    if (result.status === 'forbidden') {
      return Response.json({ error: 'You can only delete files you uploaded.' }, { status: 403 });
    }

    return Response.json({ deleted: true });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateKnowledge] DELETE failed:', error instanceof Error ? error.message : 'Unknown error');
    return Response.json({ error: 'Failed to delete document.' }, { status: 500 });
  }
}
