/**
 * Unit-side execution of Control Plane Bridge Batch 3 management operations:
 * Pause, Configure (dual-admin optimistic concurrency with baseRevision),
 * Knowledge (RAG documents), Publish/Rollback/Readiness-check, and Public API Keys.
 *
 * Every function here runs inside the target Public Unit's own process and
 * against its own database, calling the exact same services as local admin
 * routes and recording dual-admin attribution (changed_via = 'control-plane',
 * actor_ref = adminRef).
 *
 * Private Units are blocked with 403 at the top of control-plane-bridge-server.ts
 * before any function in this module is ever invoked.
 */

import pool from '@/app/clients/db';
import { ensureBridgeTestServiceAccount } from '@/app/lib/control-plane-bridge-test';
import {
  type AgentConfigData,
  type AgentPauseState,
  type AgentPublicApiKey,
  type AgentPublishData,
  createAgentPublicApiKey,
  getAgentPause,
  listAgentPublicApiKeys,
  loadAgentConfigData,
  loadAgentPublishData,
  revokeAgentPublicApiKey,
  setAgentPause,
} from '@/app/lib/v1-agent-page';
import {
  type Draft,
  DraftConflictError,
  PublishValidationError,
  type Release,
  type ReleaseModel,
  type ReleaseRules,
  getActiveRelease,
  getDraft,
  listReleases,
  publishDraft,
  rollbackTo,
  saveDraft,
} from '@/app/lib/v1-releases';
import {
  type KnowledgeSourceRow,
  type ReindexJob,
    enqueueReindex,
  ensureKnowledgeState,
  isKnowledgeManaged,
  latestReindexJob,
  listKnowledgeSources,
  retrievalTest,
  runReindexJobs,
  setKnowledgeSourceDisabled,
} from '@/app/lib/v1-knowledge';
import { EMBEDDINGS_UNAVAILABLE_MESSAGE, isServiceUnavailableError } from '@/app/lib/v1-unavailable';
import { DocumentService } from '@/app/services/rag/document.service';
import { EmbeddingService } from '@/app/services/rag/embedding.service';
import { resolveChatModel } from '@/app/services/llm/chat-model-resolver';

const KNOWLEDGE_MAX_FILE_BYTES = 20 * 1024 * 1024;

// --- Pause ---

export async function getBridgePause(domain: string): Promise<AgentPauseState> {
  return getAgentPause(domain);
}

export async function setBridgePause(
  domain: string,
  paused: boolean,
  customMessage: string | null,
  actorRef: string,
): Promise<AgentPauseState> {
  return setAgentPause(domain, paused, customMessage, null, {
    changedVia: 'control-plane',
    actorRef,
  });
}

// --- Configure (dual-admin safe) ---

export interface BridgeConfigureState {
  draft: Draft;
  active: Release | null;
  releases: Release[];
  config: AgentConfigData;
}

export async function getBridgeConfigure(domain: string): Promise<BridgeConfigureState> {
  const [draft, active, releases, config] = await Promise.all([
    getDraft(domain),
    getActiveRelease(domain),
    listReleases(domain),
    loadAgentConfigData(domain),
  ]);
  return { draft, active, releases, config };
}

export interface BridgeSaveDraftInput {
  domain: string;
  instructions: string;
  baseRevision: number;
  tools?: Record<string, boolean>;
  rules?: Partial<ReleaseRules>;
  model?: Partial<ReleaseModel>;
}

export type BridgeSaveDraftOutcome =
  | { ok: true; draft: Draft }
  | { ok: false; status: 409; code: 'draft_conflict'; message: string; draft: Draft };

export async function saveBridgeConfigure(
  input: BridgeSaveDraftInput,
  actorRef: string,
): Promise<BridgeSaveDraftOutcome> {
  try {
    const draft = await saveDraft(input.domain, input.instructions, input.baseRevision, null, {
      tools: input.tools,
      rules: input.rules,
      model: input.model,
      changedVia: 'control-plane',
      actorRef,
    });
    return { ok: true, draft };
  } catch (error) {
    if (error instanceof DraftConflictError) {
      return {
        ok: false,
        status: 409,
        code: 'draft_conflict',
        message: error.message,
        draft: error.current,
      };
    }
    throw error;
  }
}

// --- Publish, Rollback & Readiness Check ---

export interface BridgePublishState {
  publish: AgentPublishData;
  draft: Draft;
  active: Release | null;
  releases: Release[];
}

export async function getBridgePublish(domain: string): Promise<BridgePublishState> {
  const [publish, draft, active, releases] = await Promise.all([
    loadAgentPublishData(domain),
    getDraft(domain),
    getActiveRelease(domain),
    listReleases(domain),
  ]);
  return { publish, draft, active, releases };
}

