/**
 * Unit-side execution of a Control Plane Bridge remote Test turn (Batch 2).
 *
 * Runs the same preview pipeline as the local Test tab route
 * (POST /api/v1/manage/agents/[domain]/preview) against this Unit's own draft or
 * published release and its own database, so the Test tab on one.allerac.ai
 * renders the identical response + trace shape.
 *
 * The Control Plane admin is not a user of this Unit, so test conversations are
 * owned by a dedicated, non-admin service account that cannot log in. Existing
 * conversations are only continued when they belong to that service account and
 * to the requested domain.
 */

import pool from '@/app/clients/db';
import { runWithKeyAttribution } from '@/app/lib/v1-attribution';
import { getActiveRelease, getDraft, runWithReleaseContext } from '@/app/lib/v1-releases';
import { runWithTrace } from '@/app/lib/v1-traces';
import { ChatService } from '@/app/services/database/chat.service';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import { findModel, NoChatModelError, resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import type { ChatProvider } from '@/app/services/chat/chat-request-parser';

export const BRIDGE_TEST_SERVICE_ACCOUNT_EMAIL = 'control-plane-test@service.allerac.invalid';

export interface BridgeTestInput {
  domain: string;
  message: string;
  mode?: 'draft' | 'published';
  instructions?: string;
  locale?: string;
  conversationId?: string;
}

export interface BridgeTestTrace {
  id: string;
  messageId: string | null;
  requestId: string | null;
  releaseId: string | null;
  preview: boolean;
  mode: string | null;
  model: string | null;
  provider: string | null;
  modelAttempts: unknown[];
  toolSteps: unknown[];
  durationMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: number | null;
  error: string | null;
}

export type BridgeTestOutcome =
  | { ok: true; preview: {
    conversationId: string;
    content: string;
    messageId: string | null;
    trace: BridgeTestTrace | null;
    mode: 'draft' | 'published';
  } }
  | { ok: false; status: 404 | 422; code: string; message: string };

const chatService = new ChatService();

async function findTestServiceAccount(): Promise<string | null> {
  const result = await pool.query('SELECT id, is_service_account, is_admin FROM users WHERE email = $1', [
    BRIDGE_TEST_SERVICE_ACCOUNT_EMAIL,
  ]);
  const row = result.rows[0];
  if (!row) return null;
  if (!row.is_service_account || row.is_admin) {
    throw new Error('The Control Plane test service account email belongs to a regular user');
  }
  return String(row.id);
}

export async function ensureBridgeTestServiceAccount(): Promise<string> {
  const existing = await findTestServiceAccount();
  if (existing) return existing;
  await pool.query(
    `INSERT INTO users (email, name, is_admin, is_active, is_service_account)
     VALUES ($1, 'Control Plane test', false, true, true)
     ON CONFLICT (email) DO NOTHING`,
    [BRIDGE_TEST_SERVICE_ACCOUNT_EMAIL],
  );
  const created = await findTestServiceAccount();
  if (!created) throw new Error('Could not create the Control Plane test service account');
  return created;
}

export async function runBridgeTestTurn(input: BridgeTestInput): Promise<BridgeTestOutcome> {
  const domain = input.domain;
  const mode = input.mode ?? 'draft';
  const userId = await ensureBridgeTestServiceAccount();

  const draft = mode === 'draft' ? await getDraft(domain) : null;
  const activeRelease = mode === 'published' ? await getActiveRelease(domain) : null;
  const configuredReleaseModel = findModel(
    mode === 'draft' ? draft?.model?.primaryModelId : activeRelease?.model?.primaryModelId,
  );

  let modelId: string;
  let provider: ChatProvider;
  if (configuredReleaseModel) {
    modelId = configuredReleaseModel.id;
    provider = configuredReleaseModel.provider as ChatProvider;
  } else {
    try {
      const configured = await resolveChatModel({ userId, domainSlug: domain });
      modelId = configured.modelId;
      provider = configured.provider as ChatProvider;
    } catch (error) {
      if (!(error instanceof NoChatModelError)) throw error;
      return { ok: false, status: 422, code: 'provider_not_configured', message: error.message };
    }
  }

  let conversationId = input.conversationId;
  if (conversationId) {
    const existing = await chatService.getConversationForUser(conversationId, userId);
    if (!existing || existing.domain_slug !== domain) {
      return { ok: false, status: 404, code: 'not_found', message: 'Conversation not found' };
    }
  } else {
    const created = await chatService.createConversation(userId, `Test: ${domain}`, domain);
    if (!created) throw new Error('Could not create the test conversation');
    conversationId = created;
  }

  const previewInstructions = mode === 'draft' ? (input.instructions ?? draft!.instructions) : undefined;
  const previewConfig = mode === 'draft' && draft
    ? { tools: draft.tools, rules: draft.rules, model: draft.model }
    : undefined;

  const result = await runWithKeyAttribution({ apiKeyId: null, source: 'test' }, () =>
    runWithTrace(domain, () =>
      runWithReleaseContext({ previewInstructions, previewConfig, releaseId: null }, () =>
        executeChatMessage({
          user: { id: userId, email: '', name: '', is_admin: true, created_at: new Date() },
          conversationId: conversationId!,
          domain,
          message: input.message,
          modelId,
          provider,
          locale: (input.locale ?? 'en').split('-')[0],
        }),
      ),
    ),
  );

  const lastMsg = (await pool.query(
    `SELECT id FROM chat_messages
     WHERE conversation_id = $1 AND role = 'assistant'
     ORDER BY created_at DESC LIMIT 1`,
    [result.conversationId],
  ).catch(() => ({ rows: [] }))).rows[0];
  const messageId = lastMsg?.id ? String(lastMsg.id) : null;

  const traceRow = (await pool.query(
    `SELECT id, message_id, request_id, release_id, preview, mode, model, provider,
            model_attempts, tool_steps, duration_ms, prompt_tokens, completion_tokens,
            estimated_cost_usd, error
     FROM message_traces
     WHERE conversation_id = $1
     ORDER BY created_at DESC LIMIT 1`,
    [result.conversationId],
  ).catch(() => ({ rows: [] }))).rows[0];

  const trace: BridgeTestTrace | null = traceRow ? {
    id: String(traceRow.id),
    messageId: traceRow.message_id ? String(traceRow.message_id) : messageId,
    requestId: traceRow.request_id ? String(traceRow.request_id) : null,
    releaseId: traceRow.release_id ? String(traceRow.release_id) : null,
    preview: traceRow.preview === true,
    mode: traceRow.mode ? String(traceRow.mode) : null,
    model: traceRow.model ? String(traceRow.model) : null,
    provider: traceRow.provider ? String(traceRow.provider) : null,
    modelAttempts: Array.isArray(traceRow.model_attempts) ? traceRow.model_attempts : [],
    toolSteps: Array.isArray(traceRow.tool_steps) ? traceRow.tool_steps : [],
    durationMs: traceRow.duration_ms == null ? null : Number(traceRow.duration_ms),
    promptTokens: traceRow.prompt_tokens == null ? null : Number(traceRow.prompt_tokens),
    completionTokens: traceRow.completion_tokens == null ? null : Number(traceRow.completion_tokens),
    costUsd: traceRow.estimated_cost_usd == null ? null : Number(traceRow.estimated_cost_usd),
    error: traceRow.error ? String(traceRow.error) : null,
  } : null;

  return {
    ok: true,
    preview: {
      conversationId: result.conversationId,
      content: result.content,
      messageId,
      trace,
      mode,
    },
  };
}
