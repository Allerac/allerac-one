import { runWithTrace } from '@/app/lib/v1-traces';
import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '../../../../_lib/responses';
import { getDraft, runWithReleaseContext } from '@/app/lib/v1-releases';
import { requireReleaseAdmin } from '../_lib';
import { ChatService } from '@/app/services/database/chat.service';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import { NoChatModelError, resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import type { ChatProvider } from '@/app/services/chat/chat-request-parser';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ domain: string }> };

const previewSchema = z.object({
  message: z.string().trim().min(1).max(20_000),
  /** Unsaved edits. When omitted, the saved draft is used. */
  instructions: z.string().max(200_000).optional(),
  locale: z.string().max(10).optional(),
  conversationId: z.string().uuid().optional(),
});

const chatService = new ChatService();

/**
 * Admin test of the draft (or unsaved edits) through the same chat pipeline.
 * Session admins only; public keys cannot reach it. The preview never changes
 * the draft or the active release.
 */
export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const { domain } = await context.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    const parsed = previewSchema.safeParse(await request.json());
    if (!parsed.success) return apiError('validation_error', 'Invalid preview payload', 400, parsed.error.flatten());

    let modelId: string;
    let provider: ChatProvider;
    try {
      const configured = await resolveChatModel({ userId: admin.id, domainSlug: domain });
      modelId = configured.modelId;
      provider = configured.provider as ChatProvider;
    } catch (error) {
      if (!(error instanceof NoChatModelError)) throw error;
      return apiError('provider_not_configured', error.message, 422);
    }

    let conversationId = parsed.data.conversationId;
    if (conversationId) {
      const existing = await chatService.getConversationForUser(conversationId, admin.id);
      if (!existing) return apiError('not_found', 'Conversation not found', 404);
    } else {
      conversationId = await chatService.createConversation(admin.id, `Preview: ${domain}`, domain);
    }

    const instructions = parsed.data.instructions ?? (await getDraft(domain)).instructions;
    const result = await runWithTrace(domain, () => runWithReleaseContext({ previewInstructions: instructions, releaseId: null }, () =>
      executeChatMessage({
        user: { id: admin.id, email: '', name: '', is_admin: true, created_at: new Date() },
        conversationId: conversationId!,
        domain,
        message: parsed.data.message,
        modelId,
        provider,
        locale: (parsed.data.locale ?? 'en').split('-')[0],
      }),
    ));
    return apiData({ preview: { conversationId: result.conversationId, content: result.content } });
  } catch (error) {
    return apiAuthError(error) ?? apiInternalError('POST preview failed', error);
  }
}
