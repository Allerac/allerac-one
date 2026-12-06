import { MODELS } from './models';
import type { Model } from '@/app/types';
import type { ChatProvider } from '@/app/services/chat/chat-request-parser';
import { domainModelSettingsService, type DomainModelSettings } from '@/app/services/domains/domain-model-settings.service';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import { SystemSettingsService, type SystemSettings } from '@/app/services/system/system-settings.service';
import { credentialsFrom, hasProviderCredentials, type ProviderCredentials } from './provider-credentials';
import { installedOllamaModels, isOllamaModelInstalled } from './ollama-installed';

/**
 * Which model answers a chat. One rule for every surface (web chat, Clippy,
 * domain panels, Telegram, scheduled jobs, the Control API):
 *
 *   1. the user's model for this domain (Domains page), if any;
 *   2. the user's main model (Settings);
 *   3. the Unit's default model (Admin → API keys).
 *
 * The first one that can run wins: a model that is not in the catalog, whose
 * provider has no API key, or that Ollama has not pulled is skipped (and
 * reported). A local-only domain only accepts local models.
 *
 * If the model fails mid-answer the pipeline tries the fallback: the domain's
 * fallback, else the Unit's default. That may move a local conversation to a
 * cloud model (decided 2026-12-05, shown to the user), never in a local-only
 * domain. A bot's own model is applied on top by the caller (resolveBotModel).
 */

export type ChatModelSource = 'domain' | 'user' | 'unit' | 'bot';
export type ChatModelSkipReason = 'unknown_model' | 'missing_key' | 'not_installed' | 'local_only';

export interface SkippedChatModel {
  modelId: string;
  source: ChatModelSource;
  reason: ChatModelSkipReason;
}

export interface ResolvedChatModel {
  modelId: string;
  provider: ChatProvider;
  source: ChatModelSource;
  temperature: number;
  maxTokens: number;
  /** Tried when the model fails mid-answer. */
  fallbackModelId: string | null;
  localOnly: boolean;
  /** Configured models passed over because they cannot run. */
  skipped: SkippedChatModel[];
}

export interface ChatModelInputs {
  domain: Pick<DomainModelSettings, 'modelId' | 'fallbackModelId' | 'temperature' | 'maxTokens' | 'localOnly'>;
  userModelId: string | null;
  unitModelId: string | null;
  credentials: ProviderCredentials;
  /** Pulled Ollama models; null when Ollama did not say (then local models are tried). */
  installedOllama: Set<string> | null;
}

const SKIP_TEXT: Record<ChatModelSkipReason, string> = {
  unknown_model: 'not an available model',
  missing_key: 'no API key for its provider',
  not_installed: 'not downloaded in Ollama',
  local_only: 'a cloud model, and this domain only uses local models',
};
const SOURCE_TEXT: Record<ChatModelSource, string> = {
  domain: 'this domain',
  user: 'your main model',
  unit: "the Unit's default",
  bot: 'the bot',
};

export class NoChatModelError extends Error {
  constructor(readonly skipped: SkippedChatModel[], readonly localOnly: boolean) {
    const reasons = skipped.map((s) => `- \`${s.modelId}\` (${SOURCE_TEXT[s.source]}): ${SKIP_TEXT[s.reason]}`);
    super([
      skipped.length === 0
        ? 'No model is set for this chat.'
        : 'No configured model can answer this chat:',
      ...reasons,
      '',
      localOnly
        ? 'This domain only uses local models: pick a downloaded local model for it on the Domains page.'
        : 'Pick your main model in Settings → Preferences, or ask an admin to set the Unit\'s default model.',
    ].join('\n'));
    this.name = 'NoChatModelError';
  }
}

export const findModel = (modelId: string | null | undefined): Model | undefined =>
  modelId ? MODELS.find((model) => model.id === modelId) : undefined;

/** What a client is told about a model: never anything but catalog data. */
export function describeModel(modelId: string) {
  const model = findModel(modelId);
  return {
    id: modelId,
    name: model?.name ?? modelId,
    provider: model?.provider ?? null,
    local: model?.provider === 'ollama',
  };
}

