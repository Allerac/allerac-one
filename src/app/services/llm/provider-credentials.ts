import type { ChatProvider } from '@/app/services/chat/chat-request-parser';

/** Where the server reaches each provider (never the browser's /api/ollama proxy). */
export const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://host.docker.internal:11434';
const BASE_URLS: Record<ChatProvider, string> = {
  ollama: OLLAMA_BASE_URL,
  github: 'https://models.inference.ai.azure.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
};

export function providerBaseUrl(provider: ChatProvider): string {
  return BASE_URLS[provider] ?? BASE_URLS.github;
}

/** Gemini's native API (generateContent), for what the OpenAI-compatible endpoint lacks, like image output. */
export const GEMINI_NATIVE_BASE_URL = 'https://generativelanguage.googleapis.com/v1';

export interface ProviderCredentials {
  githubToken: string;
  tavilyApiKey: string | undefined;
  googleApiKey: string;
  anthropicApiKey: string;
  openaiApiKey: string;
}

interface CredentialSource {
  github_token?: string | null;
  tavily_api_key?: string | null;
  google_api_key?: string | null;
  anthropic_api_key?: string | null;
  openai_api_key?: string | null;
}

/**
 * The keys a user's chat runs with: the user's own key, else the Unit's
 * (Admin → API keys), else the environment.
 */
export function credentialsFrom(
  user: CredentialSource | null | undefined,
  system: CredentialSource,
  env: NodeJS.ProcessEnv = process.env,
): ProviderCredentials {
  return {
    githubToken: user?.github_token || system.github_token || env.GITHUB_TOKEN || '',
    tavilyApiKey: user?.tavily_api_key || system.tavily_api_key || env.TAVILY_API_KEY || undefined,
    googleApiKey: user?.google_api_key || system.google_api_key || '',
    anthropicApiKey: user?.anthropic_api_key || system.anthropic_api_key || env.ANTHROPIC_API_KEY || '',
    openaiApiKey: user?.openai_api_key || system.openai_api_key || env.OPENAI_API_KEY || '',
  };
}

/** Whether a cloud provider has a key. Ollama needs none. */
export function hasProviderCredentials(provider: ChatProvider, credentials: ProviderCredentials): boolean {
  switch (provider) {
    case 'ollama': return true;
    case 'github': return Boolean(credentials.githubToken);
    case 'gemini': return Boolean(credentials.googleApiKey);
    case 'anthropic': return Boolean(credentials.anthropicApiKey);
    case 'openai': return Boolean(credentials.openaiApiKey);
    default: return false;
  }
}
