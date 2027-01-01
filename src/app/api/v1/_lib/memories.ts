import { READ_ONLY_MEMORY_LLM, resolveMemoryLlmConfig } from '@/app/services/memory/memory-llm-config';
import {
  ConversationMemoryService,
  type ConversationSummary,
} from '@/app/services/memory/conversation-memory.service';

export { resolveMemoryLlmConfig };

export function createMemoryReadService(domainSlug?: string | null) {
  return new ConversationMemoryService(READ_ONLY_MEMORY_LLM, domainSlug);
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function memoryDto(memory: ConversationSummary) {
  return {
    id: memory.id,
    conversationId: memory.conversation_id ?? null,
    userId: memory.user_id,
    summary: memory.summary,
    keyTopics: memory.key_topics ?? [],
    importanceScore: memory.importance_score,
    messageCount: memory.message_count,
    domainSlug: memory.domain_slug ?? null,
    emotion: memory.emotion ?? null,
    createdAt: iso(memory.created_at),
  };
}
