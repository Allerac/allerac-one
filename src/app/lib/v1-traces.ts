/**
 * V1 traces, Monitor conversations, answer flags and 30-day retention
 * (decision D8).
 *
 * Off unless ALLERAC_V1_TRACES_ENABLED is exactly "true". When off, nothing
 * here reads or writes the database and chat answers are unchanged.
 *
 * A trace is collected per answer from the events the chat pipeline already
 * emits, then stored against the saved assistant message. Trace rows hold
 * metadata only (tool names, timings, model attempts, usage); message content
 * stays in chat_messages and is purged with it.
 */

import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import pool from '@/app/clients/db';
import { isPrivateOrMisconfigured, isPrivateUnit } from '@/app/lib/v2-private-units';
import { currentReleaseContext } from '@/app/lib/v1-releases';
import { currentBudgetMode } from '@/app/lib/v1-budget';
import { PUBLIC_DOMAINS } from '@/app/services/chat/public-domains';

export function isTracesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_TRACES_ENABLED === 'true';
}

export interface ToolStep {
  name: string;
  ok: boolean | null;
  ms: number | null;
}

export interface ModelAttempt {
  model: string;
  reason: string | null;
  failedModel: string | null;
}

export interface TraceCollector {
  requestId: string;
  startedAt: number;
  domain: string | null;
  toolSteps: ToolStep[];
  modelAttempts: ModelAttempt[];
  error: string | null;
}

const storage = new AsyncLocalStorage<TraceCollector>();

export function runWithTrace<T>(domain: string | null, fn: () => Promise<T>): Promise<T> {
  if (!isTracesEnabled()) return fn();
  const collector: TraceCollector = {
    requestId: randomUUID(),
    startedAt: Date.now(),
    domain,
    toolSteps: [],
    modelAttempts: [],
    error: null,
  };
  return storage.run(collector, fn);
}

export function currentTrace(): TraceCollector | undefined {
  return storage.getStore();
}

/** Records one pipeline event in the current trace. Never throws. */
export function observeTraceEvent(event: Record<string, unknown>): void {
  const trace = storage.getStore();
  if (!trace) return;
  try {
    if (event.type === 'tool_call') {
      const name = typeof event.name === 'string' ? event.name.slice(0, 80) : 'unknown';
      if (trace.toolSteps.length < 50) trace.toolSteps.push({ name, ok: null, ms: null });
    } else if (event.type === 'tool_result') {
      const step = [...trace.toolSteps].reverse().find((s) => s.name === event.name && s.ok === null);
      if (step) step.ok = event.success !== false;
    } else if (event.type === 'model_fallback') {
      trace.modelAttempts.push({
        model: typeof event.model === 'string' ? event.model : 'unknown',
        reason: typeof event.reason === 'string' ? event.reason : 'provider_error',
        failedModel: typeof event.failedModel === 'string' ? event.failedModel : null,
      });
    } else if (event.type === 'error') {
      trace.error = 'error';
    }
  } catch {
    // Tracing must never break an answer.
  }
}

/** Wraps an emit callback so events are also observed by the trace. */
export function traceEmit<E extends object>(emit: ((event: E) => void) | undefined): ((event: E) => void) | undefined {
  if (!storage.getStore()) return emit;
  return (event: E) => {
    observeTraceEvent(event as Record<string, unknown>);
    emit?.(event);
  };
}

