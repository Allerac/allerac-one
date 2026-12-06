import { MODELS } from '@/app/services/llm/models';
import type { MessageModel } from '@/app/types';

/**
 * The chat stream says which model answers ("model") and, if that model
 * fails mid-answer, which one took over ("model_fallback"); see
 * /api/chat. These helpers keep that on the assistant reply.
 */

type ModelEvent =
  | { type: 'model'; model?: { id?: unknown; name?: unknown; local?: unknown }; skipped?: unknown }
  | { type: 'model_fallback'; model?: unknown; name?: unknown; local?: unknown; failedModel?: unknown };

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

function skippedList(value: unknown): MessageModel['skipped'] {
  if (!Array.isArray(value)) return undefined;
  const list = value.flatMap((entry) => {
    const item = entry as Record<string, unknown> | null;
    const modelId = text(item?.modelId);
    return modelId ? [{ modelId, source: text(item?.source) ?? '', reason: text(item?.reason) ?? '' }] : [];
  });
  return list.length ? list : undefined;
}

/** The MessageModel an event carries, or null when it is not a model event. */
export function modelFromEvent(event: unknown): MessageModel | null {
  const e = event as ModelEvent | null;
  if (e?.type === 'model') {
    const id = text(e.model?.id);
    if (!id) return null;
    return { id, name: text(e.model?.name), local: e.model?.local === true, skipped: skippedList(e.skipped) };
  }
  if (e?.type === 'model_fallback') {
    const id = text(e.model);
    if (!id) return null;
    return { id, name: text(e.name), local: e.local === true, fallback: true, failedModel: text(e.failedModel) };
  }
  return null;
}

/**
 * Applies a model event to the last message when it is the assistant reply
 * being written. Returns the same array when nothing changes.
 */
export function withModelEvent<T extends { role: string; model?: MessageModel }>(messages: T[], event: unknown): T[] {
  const model = modelFromEvent(event);
  const last = messages[messages.length - 1];
  if (!model || !last || last.role !== 'assistant') return messages;
  // A fallback keeps what the stream said about skipped models.
  const merged = model.fallback ? { ...model, skipped: last.model?.skipped } : model;
  return [...messages.slice(0, -1), { ...last, model: merged }];
}

/** The model recorded on a stored reply (migration 163), if any. */
export function modelFromHistory(row: { model_id?: unknown; model_fallback?: unknown }): MessageModel | undefined {
  const id = text(row.model_id);
  if (!id) return undefined;
  const entry = MODELS.find((model) => model.id === id);
  return { id, name: entry?.name, local: entry?.provider === 'ollama', fallback: row.model_fallback === true };
}
