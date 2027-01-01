/**
 * DocumentService
 * 
 * Handles document processing including:
 * - Text extraction from various file formats
 * - Splitting text into manageable chunks
 * - Managing document metadata
 */

import pool from '@/app/clients/db';
import { EmbeddingService } from './embedding.service';
import { extractPdfText } from './pdf-text';

export type DocumentSourceType = 'upload' | 'crawler' | 'note';

// Configuration for text chunking
const CHUNK_SIZE = 1000; // Characters per chunk
const CHUNK_OVERLAP = 200; // Overlap between chunks to maintain context

export interface DocumentMetadata {
  filename: string;
  fileType: string;
  fileSize: number;
  uploadedBy: string;
}

export interface DocumentChunk {
  content: string;
  chunkIndex: number;
  metadata: {
    characterStart: number;
    characterEnd: number;
  };
}

export interface ProcessedDocument {
  documentId: string;
  chunks: DocumentChunk[];
}

export interface StoredDocumentDetails {
  id: string;
  filename: string;
  file_type: string;
  file_size: number;
  domain_slug: string | null;
  status: 'processing' | 'completed' | 'failed';
  error_message: string | null;
  metadata: Record<string, unknown>;
  uploaded_at: string;
  crawler: {
    source_id: string;
    external_id: string;
    canonical_url: string;
    attribution: Record<string, unknown>;
    retrieved_at: string;
  } | null;
  chunks: Array<{
    id: string;
    chunk_index: number;
    content: string;
    token_count: number | null;
    metadata: Record<string, unknown>;
    has_embedding: boolean;
  }>;
}

export class DocumentService {
  private embeddingService: EmbeddingService;

  constructor(embeddingService: EmbeddingService) {
    this.embeddingService = embeddingService;
  }

  /**
   * Extracts text content from a file.
   * Supports plain text, markdown and PDF files.
   *
   * @param file - The uploaded file
   * @returns Promise with the extracted text
   */
  async extractTextFromFile(file: File): Promise<string> {
    const fileType = file.type;
    const fileName = file.name.toLowerCase();

    // Handle plain text and markdown files
    if (fileType === 'text/plain' || fileName.endsWith('.txt') || fileName.endsWith('.md')) {
      return await this.extractTextFromPlainText(file);
    }

    // Handle PDF files
    if (fileType === 'application/pdf' || fileName.endsWith('.pdf')) {
      return await this.extractTextFromPDF(file);
    }

    // Unsupported format
    throw new Error(`Unsupported file type: ${fileType}. Currently supports .txt, .pdf and .md files.`);
  }

  /**
   * Extracts text from a plain text file.
   * Uses file.text() which works in both browser and Node.js environments.
   */
  private async extractTextFromPlainText(file: File): Promise<string> {
    try {
      // file.text() is a Web API that works in Node.js 18+
      return await file.text();
    } catch (error) {
      console.error('Error reading text file:', error);
      throw new Error(`Failed to read text file: ${(error as Error).message}`);
    }
  }

  /**
   * Extracts text from a PDF file using pdf-parse library (Node.js compatible).
   */
  private async extractTextFromPDF(file: File): Promise<string> {
    const arrayBuffer = await file.arrayBuffer();
    return extractPdfText(Buffer.from(arrayBuffer));
  }

  /**
   * Splits a long text into smaller chunks with overlap.
   */
  splitTextIntoChunks(text: string): DocumentChunk[] {
    const chunks: DocumentChunk[] = [];
    let startIndex = 0;
    let chunkIndex = 0;

    while (startIndex < text.length) {
      // Calculate end index for this chunk
      const endIndex = Math.min(startIndex + CHUNK_SIZE, text.length);

      // Extract chunk content
      const content = text.slice(startIndex, endIndex);

      // Create chunk object
      chunks.push({
        content,
        chunkIndex,
        metadata: {
          characterStart: startIndex,
          characterEnd: endIndex,
        },
      });

      // Move to next chunk with overlap
      startIndex += CHUNK_SIZE - CHUNK_OVERLAP;
      chunkIndex++;
    }

    return chunks;
  }

  /**
   * Estimates the token count for a text string.
   */
  estimateTokenCount(text: string): number {
    // Rough approximation: 1 token ≈ 4 characters
    return Math.ceil(text.length / 4);
  }

  /**
   * Processes a document file by:
   * 1. Creating a document record in the database
   * 2. Extracting text from the file
   * 3. Splitting text into chunks
   * 4. Generating embeddings for each chunk
   * 5. Storing chunks with embeddings in the database
   */
  async processDocument(file: File, userId: string): Promise<string> {
    let documentId: string | null = null;

    try {
      // Step 1: Create document record
      documentId = await this.createDocumentRecord(file, userId);

      // Step 2: Extract text from file
      const text = await this.extractTextFromFile(file);

      // Step 3: Split into chunks
      const chunks = this.splitTextIntoChunks(text);

      // Step 4 & 5: Generate embeddings and store chunks
      await this.processAndStoreChunks(documentId, chunks);

      // Update document status to completed
      await this.updateDocumentStatus(documentId, 'completed');

      return documentId;
    } catch (error) {
      console.error('Error processing document:', error);

      // Update status to failed if we have a document ID
      if (documentId) {
        try {
          await this.updateDocumentStatus(documentId, 'failed', (error as Error).message);
        } catch (updateError) {
          console.error('Failed to update document status:', updateError);
        }
      }

      throw error;
    }
  }