/** Stores the trace of the latest assistant message of a conversation. Best effort. */
export async function saveTrace(conversationId: string, domain: string, model: string | null, provider: string | null, userId: string | null = null): Promise<void> {
  const trace = storage.getStore();
  if (!isTracesEnabled() || !trace) return;
  try {
    const message = await pool.query(
      `SELECT id, release_id FROM chat_messages
       WHERE conversation_id = $1 AND role = 'assistant'
       ORDER BY created_at DESC LIMIT 1`,
      [conversationId],
    );
    const row = message.rows[0];
    const usage = await pool.query(
      `SELECT COALESCE(SUM(prompt_tokens), 0) AS p, COALESCE(SUM(completion_tokens), 0) AS c,
              SUM(estimated_cost_usd) AS cost, COUNT(*) FILTER (WHERE estimated_cost_usd IS NULL) AS unpriced
       FROM tokens_usage WHERE conversation_id = $1 AND timestamp >= to_timestamp($2 / 1000.0)`,
      [conversationId, trace.startedAt - 1000],
    );
    const u = usage.rows[0] ?? {};
    const release = currentReleaseContext();
    const baseParams = [
      row?.id ?? null,
      conversationId,
      domain,
      trace.requestId,
      row?.release_id ?? release?.releaseId ?? null,
      typeof release?.previewInstructions === 'string',
      currentBudgetMode() ?? 'normal',
      model,
      provider,
      JSON.stringify(trace.modelAttempts),
      JSON.stringify(trace.toolSteps),
      Date.now() - trace.startedAt,
      Number(u.p) || 0,
      Number(u.c) || 0,
      u.cost == null || Number(u.unpriced) > 0 ? null : Number(u.cost),
      trace.error,
    ];
    if (userId) {
      await pool.query(
        `INSERT INTO message_traces
           (message_id, conversation_id, domain_slug, request_id, release_id, preview, mode, model, provider,
            model_attempts, tool_steps, sources, duration_ms, prompt_tokens, completion_tokens, cost_usd, error, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, '[]'::jsonb, $12, $13, $14, $15, $16, $17)`,
        [...baseParams, userId],
      );
    } else {
      await pool.query(
        `INSERT INTO message_traces
           (message_id, conversation_id, domain_slug, request_id, release_id, preview, mode, model, provider,
            model_attempts, tool_steps, sources, duration_ms, prompt_tokens, completion_tokens, cost_usd, error)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, '[]'::jsonb, $12, $13, $14, $15, $16)`,
        baseParams,
      );
    }
  } catch (error) {
    console.error('[v1-traces] Could not store the trace:', error);
  }
}

// Retention -----------------------------------------------------------------

export const RETENTION_DAYS = 30;
const PURGE_JOB = 'conversation_purge';

export interface PurgeResult {
  ran: boolean;
  conversations: number;
  reason?: string;
}

/**
 * Deletes public-domain conversations whose last message is older than 30 days,
 * plus conversations without messages older than 30 days. Messages, traces,
 * flags, summaries and segments go with them (cascades). tokens_usage rows are
 * kept; their conversation_id is cleared. Preview conversations follow the
 * same rule.
 *
 * Persisted and restart-safe: the job row is locked, and a run is skipped when
 * the last successful run finished less than 20 hours ago, so restarts do not
 * purge more than once a day.
 */
