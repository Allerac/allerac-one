import pool from '@/app/clients/db';
import type { User } from '@/app/services/auth/auth.service';
import { DocumentService } from '@/app/services/rag/document.service';
import { EmbeddingService } from '@/app/services/rag/embedding.service';
import { ensureInitialPrivateRelease } from '@/app/lib/v1-releases';
import { isValidUuid, resolvePrivateUnitDomain } from './private-chat-access';
import { recordMemberAudit } from './private-invites.service';

export const PRIVATE_KNOWLEDGE_ALLOWED_EXTENSIONS = ['.txt', '.md', '.pdf'] as const;
export const PRIVATE_KNOWLEDGE_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB

function positiveIntEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getPrivateKnowledgeMaxDocsPerMember(): number {
  return positiveIntEnv('PRIVATE_KNOWLEDGE_MAX_DOCS_PER_MEMBER', 50);
}

export function getPrivateKnowledgeMaxBytesPerMember(): number {
  return positiveIntEnv('PRIVATE_KNOWLEDGE_MAX_BYTES_PER_MEMBER', 100 * 1024 * 1024); // 100 MB
}

export interface PrivateKnowledgeDocument {
  id: string;
  filename: string;
  fileType: string;
  fileSize: number;
  uploadedBy: string;
  uploadedByName: string;
  isOwn: boolean;
  createdAt: string;
}

export type PrivateKnowledgeUploadValidationResult =
  | { ok: true; extension: string }
  | { ok: false; status: 400 | 413; code: string; error: string };

export function validatePrivateKnowledgeFile(file: Pick<File, 'name' | 'size'>): PrivateKnowledgeUploadValidationResult {
  const filename = (file.name ?? '').trim();
  const dotIdx = filename.lastIndexOf('.');
  const ext = dotIdx >= 0 ? filename.slice(dotIdx).toLowerCase() : '';
  if (!PRIVATE_KNOWLEDGE_ALLOWED_EXTENSIONS.includes(ext as (typeof PRIVATE_KNOWLEDGE_ALLOWED_EXTENSIONS)[number])) {
    return {
      ok: false,
      status: 400,
      code: 'unsupported_file_type',
      error: 'Only .txt, .md, and .pdf files are supported.',
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      ok: false,
      status: 400,
      code: 'empty_file',
      error: 'File is empty.',
    };
  }
  if (file.size > PRIVATE_KNOWLEDGE_MAX_FILE_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'file_too_large',
      error: 'File is too large. Maximum size is 20 MB.',
    };
  }
  return { ok: true, extension: ext };
}

