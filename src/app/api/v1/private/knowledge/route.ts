import {
  authenticationErrorResponse,
  requireCurrentUser,
} from '@/app/lib/auth-session';
import {
  isPrivateUnit,
  rejectCrossOriginRequest,
} from '@/app/lib/v2-private-units';
import {
  acquireOperationLimitAsync,
  type OperationLimitResult,
} from '@/app/lib/operation-limiter';
import {
  listPrivateKnowledgeDocuments,
  uploadPrivateKnowledgeDocument,
} from '@/app/services/private/private-knowledge.service';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  try {
    const user = await requireCurrentUser();
    const documents = await listPrivateKnowledgeDocuments(user);
    return Response.json({ documents });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateKnowledge] GET failed:', error instanceof Error ? error.message : 'Unknown error');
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
    limitResult = await acquireOperationLimitAsync('private-knowledge-upload', user.id);
    if (!limitResult.allowed) {
      return Response.json(
        { error: 'Too many uploads right now. Please try again in a few minutes.', code: 'rate_limited' },
        { status: 429, headers: limitResult.headers },
      );
    }

    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      return Response.json({ error: 'Invalid multipart upload request.', code: 'validation_error' }, { status: 400 });
    }

    const file = formData.get('file');
    if (!file || !(file instanceof File)) {
      return Response.json({ error: 'A file is required.', code: 'validation_error' }, { status: 400 });
    }

    const result = await uploadPrivateKnowledgeDocument(user, file);
    if (result.status === 'error') {
      return Response.json({ error: result.error, code: result.code }, { status: result.httpStatus });
    }

    return Response.json(
      { documentId: result.documentId, documents: result.documents },
      { status: 201 },
    );
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateKnowledge] POST failed:', error instanceof Error ? error.message : 'Unknown error');
    return Response.json({ error: 'Could not upload and index this file.' }, { status: 500 });
  } finally {
    if (limitResult?.allowed) {
      limitResult.lease.release();
    }
  }
}
