import pool from '@/app/clients/db';
import { SystemSettingsService } from '@/app/services/system/system-settings.service';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import { resolveTimeZone } from '@/app/lib/timezone';
import type { ChatProvider } from './chat-request-parser';
import { credentialsFrom, providerBaseUrl } from '@/app/services/llm/provider-credentials';

const userSettingsService = new UserSettingsService();
const systemSettingsService = new SystemSettingsService();

export class ChatProviderConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatProviderConfigurationError';
  }
}

export async function loadChatRuntimeContext(
  userId: string,
  domain: string,
  provider: ChatProvider,
) {
  const [settings, systemSettings] = await Promise.all([
    userSettingsService.loadUserSettings(userId),
    systemSettingsService.loadAll(),
  ]);
  const { githubToken, tavilyApiKey, googleApiKey, anthropicApiKey, openaiApiKey } = credentialsFrom(settings, systemSettings);

  if (provider === 'anthropic' && !anthropicApiKey) {
    throw new ChatProviderConfigurationError(
      '❌ **Anthropic API key not configured**\n\nPlease add your Anthropic API key in Settings → Developer API Keys.',
    );
  }
  if (provider === 'gemini' && !googleApiKey) {
    throw new ChatProviderConfigurationError(
      'Google API key is not configured. Please add it in Configuration → API Keys.',
    );
  }
  if (provider === 'openai' && !openaiApiKey) {
    throw new ChatProviderConfigurationError(
      '❌ **OpenAI API key not configured**\n\nPlease add your OpenAI API key in Settings → Developer API Keys.',
    );
  }

  let userInstructions = '';
  try {
    const result = await pool.query(
      'SELECT content FROM user_domain_instructions WHERE user_id = $1 AND domain_slug = $2',
      [userId, domain],
    );
    userInstructions = result.rows[0]?.content?.trim() || '';
  } catch {
    // The global user instruction remains a valid fallback.
  }
  if (!userInstructions) {
    const fallback = settings?.system_message;
    if (fallback && fallback !== 'You are a helpful AI assistant.') {
      userInstructions = fallback;
    }
  }

  const modelBaseUrl = providerBaseUrl(provider);

  return {
    githubToken,
    tavilyApiKey,
    googleApiKey,
    anthropicApiKey,
    openaiApiKey,
    userLocation: settings?.location || null,
    timezone: resolveTimeZone(settings?.timezone ?? null),
    userInstructions,
    modelBaseUrl,
  };
}
