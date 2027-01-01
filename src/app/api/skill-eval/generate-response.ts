import { LLMService } from '@/app/services/llm/llm.service';
import { providerBaseUrl } from '@/app/services/llm/provider-credentials';
import type { ChatProvider } from '@/app/services/chat/chat-request-parser';

export const ALLOWED_PROVIDERS = new Set(['github', 'ollama', 'anthropic', 'gemini', 'openai']);

export interface GenerateResponseOptions {
  temperature?: number;
  maxTokens?: number;
  /** Who asked, so the call's cost is attributed. */
  userId?: string;
  domain?: string | null;
}

/**
 * One system + user prompt to any provider, through LLMService so the call is
 * recorded and priced like every other (purpose 'eval').
 */
export async function generateResponse(
  systemPrompt: string,
  userPrompt: string,
  model: string,
  provider: string,
  githubToken: string,
  anthropicToken: string,
  googleApiKey: string,
  options: GenerateResponseOptions = {},
  openaiApiKey: string = '',
): Promise<string> {
  const chatProvider = (ALLOWED_PROVIDERS.has(provider) ? provider : 'github') as ChatProvider;
  const llm = new LLMService(chatProvider, providerBaseUrl(chatProvider), {
    githubToken,
    anthropicToken,
    geminiToken: googleApiKey,
    openaiToken: openaiApiKey,
  });
  const messages = systemPrompt
    ? [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }]
    : [{ role: 'user', content: userPrompt }];
  const response = await llm.chatCompletion({
    model,
    messages,
    temperature: options.temperature ?? 0.7,
    max_tokens: options.maxTokens ?? 1000,
    purpose: 'eval',
    userId: options.userId,
    domain: options.domain,
  });
  return response.choices?.[0]?.message?.content ?? '';
}