export interface BridgePublishInput {
  domain: string;
  expectedRevision?: number | null;
  idempotencyKey?: string | null;
  note?: string | null;
}

export type BridgePublishOutcome =
  | { ok: true; release: Release }
  | { ok: false; status: 409; code: 'draft_conflict'; message: string; draft: Draft }
  | { ok: false; status: 400; code: 'validation_error'; message: string };

export async function publishBridgeDraft(
  input: BridgePublishInput,
  actorRef: string,
): Promise<BridgePublishOutcome> {
  try {
    const release = await publishDraft(input.domain, null, {
      expectedRevision: input.expectedRevision ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      note: input.note ?? null,
      changedVia: 'control-plane',
      actorRef,
    });
    return { ok: true, release };
  } catch (error) {
    if (error instanceof DraftConflictError) {
      return {
        ok: false,
        status: 409,
        code: 'draft_conflict',
        message: error.message,
        draft: error.current,
      };
    }
    if (error instanceof PublishValidationError) {
      return { ok: false, status: 400, code: 'validation_error', message: error.message };
    }
    if (error instanceof Error && error.message.includes('no instructions')) {
      return { ok: false, status: 400, code: 'validation_error', message: error.message };
    }
    throw error;
  }
}

export async function rollbackBridgeRelease(
  domain: string,
  releaseId: string,
  actorRef: string,
): Promise<Release | null> {
  return rollbackTo(domain, releaseId, null, {
    changedVia: 'control-plane',
    actorRef,
  });
}

export interface BridgePublishCheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

export async function runBridgePublishCheck(
  domain: string,
): Promise<{ ok: boolean; checks: BridgePublishCheckItem[] }> {
  const checks: BridgePublishCheckItem[] = [
    { name: 'Unit responds', ok: true, detail: 'Reachable over Control Plane Bridge' },
  ];

  try {
    const serviceUserId = await ensureBridgeTestServiceAccount();
    const m = await resolveChatModel({ userId: serviceUserId, domainSlug: domain });
    checks.push({ name: 'Model configured', ok: true, detail: `${m.modelId} (${m.provider})` });
  } catch (e) {
    checks.push({
      name: 'Model configured',
      ok: false,
      detail: e instanceof Error ? e.message : 'No model configured',
    });
  }

  try {
    const r = await pool.query(
      `SELECT COUNT(*) AS n,
              COUNT(*) FILTER (
                WHERE d.status = 'completed'
                  AND EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)
              ) AS indexed
       FROM documents d
       WHERE d.domain_slug = $1 AND COALESCE(d.source_type, '') <> 'note'`,
      [domain],
    );
    const total = Number(r.rows[0]?.n ?? 0);
    const indexed = Number(r.rows[0]?.indexed ?? 0);
    checks.push({
      name: 'RAG store reachable',
      ok: true,
      detail: `${indexed} document(s) indexed${total !== indexed ? ` (${total} source(s) in Knowledge)` : ''}`,
    });
  } catch (e) {
    checks.push({
      name: 'RAG store reachable',
      ok: false,
      detail: e instanceof Error ? e.message : 'RAG query failed',
    });
  }

  const pause = await getAgentPause(domain);
  checks.push({
    name: 'Public traffic active',
    ok: !pause.paused,
    detail: pause.paused ? 'Agent is currently paused' : 'Accepting public requests',
  });

  return { ok: checks.every((c) => c.ok), checks };
}

// --- Public API Keys ---

export async function listBridgeKeys(domain: string): Promise<AgentPublicApiKey[]> {
  return listAgentPublicApiKeys(domain);
}

export async function createBridgeKey(
  domain: string,
  name: string,
): Promise<{ apiKey: Record<string, unknown>; secret: string }> {
  const created = await createAgentPublicApiKey(domain, name);
  return created as unknown as { apiKey: Record<string, unknown>; secret: string };
}

export async function revokeBridgeKey(domain: string, keyId: string): Promise<boolean> {
  return revokeAgentPublicApiKey(domain, keyId);
}

// --- Knowledge ---

export interface BridgeKnowledgeState {
  managed: boolean;
  draftRevisionId: string | null;
  publishedRevisionId: string | null;
  sources: KnowledgeSourceRow[];
  reindex: ReindexJob | null;
}

export async function getBridgeKnowledge(domain: string): Promise<BridgeKnowledgeState> {
  const [list, reindex] = await Promise.all([
    listKnowledgeSources(domain),
    latestReindexJob(domain),
  ]);
  return { ...list, reindex };
}

export type BridgeAddKnowledgeInput =
  | { kind: 'text'; domain: string; title: string; text: string }
  | { kind: 'file'; domain: string; filename: string; mimeType: string; contentBase64: string };