  /**
   * Creates a document record in the database (public for async workflow).
   */
  async createDocumentRecord(
    file: File,
    userId: string,
    domainSlug?: string | null,
    source: { type: DocumentSourceType; id?: string | null } = { type: 'upload' },
  ): Promise<string> {
    try {
      const res = await pool.query(
        `INSERT INTO documents (filename, file_type, file_size, uploaded_by, status, domain_slug, source_type, source_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          file.name,
          file.type || 'text/plain',
          file.size,
          userId,
          'processing',
          domainSlug ?? null,
          source.type,
          source.id ?? null,
        ]
      );
      return res.rows[0].id;
    } catch (error: any) {
      throw new Error(`Failed to create document record: ${error.message}`);
    }
  }

  /**
   * Processes a document's content after it has been created.
   * This is meant to be called asynchronously (fire-and-forget).
   */
  async processDocumentContent(documentId: string, text: string): Promise<void> {
    // V1 knowledge: snapshot the domain's current knowledge before this new
    // document is stored, so it only reaches the draft. No-op while off.
    await snapshotKnowledgeBeforeNewDocument(documentId);
    try {
      // Split into chunks
      const chunks = this.splitTextIntoChunks(text);

      // Generate embeddings and store chunks
      await this.processAndStoreChunks(documentId, chunks);

      // Update document status to completed
      await this.updateDocumentStatus(documentId, 'completed');

      // V1 knowledge: a new upload of a managed domain goes to the draft revision.
      await stageUploadedDocument(documentId);
    } catch (error) {
      console.error('Error processing document content:', error);

      // Update status to failed
      try {
        await this.updateDocumentStatus(documentId, 'failed', (error as Error).message);
      } catch (updateError) {
        console.error('Failed to update document status:', updateError);
      }
    }
  }

  /**
   * Replaces derived chunks after source content changes. Old vectors are removed
   * before the document is made searchable again, so stale content is never mixed
   * with the replacement.
   */
  async reprocessDocumentContent(documentId: string, text: string): Promise<void> {
    await pool.query(
      `UPDATE documents
       SET status = 'processing', error_message = NULL
       WHERE id = $1`,
      [documentId],
    );
    await pool.query('DELETE FROM document_chunks WHERE document_id = $1', [documentId]);
    await this.processDocumentContent(documentId, text);
  }

  /**
   * Processes chunks by generating embeddings and storing in database.
   */
  private async processAndStoreChunks(
    documentId: string,
    chunks: DocumentChunk[]
  ): Promise<void> {
    // Process chunks in batches to avoid overwhelming the API
    const BATCH_SIZE = 10;

    for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
      const batchChunks = chunks.slice(i, i + BATCH_SIZE);
      const batchTexts = batchChunks.map(chunk => chunk.content);

      // Generate embeddings for this batch
      const embeddings = await this.embeddingService.generateEmbeddingsBatch(batchTexts);

      // Prepare chunk records for database insertion
      for (const [index, chunk] of batchChunks.entries()) {
        const embedding = embeddings[index].embedding;
        const embeddingString = `[${embedding.join(',')}]`;

        await pool.query(
          `INSERT INTO document_chunks (document_id, chunk_index, content, embedding, token_count, metadata)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            documentId,
            chunk.chunkIndex,
            chunk.content,
            embeddingString,
            this.estimateTokenCount(chunk.content),
            chunk.metadata
          ]
        );
      }
    }
  }

  /**
   * Updates the status of a document.
   */
  private async updateDocumentStatus(
    documentId: string,
    status: 'processing' | 'completed' | 'failed',
    errorMessage?: string
  ): Promise<void> {
    try {
      await pool.query(
        'UPDATE documents SET status = $1, error_message = $2 WHERE id = $3',
        [status, errorMessage || null, documentId]
      );
    } catch (error: any) {
      throw new Error(`Failed to update document status: ${error.message}`);
    }
  }

  /**
   * Retrieves all documents for a specific user from the database.
   */
  async getAllDocuments(userId: string, domainSlug?: string | null): Promise<any[]> {
    try {
      const res = domainSlug
        ? await pool.query(
            "SELECT * FROM documents WHERE uploaded_by = $1 AND domain_slug = $2 AND source_type <> 'note' ORDER BY uploaded_at DESC",
            [userId, domainSlug]
          )
        : await pool.query(
            "SELECT * FROM documents WHERE uploaded_by = $1 AND source_type <> 'note' ORDER BY uploaded_at DESC",
            [userId]
          );
      return res.rows;
    } catch (error: any) {
      throw new Error(`Failed to fetch documents: ${error.message}`);
    }
  }

  async getDocumentDetails(documentId: string, userId: string): Promise<StoredDocumentDetails> {
    const documentResult = await pool.query(
      `SELECT d.id, d.filename, d.file_type, d.file_size, d.domain_slug, d.status,
              d.error_message, d.metadata, d.uploaded_at,
              cd.source_id, cd.external_id, cd.canonical_url, cd.attribution, cd.retrieved_at
       FROM documents d
       LEFT JOIN crawler_documents cd ON cd.document_id = d.id
       WHERE d.id = $1 AND d.uploaded_by = $2`,
      [documentId, userId],
    );
    const document = documentResult.rows[0];
    if (!document) throw new Error('Document not found');

    const chunksResult = await pool.query(
      `SELECT id, chunk_index, content, token_count, metadata,
              embedding IS NOT NULL AS has_embedding
       FROM document_chunks
       WHERE document_id = $1
       ORDER BY chunk_index`,
      [documentId],
    );

    return {
      id: document.id,
      filename: document.filename,
      file_type: document.file_type,
      file_size: document.file_size,
      domain_slug: document.domain_slug,
      status: document.status,
      error_message: document.error_message,
      metadata: document.metadata ?? {},
      uploaded_at: new Date(document.uploaded_at).toISOString(),
      crawler: document.source_id ? {
        source_id: document.source_id,
        external_id: document.external_id,
        canonical_url: document.canonical_url,
        attribution: document.attribution ?? {},
        retrieved_at: new Date(document.retrieved_at).toISOString(),
      } : null,
      chunks: chunksResult.rows,
    };
  }

  /**
   * Deletes a document and all its chunks from the database.
   * Only allows deletion if the user owns the document. Note-backed documents are
   * derived from user_notes and can only be removed by deleting the note.
   */
  async deleteDocument(documentId: string, userId: string, options?: { actorId?: string }): Promise<void> {
    try {
      // V1 knowledge: deletion always wins, recorded before the row goes away.
      const { tombstoneSource, isKnowledgeEnabled } = await import('@/app/lib/v1-knowledge');
      if (isKnowledgeEnabled()) {
        const owned = await pool.query(
          `SELECT 1 FROM documents WHERE id = $1 AND uploaded_by = $2 AND source_type <> 'note'`,
          [documentId, userId],
        );
        if (owned.rowCount) await tombstoneSource(documentId, options?.actorId ?? userId);
      }
      const result = await pool.query(
        `DELETE FROM documents WHERE id = $1 AND uploaded_by = $2 AND source_type <> 'note'`,
        [documentId, userId]
      );
      if (result.rowCount === 0) {
        throw new Error('Document not found or you do not have permission to delete it');
      }
    } catch (error: any) {
      throw new Error(`Failed to delete document: ${error.message}`);
    }
  }
}