export async function runConversationPurge(options: { force?: boolean; now?: Date } = {}): Promise<PurgeResult> {
  if (!isTracesEnabled()) return { ran: false, conversations: 0, reason: 'disabled' };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO v1_maintenance_jobs (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`,
      [PURGE_JOB],
    );
    const job = await client.query(
      `SELECT last_finished_at, last_status FROM v1_maintenance_jobs WHERE name = $1 FOR UPDATE`,
      [PURGE_JOB],
    );
    const last = job.rows[0]?.last_finished_at ? new Date(job.rows[0].last_finished_at).getTime() : 0;
    const now = (options.now ?? new Date()).getTime();
    if (!options.force && job.rows[0]?.last_status === 'ok' && now - last < 20 * 3_600_000) {
      await client.query('COMMIT');
      return { ran: false, conversations: 0, reason: 'already_ran_today' };
    }
    await client.query(`UPDATE v1_maintenance_jobs SET last_started_at = NOW(), runs = runs + 1 WHERE name = $1`, [PURGE_JOB]);
    const cutoff = new Date(now - RETENTION_DAYS * 86_400_000);
    const privateMode = isPrivateUnit();
    const stale = privateMode
      ? await client.query(
          `SELECT c.id FROM chat_conversations c
           WHERE COALESCE((SELECT MAX(m.created_at) FROM chat_messages m WHERE m.conversation_id = c.id), c.created_at) < $1`,
          [cutoff],
        )
      : await client.query(
          `SELECT c.id FROM chat_conversations c
           WHERE c.domain_slug = ANY($2::text[])
             AND COALESCE((SELECT MAX(m.created_at) FROM chat_messages m WHERE m.conversation_id = c.id), c.created_at) < $1`,
          [cutoff, [...PURGE_DOMAINS]],
        );
    const ids: string[] = stale.rows.map((r: { id: string }) => r.id);
    if (ids.length > 0) {
      // Improvement-chat messages that quote a flagged answer of these conversations.
      await client.query(
        `DELETE FROM skill_chat_messages s USING message_flags f
         WHERE f.conversation_id = ANY($1::uuid[]) AND s.content LIKE '%[flag:' || f.id::text || ']%'`,
        [ids],
      );
      await client.query(`UPDATE tokens_usage SET conversation_id = NULL WHERE conversation_id = ANY($1::uuid[])`, [ids]);
      await client.query(`DELETE FROM chat_conversations WHERE id = ANY($1::uuid[])`, [ids]);
    }
    await client.query(
      `UPDATE v1_maintenance_jobs SET last_finished_at = NOW(), last_status = 'ok', last_detail = $2 WHERE name = $1`,
      [PURGE_JOB, JSON.stringify({ conversations: ids.length, retentionDays: RETENTION_DAYS })],
    );
    await client.query('COMMIT');
    if (ids.length > 0) console.log(`[v1-traces] Purged ${ids.length} conversation(s) older than ${RETENTION_DAYS} days.`);
    return { ran: true, conversations: ids.length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[v1-traces] Conversation purge failed:', error);
    return { ran: false, conversations: 0, reason: 'error' };
  } finally {
    client.release();
  }
}

const PURGE_DOMAINS: readonly string[] = PUBLIC_DOMAINS;

let purgeTimer: ReturnType<typeof setInterval> | null = null;

/** Starts the daily purge check. No-op while the flag is off. */
export function startConversationPurge(): void {
  if (!isTracesEnabled() || purgeTimer) return;
  const tick = () => { void runConversationPurge(); };
  setTimeout(tick, 60_000).unref?.();
  purgeTimer = setInterval(tick, 6 * 3_600_000);
  purgeTimer.unref?.();
}

// Monitor conversations and flags ---------------------------------------------

export interface MonitorConversation {
  id: string;
  title: string;
  domainSlug: string | null;
  apiKeyId: string | null;
  messageCount: number;
  lastMessageAt: string | null;
  flagged: boolean;
  errors: number;
  costUsd: number | null;
}

const isoOrNull = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

export async function listMonitorConversations(filter: {
  domain?: string | null;
  apiKeyId?: string | null;
  flaggedOnly?: boolean;
  errorsOnly?: boolean;
  from?: string | null;
  to?: string | null;
  limit?: number;
}): Promise<MonitorConversation[]> {
  if (isPrivateOrMisconfigured()) return [];
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const result = await pool.query(
    `SELECT c.id, c.title, c.domain_slug, c.api_key_id,
            (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS message_count,
            (SELECT MAX(m.created_at) FROM chat_messages m WHERE m.conversation_id = c.id) AS last_message_at,
            EXISTS (SELECT 1 FROM message_flags f WHERE f.conversation_id = c.id) AS flagged,
            (SELECT COUNT(*) FROM message_traces t WHERE t.conversation_id = c.id AND t.error IS NOT NULL) AS errors,
            (SELECT SUM(estimated_cost_usd) FROM tokens_usage u WHERE u.conversation_id = c.id) AS cost
     FROM chat_conversations c
     WHERE ($1::text IS NULL OR c.domain_slug = $1)
       AND ($2::uuid IS NULL OR c.api_key_id = $2 OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.conversation_id = c.id AND m.api_key_id = $2))
       AND ($3::boolean = FALSE OR EXISTS (SELECT 1 FROM message_flags f WHERE f.conversation_id = c.id))
       AND ($4::boolean = FALSE OR EXISTS (SELECT 1 FROM message_traces t WHERE t.conversation_id = c.id AND t.error IS NOT NULL))
       AND ($6::date IS NULL OR COALESCE((SELECT MAX(m.created_at) FROM chat_messages m WHERE m.conversation_id = c.id), c.created_at) >= $6::date)
       AND ($7::date IS NULL OR COALESCE((SELECT MAX(m.created_at) FROM chat_messages m WHERE m.conversation_id = c.id), c.created_at) < ($7::date + interval '1 day'))
     ORDER BY last_message_at DESC NULLS LAST
     LIMIT $5`,
    [
      filter.domain ?? null,
      filter.apiKeyId ?? null,
      filter.flaggedOnly === true,
      filter.errorsOnly === true,
      limit,
      filter.from ?? null,
      filter.to ?? null,
    ],
  );
  return result.rows.map((r: Record<string, unknown>) => ({
    id: String(r.id),
    title: String(r.title ?? ''),
    domainSlug: r.domain_slug == null ? null : String(r.domain_slug),
    apiKeyId: r.api_key_id == null ? null : String(r.api_key_id),
    messageCount: Number(r.message_count) || 0,
    lastMessageAt: isoOrNull(r.last_message_at),
    flagged: r.flagged === true,
    errors: Number(r.errors) || 0,
    costUsd: r.cost == null ? null : Number(r.cost),
  }));
}

export async function getMonitorConversation(conversationId: string) {
  if (isPrivateOrMisconfigured()) return null;
  const conv = await pool.query(
    'SELECT id, title, domain_slug, api_key_id, created_at FROM chat_conversations WHERE id = $1',
    [conversationId],
  );
  if (!conv.rows[0]) return null;
  const messages = await pool.query(
    `SELECT m.id, m.role, m.content, m.created_at, m.model_id, m.api_key_id, m.release_id,
            f.id AS flag_id, f.note AS flag_note, f.sent_to_improvement_at
     FROM chat_messages m LEFT JOIN message_flags f ON f.message_id = m.id
     WHERE m.conversation_id = $1 ORDER BY m.created_at, m.id`,
    [conversationId],
  );
  const traces = await pool.query(
    `SELECT id, message_id, request_id, release_id, preview, mode, model, provider, model_attempts, tool_steps,
            sources, duration_ms, prompt_tokens, completion_tokens, cost_usd, error, created_at
     FROM message_traces WHERE conversation_id = $1 ORDER BY created_at`,
    [conversationId],
  );
  return {
    conversation: {
      id: conv.rows[0].id,
      title: conv.rows[0].title,
      domainSlug: conv.rows[0].domain_slug,
      apiKeyId: conv.rows[0].api_key_id,
      createdAt: isoOrNull(conv.rows[0].created_at),
    },
    messages: messages.rows.map((m: Record<string, unknown>) => ({
      id: m.id, role: m.role, content: m.content, createdAt: isoOrNull(m.created_at), modelId: m.model_id,
      apiKeyId: m.api_key_id, releaseId: m.release_id, flagId: m.flag_id ?? null, flagNote: m.flag_note ?? null,
      sentToImprovementAt: isoOrNull(m.sent_to_improvement_at),
    })),
    traces: traces.rows.map((t: Record<string, unknown>) => ({
      id: t.id, messageId: t.message_id, requestId: t.request_id, releaseId: t.release_id, preview: t.preview,
      mode: t.mode, model: t.model, provider: t.provider, modelAttempts: t.model_attempts, toolSteps: t.tool_steps,
      sources: t.sources, durationMs: t.duration_ms, promptTokens: t.prompt_tokens, completionTokens: t.completion_tokens,
      costUsd: t.cost_usd == null ? null : Number(t.cost_usd), error: t.error, createdAt: isoOrNull(t.created_at),
    })),
  };
}

/** Flags an assistant message as bad. Flagging twice updates the note. */
export async function flagMessage(messageId: string, note: string | null, userId: string | null): Promise<{ id: string } | null> {
  if (isPrivateOrMisconfigured()) return null;
  const msg = await pool.query(
    `SELECT m.id, m.conversation_id, m.content, c.domain_slug FROM chat_messages m
     JOIN chat_conversations c ON c.id = m.conversation_id
     WHERE m.id = $1 AND m.role = 'assistant'`,
    [messageId],
  );
  const row = msg.rows[0];
  if (!row) return null;
  const result = await pool.query(
    `INSERT INTO message_flags (message_id, conversation_id, domain_slug, note, answer_excerpt, flagged_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (message_id) DO UPDATE SET note = EXCLUDED.note
     RETURNING id`,
    [row.id, row.conversation_id, row.domain_slug, note, String(row.content ?? '').slice(0, 2000), userId],
  );
  return { id: result.rows[0].id };
}

/**
 * Sends a flag to the improvement chat of the domain's skill: adds a user
 * message quoting the flagged answer and the note. It proposes nothing by
 * itself; the admin continues the chat. Returns null when the flag or the
 * domain skill is missing.
 */
export async function sendFlagToImprovementChat(flagId: string, userId: string): Promise<{ skillId: string } | null> {
  if (isPrivateOrMisconfigured()) return null;
  const flag = (await pool.query('SELECT * FROM message_flags WHERE id = $1', [flagId])).rows[0];
  if (!flag || !flag.domain_slug) return null;
  const skill = (await pool.query(
    'SELECT skill_id FROM domain_skill_defaults WHERE domain_slug = $1',
    [flag.domain_slug],
  )).rows[0];
  if (!skill) return null;
  const content = [
    `Flagged answer [flag:${flag.id}] from Monitor${flag.note ? ` (note: ${flag.note})` : ''}:`,
    '',
    String(flag.answer_excerpt ?? ''),
    '',
    'Please propose an instruction change that avoids this problem.',
  ].join('\n');
  await pool.query(
    `INSERT INTO skill_chat_messages (skill_id, user_id, domain_slug, role, content)
     VALUES ($1, $2, $3, 'user', $4)`,
    [skill.skill_id, userId, flag.domain_slug, content],
  );
  await pool.query('UPDATE message_flags SET sent_to_improvement_at = NOW() WHERE id = $1', [flagId]);
  return { skillId: skill.skill_id };
}