function formatUploaderName(name: unknown, email: unknown): string {
  if (typeof name === 'string' && name.trim()) return name.trim();
  if (typeof email === 'string' && email.trim()) {
    const local = email.trim().split('@')[0];
    return local || email.trim();
  }
  return 'Member';
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

/**
 * Lists all active collaborative knowledge documents for the Private Unit's domain.
 * Excludes notes, tickets, and tombstoned sources.
 */
export async function listPrivateKnowledgeDocuments(
  currentUser: Pick<User, 'id'>,
  domain: string = resolvePrivateUnitDomain(),
): Promise<PrivateKnowledgeDocument[]> {
  const res = await pool.query(
    `SELECT d.id, d.filename, d.file_type, d.file_size, d.uploaded_by, d.uploaded_at,
            u.name AS uploader_name, u.email AS uploader_email
     FROM documents d
     LEFT JOIN users u ON u.id = d.uploaded_by
     WHERE d.domain_slug = $1
       AND d.source_type IN ('upload', 'crawler')
       AND d.status = 'completed'
       AND NOT EXISTS (
         SELECT 1 FROM knowledge_source_tombstones t WHERE t.document_id = d.id
       )
     ORDER BY d.uploaded_at DESC`,
    [domain],
  );

  return res.rows.map((row: Record<string, unknown>) => {
    const uploadedBy = String(row.uploaded_by ?? '');
    return {
      id: String(row.id),
      filename: String(row.filename ?? ''),
      fileType: String(row.file_type ?? ''),
      fileSize: Number(row.file_size ?? 0),
      uploadedBy,
      uploadedByName: formatUploaderName(row.uploader_name, row.uploader_email),
      isOwn: uploadedBy === currentUser.id,
      createdAt: toIso(row.uploaded_at),
    };
  });
}

export type PrivateKnowledgeUploadResult =
  | { status: 'ok'; documentId: string; documents: PrivateKnowledgeDocument[] }
  | { status: 'error'; httpStatus: 400 | 413 | 429; code: string; error: string };

/**
 * Uploads and immediately indexes a document into the Private Unit's shared
 * knowledge base. Auto-bootstraps the initial release if needed so uploads
 * never fail with 409, and enforces strict file whitelist + per-member quotas.
 */
export async function uploadPrivateKnowledgeDocument(
  currentUser: Pick<User, 'id'>,
  file: File,
  options: {
    domain?: string;
    documentService?: Pick<DocumentService, 'extractTextFromFile' | 'createDocumentRecord' | 'processDocumentContent'>;
  } = {},
): Promise<PrivateKnowledgeUploadResult> {
  const validation = validatePrivateKnowledgeFile(file);
  if (!validation.ok) {
    return {
      status: 'error',
      httpStatus: validation.status,
      code: validation.code,
      error: validation.error,
    };
  }

  const domain = options.domain ?? resolvePrivateUnitDomain();
  const maxDocs = getPrivateKnowledgeMaxDocsPerMember();
  const maxBytes = getPrivateKnowledgeMaxBytesPerMember();

  const quotaRes = await pool.query(
    `SELECT COUNT(*)::int AS doc_count, COALESCE(SUM(file_size), 0)::bigint AS total_bytes
     FROM documents
     WHERE domain_slug = $1
       AND uploaded_by = $2
       AND source_type IN ('upload', 'crawler')`,
    [domain, currentUser.id],
  );
  const currentDocs = Number(quotaRes.rows[0]?.doc_count ?? 0);
  const currentBytes = Number(quotaRes.rows[0]?.total_bytes ?? 0);

  if (currentDocs >= maxDocs) {
    return {
      status: 'error',
      httpStatus: 429,
      code: 'quota_exceeded',
      error: `Upload limit reached (${maxDocs} files per member). Delete an older file to upload a new one.`,
    };
  }
  if (currentBytes + file.size > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    return {
      status: 'error',
      httpStatus: 413,
      code: 'quota_exceeded',
      error: `Storage quota exceeded (${limitMb} MB per member). Delete an older file to free up space.`,
    };
  }

  // Ensure an active release exists before processing so V1 knowledge staging works on first upload.
  await ensureInitialPrivateRelease(domain, currentUser.id);

  const service = options.documentService ?? new DocumentService(new EmbeddingService());
  const text = await service.extractTextFromFile(file);
  if (!text.trim()) {
    return {
      status: 'error',
      httpStatus: 400,
      code: 'empty_content',
      error: 'Could not extract any readable text from this file.',
    };
  }

  const documentId = await service.createDocumentRecord(file, currentUser.id, domain);
  await service.processDocumentContent(documentId, text);

  await recordMemberAudit(pool, {
    actorId: currentUser.id,
    targetId: currentUser.id,
    action: 'knowledge_uploaded',
    detail: { documentId, filename: file.name, fileSize: file.size, domain },
  }).catch(() => undefined);

  const documents = await listPrivateKnowledgeDocuments(currentUser, domain);
  return { status: 'ok', documentId, documents };
}

export type PrivateKnowledgeDeleteResult =
  | { status: 'ok' }
  | { status: 'invalid_id' }
  | { status: 'not_found' }
  | { status: 'forbidden' };

/**
 * Deletes a document from the Private Unit's shared knowledge base.
 * - Members can only delete their own uploads (otherwise 403).
 * - Admins can delete any document in the Unit; the tombstone and audit log
 *   record the admin as the real actor while passing the owner id to deleteDocument.
 */
export async function deletePrivateKnowledgeDocument(
  currentUser: Pick<User, 'id' | 'is_admin'>,
  documentId: string,
  options: {
    domain?: string;
    documentService?: Pick<DocumentService, 'deleteDocument'>;
  } = {},
): Promise<PrivateKnowledgeDeleteResult> {
  if (!isValidUuid(documentId)) {
    return { status: 'invalid_id' };
  }

  const domain = options.domain ?? resolvePrivateUnitDomain();
  const res = await pool.query(
    `SELECT id, filename, uploaded_by
     FROM documents
     WHERE id = $1
       AND domain_slug = $2
       AND source_type IN ('upload', 'crawler')`,
    [documentId, domain],
  );
  const doc = res.rows[0];
  if (!doc) {
    return { status: 'not_found' };
  }

  const ownerId = String(doc.uploaded_by);
  const isAdmin = currentUser.is_admin === true;
  if (!isAdmin && ownerId !== currentUser.id) {
    return { status: 'forbidden' };
  }

  const service = options.documentService ?? new DocumentService(new EmbeddingService());
  await service.deleteDocument(String(doc.id), ownerId, { actorId: currentUser.id });

  await recordMemberAudit(pool, {
    actorId: currentUser.id,
    targetId: ownerId,
    action: 'knowledge_deleted',
    detail: { documentId: String(doc.id), filename: String(doc.filename ?? ''), domain },
  }).catch(() => undefined);

  return { status: 'ok' };
}