/**
 * V1 knowledge: when the document belongs to a knowledge-managed domain, its
 * chunks are copied into the draft revision and removed from the live chunks,
 * so published answers do not see it before publish. No-op while the flag is off.
 */
async function stageUploadedDocument(documentId: string): Promise<void> {
  try {
    const knowledge = await import('@/app/lib/v1-knowledge');
    if (!knowledge.isKnowledgeEnabled()) return;
    const doc = (await pool.query('SELECT domain_slug, source_type FROM documents WHERE id = $1', [documentId])).rows[0];
    if (!doc?.domain_slug || doc.source_type === 'note') return;
    if (!(await knowledge.isKnowledgeManaged(doc.domain_slug))) return;
    const { isPrivateUnit } = await import('@/app/lib/v2-private-units');
    const sourceKind = doc.source_type === 'crawler' ? 'crawler' : 'upload';
    const staged = isPrivateUnit()
      ? await knowledge.stageLiveDocumentImmediately(documentId, sourceKind)
      : await knowledge.stageLiveDocumentInDraft(documentId, sourceKind);
    if (staged) {
      await pool.query('DELETE FROM document_chunks WHERE document_id = $1', [documentId]);
    }
  } catch (error) {
    console.error('[v1-knowledge] Could not stage an uploaded document in the draft:', error);
  }
}

async function snapshotKnowledgeBeforeNewDocument(documentId: string): Promise<void> {
  try {
    const knowledge = await import('@/app/lib/v1-knowledge');
    if (!knowledge.isKnowledgeEnabled()) return;
    const doc = (await pool.query('SELECT domain_slug, source_type FROM documents WHERE id = $1', [documentId])).rows[0];
    if (!doc?.domain_slug || doc.source_type === 'note') return;
    await knowledge.isKnowledgeManaged(doc.domain_slug);
  } catch (error) {
    console.error('[v1-knowledge] Could not snapshot knowledge before a new document:', error);
  }
}