function cannotRun(model: Model, inputs: ChatModelInputs): ChatModelSkipReason | null {
  if (inputs.domain.localOnly && model.provider !== 'ollama') return 'local_only';
  if (model.provider === 'ollama') {
    return inputs.installedOllama && !isOllamaModelInstalled(model.id, inputs.installedOllama) ? 'not_installed' : null;
  }
  return hasProviderCredentials(model.provider, inputs.credentials) ? null : 'missing_key';
}

/** The rule itself, without I/O. */
export function chooseChatModel(inputs: ChatModelInputs): ResolvedChatModel {
  const skipped: SkippedChatModel[] = [];
  const seen = new Set<string>();
  const candidates: Array<[string | null, ChatModelSource]> = [
    [inputs.domain.modelId, 'domain'],
    [inputs.userModelId, 'user'],
    [inputs.unitModelId, 'unit'],
  ];

  let chosen: { model: Model; source: ChatModelSource } | null = null;
  for (const [modelId, source] of candidates) {
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    const model = findModel(modelId);
    const reason = model ? cannotRun(model, inputs) : 'unknown_model';
    if (reason) {
      skipped.push({ modelId, source, reason });
      continue;
    }
    chosen = { model: model!, source };
    break;
  }
  if (!chosen) throw new NoChatModelError(skipped, inputs.domain.localOnly);

  let fallbackModelId: string | null = null;
  for (const modelId of [inputs.domain.fallbackModelId, inputs.unitModelId]) {
    if (!modelId || modelId === chosen.model.id) continue;
    const model = findModel(modelId);
    if (model && !cannotRun(model, inputs)) {
      fallbackModelId = model.id;
      break;
    }
  }

  return {
    modelId: chosen.model.id,
    provider: chosen.model.provider,
    source: chosen.source,
    temperature: inputs.domain.temperature ?? 0.7,
    maxTokens: inputs.domain.maxTokens ?? 2000,
    fallbackModelId,
    localOnly: inputs.domain.localOnly,
    skipped,
  };
}

const userSettingsService = new UserSettingsService();
const systemSettingsService = new SystemSettingsService();

type UserSettings = Awaited<ReturnType<UserSettingsService['loadUserSettings']>>;

/** No per-domain model: a chat outside any domain (Telegram, scheduled jobs). */
const NO_DOMAIN: ChatModelInputs['domain'] = {
  modelId: null, fallbackModelId: null, temperature: null, maxTokens: null, localOnly: false,
};

export interface ResolveChatModelInput {
  userId: string;
  /** null: not a domain chat, so the domain step is skipped. */
  domainSlug: string | null;
  /** Settings the caller already loaded (Telegram lends the bot owner's keys). */
  userSettings?: UserSettings;
  systemSettings?: SystemSettings;
}

/**
 * The model for `userId` in `domainSlug`, by the rule above, plus the API keys
 * it was checked against (user → instance → env): use those to call it.
 * Throws NoChatModelError.
 */
export async function resolveChatModelWithCredentials(
  input: ResolveChatModelInput,
): Promise<{ model: ResolvedChatModel; credentials: ProviderCredentials }> {
  const [domain, userSettings, systemSettings] = await Promise.all([
    input.domainSlug ? domainModelSettingsService.get(input.userId, input.domainSlug) : NO_DOMAIN,
    input.userSettings !== undefined ? input.userSettings : userSettingsService.loadUserSettings(input.userId),
    input.systemSettings ?? systemSettingsService.loadAll(),
  ]);
  const userModelId = userSettings?.selected_model ?? null;
  const unitModelId = systemSettings.default_chat_model ?? null;
  const credentials = credentialsFrom(userSettings, systemSettings);
  const wantsOllama = [domain.modelId, domain.fallbackModelId, userModelId, unitModelId]
    .some((modelId) => findModel(modelId)?.provider === 'ollama');
  const model = chooseChatModel({
    domain,
    userModelId,
    unitModelId,
    credentials,
    installedOllama: wantsOllama ? await installedOllamaModels() : null,
  });
  return { model, credentials };
}

/** The model for `userId` in `domainSlug`, by the rule above. Throws NoChatModelError. */
export async function resolveChatModel(input: ResolveChatModelInput): Promise<ResolvedChatModel> {
  return (await resolveChatModelWithCredentials(input)).model;
}
