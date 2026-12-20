/**
 * V1 Agent Monitor Benchmark (spec section 4.7).
 * Stores admin-defined reference questions per agent and executes them through
 * the real chat pipeline (tagged source='test') to compare quality, cost, and
 * response time across prompt or model changes.
 *
 * Gated by ALLERAC_V1_TRACES_ENABLED === "true".
 */

import pool from '@/app/clients/db';
import { runWithKeyAttribution } from '@/app/lib/v1-attribution';
import { runWithTrace } from '@/app/lib/v1-traces';
import { getActiveRelease, getDraft, runWithReleaseContext } from '@/app/lib/v1-releases';
import { ChatService } from '@/app/services/database/chat.service';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import { findModel, resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import type { ChatProvider } from '@/app/services/chat/chat-request-parser';

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

export interface BenchmarkQuestion {
  id: string;
  domainSlug: string;
  question: string;
  expectedNotes: string | null;
  createdAt: string | null;
}

export interface BenchmarkResultRow {
  id: string;
  runId: string;
  questionId: string | null;
  question: string;
  answer: string;
  durationMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: number | null;
  rating: number | null;
  error: string | null;
}

export interface BenchmarkRun {
  id: string;
  domainSlug: string;
  mode: 'draft' | 'published';
  releaseId: string | null;
  releaseVersion: number | null;
  modelId: string | null;
  totalQuestions: number;
  avgDurationMs: number | null;
  totalCostUsd: number;
  goodCount: number;
  badCount: number;
  createdAt: string | null;
  results: BenchmarkResultRow[];
}

export async function listBenchmarkQuestions(domain: string): Promise<BenchmarkQuestion[]> {
  const res = await pool.query(
    `SELECT id, domain_slug, question, expected_notes, created_at
     FROM agent_benchmark_questions
     WHERE domain_slug = $1
     ORDER BY created_at ASC`,
    [domain],
  );
  return res.rows.map((r: Record<string, unknown>) => ({
    id: String(r.id),
    domainSlug: String(r.domain_slug),
    question: String(r.question),
    expectedNotes: r.expected_notes == null ? null : String(r.expected_notes),
    createdAt: iso(r.created_at),
  }));
}

export async function addBenchmarkQuestion(
  domain: string,
  question: string,
  expectedNotes: string | null,
  userId: string | null,
): Promise<BenchmarkQuestion> {
  const row = (await pool.query(
    `INSERT INTO agent_benchmark_questions (domain_slug, question, expected_notes, created_by)
     VALUES ($1, $2, $3, $4)
     RETURNING id, domain_slug, question, expected_notes, created_at`,
    [domain, question.trim(), expectedNotes?.trim() || null, userId],
  )).rows[0];
  return {
    id: String(row.id),
    domainSlug: String(row.domain_slug),
    question: String(row.question),
    expectedNotes: row.expected_notes == null ? null : String(row.expected_notes),
    createdAt: iso(row.created_at),
  };
}

export async function deleteBenchmarkQuestion(id: string): Promise<boolean> {
  const res = await pool.query('DELETE FROM agent_benchmark_questions WHERE id = $1 RETURNING id', [id]);
  return res.rows.length > 0;
}

export async function listBenchmarkRuns(domain: string, limit = 15): Promise<BenchmarkRun[]> {
  const runsRes = await pool.query(
    `SELECT id, domain_slug, mode, release_id, release_version, model_id,
            total_questions, avg_duration_ms, total_cost_usd, created_at
     FROM agent_benchmark_runs
     WHERE domain_slug = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [domain, limit],
  );
  if (runsRes.rows.length === 0) return [];
  const runIds = runsRes.rows.map((r: Record<string, unknown>) => String(r.id));
  const resultsRes = await pool.query(
    `SELECT id, run_id, question_id, question, answer, duration_ms,
            prompt_tokens, completion_tokens, cost_usd, rating, error
     FROM agent_benchmark_results
     WHERE run_id = ANY($1::uuid[])
     ORDER BY created_at ASC`,
    [runIds],
  );
  const byRun = new Map<string, BenchmarkResultRow[]>();
  for (const r of resultsRes.rows) {
    const rid = String(r.run_id);
    const arr = byRun.get(rid) ?? [];
    arr.push({
      id: String(r.id),
      runId: rid,
      questionId: r.question_id ? String(r.question_id) : null,
      question: String(r.question),
      answer: String(r.answer ?? ''),
      durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
      promptTokens: r.prompt_tokens == null ? null : Number(r.prompt_tokens),
      completionTokens: r.completion_tokens == null ? null : Number(r.completion_tokens),
      costUsd: r.cost_usd == null ? null : Number(r.cost_usd),
      rating: r.rating == null ? null : Number(r.rating),
      error: r.error == null ? null : String(r.error),
    });
    byRun.set(rid, arr);
  }

  return runsRes.rows.map((r: Record<string, unknown>) => {
    const rid = String(r.id);
    const results = byRun.get(rid) ?? [];
    return {
      id: rid,
      domainSlug: String(r.domain_slug),
      mode: r.mode === 'draft' ? 'draft' : 'published',
      releaseId: r.release_id ? String(r.release_id) : null,
      releaseVersion: r.release_version == null ? null : Number(r.release_version),
      modelId: r.model_id == null ? null : String(r.model_id),
      totalQuestions: Number(r.total_questions ?? results.length),
      avgDurationMs: r.avg_duration_ms == null ? null : Number(r.avg_duration_ms),
      totalCostUsd: Number(r.total_cost_usd ?? 0),
      goodCount: results.filter((x) => x.rating === 1).length,
      badCount: results.filter((x) => x.rating === -1).length,
      createdAt: iso(r.created_at),
      results,
    };
  });
}

export async function rateBenchmarkResult(resultId: string, rating: -1 | 0 | 1): Promise<boolean> {
  const res = await pool.query(
    'UPDATE agent_benchmark_results SET rating = $2 WHERE id = $1 RETURNING id',
    [resultId, rating],
  );
  return res.rows.length > 0;
}

const chatService = new ChatService();

/** Executes all reference questions for a domain against draft or published release. */
export async function executeAgentBenchmark(
  domain: string,
  mode: 'draft' | 'published',
  adminUserId: string,
): Promise<BenchmarkRun> {
  const questions = await listBenchmarkQuestions(domain);
  if (questions.length === 0) {
    throw new Error('Add at least one reference question before running a benchmark.');
  }

  const draft = mode === 'draft' ? await getDraft(domain) : null;
  const activeRelease = await getActiveRelease(domain).catch(() => null);
  const relModel = findModel(mode === 'draft' ? draft?.model?.primaryModelId : activeRelease?.model?.primaryModelId);

  let modelId: string;
  let provider: ChatProvider;
  if (relModel) {
    modelId = relModel.id;
    provider = relModel.provider as ChatProvider;
  } else {
    const configured = await resolveChatModel({ userId: adminUserId, domainSlug: domain });
    modelId = configured.modelId;
    provider = configured.provider as ChatProvider;
  }

  const runRow = (await pool.query(
    `INSERT INTO agent_benchmark_runs (domain_slug, mode, release_id, release_version, model_id, total_questions, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      domain,
      mode,
      mode === 'published' ? (activeRelease?.id ?? null) : null,
      mode === 'published' ? (activeRelease?.version ?? null) : null,
      modelId,
      questions.length,
      adminUserId,
    ],
  )).rows[0];
  const runId = String(runRow.id);

  const durations: number[] = [];
  let totalCost = 0;

  for (const q of questions) {
    const started = Date.now();
    let answer = '';
    let errorMsg: string | null = null;
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let costUsd: number | null = null;

    try {
      const convId = await chatService.createConversation(adminUserId, `Benchmark: ${domain}`, domain);
      const previewInstructions = mode === 'draft' && draft ? draft.instructions : undefined;
      const previewConfig = mode === 'draft' && draft
        ? { tools: draft.tools, rules: draft.rules, model: draft.model }
        : undefined;

      const res = await runWithKeyAttribution({ apiKeyId: null, source: 'test' }, () =>
        runWithTrace(domain, () =>
          runWithReleaseContext({ previewInstructions, previewConfig, releaseId: null }, () =>
            executeChatMessage({
              user: { id: adminUserId, email: '', name: '', is_admin: true, created_at: new Date() },
              conversationId: convId,
              domain,
              message: q.question,
              modelId,
              provider,
              locale: 'en',
            }),
          ),
        ),
      );
      answer = res.content;

      const usage = (await pool.query(
        `SELECT prompt_tokens, completion_tokens, cost_usd
         FROM message_traces WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [convId],
      ).catch(() => ({ rows: [] }))).rows[0];
      if (usage) {
        promptTokens = usage.prompt_tokens == null ? null : Number(usage.prompt_tokens);
        completionTokens = usage.completion_tokens == null ? null : Number(usage.completion_tokens);
        costUsd = usage.cost_usd == null ? null : Number(usage.cost_usd);
        if (costUsd != null) totalCost += costUsd;
      }
    } catch (e) {
      errorMsg = e instanceof Error ? e.message.slice(0, 500) : String(e).slice(0, 500);
    }

    const durationMs = Date.now() - started;
    durations.push(durationMs);

    await pool.query(
      `INSERT INTO agent_benchmark_results
         (run_id, question_id, question, answer, duration_ms, prompt_tokens, completion_tokens, cost_usd, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [runId, q.id, q.question, answer, durationMs, promptTokens, completionTokens, costUsd, errorMsg],
    );
  }

  const avgMs = durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null;
  await pool.query(
    'UPDATE agent_benchmark_runs SET avg_duration_ms = $2, total_cost_usd = $3 WHERE id = $1',
    [runId, avgMs, Number(totalCost.toFixed(6))],
  );

  const runs = await listBenchmarkRuns(domain, 1);
  return runs[0];
}
