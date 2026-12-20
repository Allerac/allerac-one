/**
 * Per-key attribution for V1 (decision D7).
 *
 * Off unless ALLERAC_V1_KEY_ATTRIBUTION_ENABLED is exactly "true". When off,
 * nothing in this module touches the database, so the code is safe before
 * migration 166 is applied. Every write here is best effort: attribution must
 * never break a public reply.
 *
 * The API key of the current request travels through AsyncLocalStorage, so the
 * usage recorder deep in the LLM service can attribute each provider call to
 * the key that sent the message without changing the public contract.
 */
import { AsyncLocalStorage } from 'async_hooks';
import pool from '@/app/clients/db';

export type UsageSource = 'public' | 'test';

export interface KeyAttributionContext {
  apiKeyId: string | null;
  source: UsageSource;
}

const storage = new AsyncLocalStorage<KeyAttributionContext>();

export function isKeyAttributionEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_KEY_ATTRIBUTION_ENABLED === 'true';
}

export function runWithKeyAttribution<T>(context: KeyAttributionContext, fn: () => Promise<T>): Promise<T> {
  if (!isKeyAttributionEnabled()) return fn();
  return storage.run(context, fn);
}

export function currentKeyAttribution(): KeyAttributionContext | undefined {
  return storage.getStore();
}

async function bestEffort(label: string, sql: string, params: unknown[]): Promise<void> {
  if (!isKeyAttributionEnabled()) return;
  try {
    await pool.query(sql, params);
  } catch (error) {
    console.error(`[KeyAttribution] ${label} failed:`, error);
  }
}

/** Records the key that created a conversation. */
export async function attributeConversation(conversationId: string, apiKeyId: string | null): Promise<void> {
  if (!apiKeyId) return;
  await bestEffort(
    'conversation attribution',
    'UPDATE chat_conversations SET api_key_id = $2 WHERE id = $1 AND api_key_id IS NULL',
    [conversationId, apiKeyId],
  );
}

/**
 * Records the key that sent the latest user message of a conversation. The
 * message row is written inside the chat pipeline, so it is tagged afterwards.
 */
export async function attributeLatestUserMessage(conversationId: string, apiKeyId: string | null): Promise<void> {
  if (!apiKeyId) return;
  await bestEffort(
    'message attribution',
    `UPDATE chat_messages SET api_key_id = $2
       WHERE id = (
         SELECT id FROM chat_messages
          WHERE conversation_id = $1 AND role = 'user'
          ORDER BY created_at DESC
          LIMIT 1
       ) AND api_key_id IS NULL`,
    [conversationId, apiKeyId],
  );
}

/** Adds a per-key usage row for a non-service (public or legacy) key. */
export async function recordPublicKeyUsage(apiKeyId: string, scope: string, allowed: boolean): Promise<void> {
  await bestEffort(
    'public key usage',
    'INSERT INTO control_api_key_usage (key_id, principal_id, scope, allowed) VALUES ($1, NULL, $2, $3)',
    [apiKeyId, scope, allowed],
  );
}