export type BridgeAddKnowledgeOutcome =
  | { ok: true; knowledge: BridgeKnowledgeState; documentId: string }
  | { ok: false; status: 400 | 409; code: string; message: string };

export async function addBridgeKnowledge(
  input: BridgeAddKnowledgeInput,
): Promise<BridgeAddKnowledgeOutcome> {
  if (!(await isKnowledgeManaged(input.domain))) {
    return {
      ok: false,
      status: 409,
      code: 'not_managed',
      message: 'Publish the agent instructions once before managing its knowledge.',
    };
  }

  let file: File;
  if (input.kind === 'text') {
    if (!input.text.trim()) {
      return { ok: false, status: 400, code: 'validation_error', message: 'text is required' };
    }
    const cleanTitle = input.title.trim().slice(0, 200) || 'note.txt';
    const filename = cleanTitle.endsWith('.txt') || cleanTitle.endsWith('.md')
      ? cleanTitle
      : `${cleanTitle}.txt`;
    file = new File([input.text], filename, { type: 'text/plain' });
  } else {
    const cleanName = input.filename.trim().slice(0, 200);
    if (!cleanName) {
      return { ok: false, status: 400, code: 'validation_error', message: 'filename is required' };
    }
    const buf = Buffer.from(input.contentBase64, 'base64');
    if (buf.byteLength === 0) {
      return { ok: false, status: 400, code: 'validation_error', message: 'file is empty' };
    }
    if (buf.byteLength > KNOWLEDGE_MAX_FILE_BYTES) {
      return {
        ok: false,
        status: 400,
        code: 'validation_error',
        message: 'Document is too large. Maximum size is 20 MB.',
      };
    }
    file = new File([buf], cleanName, { type: input.mimeType || 'application/octet-stream' });
  }

  if (file.size > KNOWLEDGE_MAX_FILE_BYTES) {
    return {
      ok: false,
      status: 400,
      code: 'validation_error',
      message: 'Document is too large. Maximum size is 20 MB.',
    };
  }

  const uploaderId = await ensureBridgeTestServiceAccount();
  const service = new DocumentService(new EmbeddingService());
  const text = await service.extractTextFromFile(file);
  const documentId = await service.createDocumentRecord(file, uploaderId, input.domain, { type: 'upload' });
  await service.processDocumentContent(documentId, text);
  const knowledge = await getBridgeKnowledge(input.domain);
  return { ok: true, knowledge, documentId };
}

export async function setBridgeKnowledgeDisabled(
  domain: string,
  sourceId: string,
  disabled: boolean,
): Promise<BridgeKnowledgeState | null> {
  const ok = await setKnowledgeSourceDisabled(domain, sourceId, disabled);
  if (!ok) return null;
  return getBridgeKnowledge(domain);
}

export async function deleteBridgeKnowledge(
  domain: string,
  sourceId: string,
): Promise<BridgeKnowledgeState | null> {
  const doc = (await pool.query(
    `SELECT uploaded_by FROM documents WHERE id = $1 AND domain_slug = $2 AND source_type <> 'note'`,
    [sourceId, domain],
  )).rows[0];
  if (!doc) return null;
  await new DocumentService(new EmbeddingService()).deleteDocument(sourceId, doc.uploaded_by);
  return getBridgeKnowledge(domain);
}

export async function enqueueBridgeKnowledgeReindex(domain: string): Promise<ReindexJob> {
  const job = await enqueueReindex(domain, null);
  void runReindexJobs();
  return job;
}

export type BridgeRetrievalTestOutcome =
  | { ok: true; revision: 'draft' | 'published'; revisionId?: string; hits: Awaited<ReturnType<typeof retrievalTest>> }
  | { ok: false; status: 409 | 503; code: string; message: string };

export async function runBridgeKnowledgeRetrievalTest(
  domain: string,
  query: string,
  revisionKind: 'draft' | 'published',
): Promise<BridgeRetrievalTestOutcome> {
  const draft = await ensureKnowledgeState(domain);
  if (!draft) {
    return {
      ok: false,
      status: 409,
      code: 'not_managed',
      message: 'This agent has no managed knowledge yet.',
    };
  }
  const list = await listKnowledgeSources(domain);
  const revisionId = revisionKind === 'draft' ? draft : list.publishedRevisionId;
  if (!revisionId) {
    return { ok: true, revision: revisionKind, hits: [] };
  }
  try {
    const { embedding } = await new EmbeddingService().generateEmbedding(query);
    const hits = await retrievalTest(revisionId, domain, `[${embedding.join(',')}]`, 5);
    return { ok: true, revision: revisionKind, revisionId, hits };
  } catch (error) {
    if (isServiceUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'embeddings_unavailable',
        message: EMBEDDINGS_UNAVAILABLE_MESSAGE,
      };
    }
    throw error;
  }
}
