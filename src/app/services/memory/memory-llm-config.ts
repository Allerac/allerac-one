import type { ChatProvider } from '@/app/services/chat/chat-request-parser';
import { SystemSettingsService } from '@/app/services/system/system-settings.service';

/** The model that writes memory summaries and distills instructions. */
export interface MemoryLlmConfig {
  provider: ChatProvider;
  apiKey: string;
  model: string;
}

/** Legacy callers pass only a GitHub token: GitHub Models' gpt-4o. */
export function memoryLlmFromGithubToken(githubToken: string): MemoryLlmConfig {
  return { provider: 'github', apiKey: githubToken, model: 'gpt-4o' };
}

/** A config for services that only read memories and never call a model. */
export const READ_ONLY_MEMORY_LLM: MemoryLlmConfig = { provider: 'github', apiKey: '', model: '' };

/** The Unit's memory model: Gemini when it has a Google key, else GitHub Models, else none. */
export async function resolveMemoryLlmConfig(): Promise<MemoryLlmConfig | null> {
  const settings = await new SystemSettingsService().loadAll();
  if (settings.google_api_key) {
    return { provider: 'gemini', apiKey: settings.google_api_key, model: 'gemini-2.5-flash' };
  }
  if (settings.github_token) {
    return memoryLlmFromGithubToken(settings.github_token);
  }
  return null;
}
