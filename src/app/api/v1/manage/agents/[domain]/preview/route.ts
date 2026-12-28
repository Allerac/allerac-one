import { runWithTrace } from '@/app/lib/v1-traces';
import { runWithKeyAttribution } from '@/app/lib/v1-attribution';
import { z } from 'zod';
import pool from '@/app/clients/db';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { getActiveRelease, getDraft, runWithReleaseContext } from '@/app/lib/v1-releases';
import { requireReleaseAdmin } from '../_lib';
import { ChatService } from '@/app/services/database/chat.service';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import { findModel, NoChatModelError, resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import type { ChatProvider } from '@/app/services/chat/chat-request-parser';
import { isServiceUnavailableError, MODEL_UNAVAILABLE_MESSAGE } from '@/app/lib/v1-unavailable';
import { isSameOriginRequest } from '@/app/lib/v2-private-units';
import { runUnitBridgeTest } from '@/app/lib/control-plane-bridge-client';
import {
  PRIVATE_TEST_MESSAGE,
  auditControlPlaneRemoteCall,
  remoteFailureResponse,
  resolveRemoteBridgeAccess,
  unenrolledMessage,
} from '@/app/lib/control-plane-bridge-routing';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

const previewSchema = z.object({
  message: z.string().trim().min(1).max(20_000),
  /** Unsaved edits. When omitted and mode is 'draft', the saved draft is used. */
  instructions: z.string().max(200_000).optional(),
  /** 'draft' (default) tests the saved draft or unsaved edits; 'published' tests the live release. */
  mode: z.enum(['draft', 'published']).optional(),
  locale: z.string().max(10).optional(),
  conversationId: z.string().uuid().optional(),
});

const chatService = new ChatService();

/**
 * Admin test of the draft (or published release) through the same chat pipeline,
 * enforcing the versioned instructions, tools, rules, and model.
 * Session admins only; test spend is tagged source='test'.
 */
export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    const parsed = previewSchema.safeParse(await request.json());
    if (!parsed.success) return apiError('validation_error', 'Invalid preview payload', 400, parsed.error.flatten());

    // V2.1 Batch 2: remote public Unit Test runs on the Unit through the bridge (write scope).
    const access = await resolveRemoteBridgeAccess(domain);
    if (access.kind === 'remote') {
      const adminRef = admin.id;
      const deny = async (status: number, code: string, message: string) => {
        await auditControlPlaneRemoteCall({ adminRef, scope: 'bridge:write', operation: 'POST test', target: domain, outcome: 'denied', httpStatus: status });
        return apiError(code, message, status);
      };
      if (!isSameOriginRequest(request)) return deny(403, 'forbidden', 'Cross-origin request rejected');
      if (access.state === 'private') return deny(403, 'private_unit', PRIVATE_TEST_MESSAGE);
      if (access.state === 'unenrolled') return deny(409, 'bridge_not_connected', unenrolledMessage(domain));
      const remote = await runUnitBridgeTest(domain, adminRef, {
        domain,
        message: parsed.data.message,
        mode: parsed.data.mode,
        instructions: parsed.data.instructions,
        locale: parsed.data.locale,
        conversationId: parsed.data.conversationId,
      });
      if (remote.ok) {
        await auditControlPlaneRemoteCall({ adminRef, scope: 'bridge:write', operation: 'POST test', target: domain, outcome: 'ok', httpStatus: 200 });
        return apiData({ preview: remote.data.preview });
      }
      const failure = remote.kind === 'forbidden'
        ? { status: 403, code: 'private_unit', message: PRIVATE_TEST_MESSAGE }
        : remoteFailureResponse(domain, remote.kind, remote.message, remote.status);
      await auditControlPlaneRemoteCall({
        adminRef,
        scope: 'bridge:write',
        operation: 'POST test',
        target: domain,
        outcome: failure.status === 403 ? 'denied' : 'error',
        httpStatus: failure.status,
      });
      if (remote.kind === 'invalid_request' && remote.status === 422) {
        return apiError(remote.code ?? 'provider_not_configured', remote.message, 422);
      }
      return apiError(failure.code, failure.message, failure.status);
    }

    const mode = parsed.data.mode ?? 'draft';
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
        const configured = await resolveChatModel({ userId: admin.id, domainSlug: domain });
        modelId = configured.modelId;
        provider = configured.provider as ChatProvider;
      } catch (error) {
        if (!(error instanceof NoChatModelError)) throw error;
        return apiError('provider_not_configured', error.message, 422);
      }
    }

    let conversationId = parsed.data.conversationId;
    if (conversationId) {
      const existing = await chatService.getConversationForUser(conversationId, admin.id);
      if (!existing) return apiError('not_found', 'Conversation not found', 404);
    } else {
      conversationId = await chatService.createConversation(admin.id, `Test: ${domain}`, domain);
    }

    const previewInstructions = mode === 'draft'
      ? (parsed.data.instructions ?? draft!.instructions)
      : undefined;
    const previewConfig = mode === 'draft' && draft
      ? { tools: draft.tools, rules: draft.rules, model: draft.model }
      : undefined;

    const result = await runWithKeyAttribution({ apiKeyId: null, source: 'test' }, () =>
      runWithTrace(domain, () =>
        runWithReleaseContext({ previewInstructions, previewConfig, releaseId: null }, () =>
          executeChatMessage({
            user: { id: admin.id, email: '', name: '', is_admin: true, created_at: new Date() },
            conversationId: conversationId!,
            domain,
            message: parsed.data.message,
            modelId,
            provider,
            locale: (parsed.data.locale ?? 'en').split('-')[0],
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

    const trace = traceRow ? {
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

    return apiData({
      preview: {
        conversationId: result.conversationId,
        content: result.content,
        messageId,
        trace,
        mode,
      },
    });
  } catch (error) {
    const authError = apiAuthError(error);
    if (authError) return authError;
    if (isServiceUnavailableError(error)) {
      console.error('[ControlApi] POST preview failed: model provider unreachable');
      return apiError('model_unavailable', MODEL_UNAVAILABLE_MESSAGE, 503);
    }
    return apiInternalError('POST preview failed', error);
  }
}
