import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { DocumentService } from '@/app/services/rag/document.service';
import { EmbeddingService } from '@/app/services/rag/embedding.service';
import { isKnowledgeManaged, latestReindexJob, listKnowledgeSources } from '@/app/lib/v1-knowledge';
import { requireKnowledgeAdmin } from './_guard';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

const MAX_BYTES = 20 * 1024 * 1024;

/** Lists the knowledge sources of one agent, with draft and published state. */
export async function GET(_request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;
    const list = await listKnowledgeSources(domain);
    return apiData({ knowledge: { ...list, reindex: await latestReindexJob(domain) } });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('GET knowledge failed', error);
  }
}

/**
 * Adds a source to the draft knowledge: multipart with a file, or JSON
 * { title, text } for a written note-like text. Processing finishes before
 * the response, so the source is staged in the draft when it returns.
 */
export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireKnowledgeAdmin(domain);
    if (admin instanceof Response) return admin;
    if (!(await isKnowledgeManaged(domain))) {
      return apiError('not_managed', 'Publish the agent instructions once before managing its knowledge.', 409);
    }
    const service = new DocumentService(new EmbeddingService());
    let file: File;
    if ((request.headers.get('content-type') ?? '').includes('application/json')) {
      const body = await request.json().catch(() => ({})) as { title?: unknown; text?: unknown };
      const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : 'note.txt';
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text.trim()) return apiError('validation_error', 'text is required', 400);
      file = new File([text], title.endsWith('.txt') || title.endsWith('.md') ? title : `${title}.txt`, { type: 'text/plain' });
    } else {
      const form = await request.formData();
      const f = form.get('file');
      if (!f || !(f instanceof File)) return apiError('validation_error', 'file is required', 400);
      file = f;
    }
    if (file.size > MAX_BYTES) return apiError('validation_error', 'Document is too large. Maximum size is 20 MB.', 400);
    const text = await service.extractTextFromFile(file);
    const documentId = await service.createDocumentRecord(file, admin.id, domain);
    await service.processDocumentContent(documentId, text);
    return apiData({ knowledge: await listKnowledgeSources(domain), documentId }, { status: 201 });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST knowledge failed', error);
  }
}
