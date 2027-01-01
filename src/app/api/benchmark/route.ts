/**
 * /api/benchmark — SSE streaming benchmark Route Handler
 *
 * Runs 4 standardized prompts against the selected model and streams results.
 * Uses direct LLM calls (no RAG, memory, or tools) for clean timing measurements.
 *
 * SSE events:
 *   {"type":"test_start","name":"latency","label":"Latency"}
 *   {"type":"test_done","name":"latency","ttft_ms":234,"total_ms":1200,"chars":2,"tps":null}
 *   {"type":"done","runId":"uuid"}
 *   {"type":"error","message":"..."}
 */

import Anthropic from '@anthropic-ai/sdk';
import { requireApiUser } from '@/app/api/v1/_lib/auth';
import { apiAuthError } from '@/app/api/v1/_lib/responses';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import { SystemSettingsService } from '@/app/services/system/system-settings.service';
import pool from '@/app/clients/db';
import { providerBaseUrl } from '@/app/services/llm/provider-credentials';
import {
  estimateUsage,
  recordLlmUsage,
  usageFromAnthropic,
  usageFromOpenAI,
  type NormalizedUsage,
} from '@/app/services/llm/usage';
import {
  acquireOperationLimitAsync,
  operationLimitResponse,
} from '@/app/lib/operation-limiter';

const userSettingsService = new UserSettingsService();
const systemSettingsService = new SystemSettingsService();

const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://ollama:11434';
const GITHUB_BASE_URL = providerBaseUrl('github');
const GEMINI_BASE_URL = providerBaseUrl('gemini');
const OPENAI_BASE_URL = providerBaseUrl('openai');
const ALLOWED_PROVIDERS = new Set(['ollama', 'github', 'gemini', 'anthropic', 'openai']);
const MODEL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/;
// OpenAI's reasoning family (o1/o3/gpt-5.x) only accepts the default
// temperature and requires max_completion_tokens instead of max_tokens.
const OPENAI_REASONING_MODEL_PATTERN = /^(o\d|gpt-5)/;

interface BenchmarkPrompt {
  name: string;
  label: string;
  prompt: string;
}

const BENCHMARK_PROMPTS: BenchmarkPrompt[] = [
  {
    name: 'latency',
    label: 'Latency',
    prompt: 'Reply with only the single word: OK',
  },
  {
    name: 'short_gen',
    label: 'Short Generation',
    prompt: 'List exactly 5 programming languages, one per line, no explanations.',
  },
  {
    name: 'reasoning',
    label: 'Reasoning',
    prompt: 'A train travels 120km in 1.5 hours. What is its average speed in km/h? Answer with just the number and unit.',
  },
  {
    name: 'long_gen',
    label: 'Long Generation',
    prompt: 'Write a 150-word introduction to artificial intelligence for complete beginners.',
  },
];

function encode(obj: object): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`);
}

async function runOllamaPrompt(
  modelId: string,
  prompt: string,
  signal: AbortSignal,
): Promise<{ ttft_ms: number | null; total_ms: number; chars: number; tokens: number | null; tps: number | null }> {
  const startTime = Date.now();
  let ttft: number | null = null;
  let content = '';
  let evalCount: number | null = null;
  let evalDuration: number | null = null; // nanoseconds

  const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: modelId,
      messages: [
        { role: 'system', content: 'You are a helpful assistant. Be concise.' },
        { role: 'user', content: prompt },
      ],
      stream: true,
      options: { temperature: 0.1, num_predict: 400 },
    }),
    signal,
  });

  if (!response.ok) throw new Error(`Ollama error: ${response.status}`);

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed.message?.content) {
          if (ttft === null) ttft = Date.now() - startTime;
          content += parsed.message.content;
        }
        if (parsed.done) {
          evalCount = parsed.eval_count ?? null;
          evalDuration = parsed.eval_duration ?? null; // nanoseconds
        }
      } catch { /* skip */ }
    }
  }

  const totalMs = Date.now() - startTime;
  const tps = evalCount && evalDuration && evalDuration > 0
    ? parseFloat((evalCount / (evalDuration / 1e9)).toFixed(2))
    : content.length > 0
      ? parseFloat(((content.length * 0.75) / (totalMs / 1000)).toFixed(2))
      : null;

  return { ttft_ms: ttft, total_ms: totalMs, chars: content.length, tokens: evalCount, tps };
}

async function runOpenAICompatiblePrompt(
  baseUrl: string,
  token: string,
  modelId: string,
  prompt: string,
  signal: AbortSignal,
): Promise<{ ttft_ms: number | null; total_ms: number; chars: number; tokens: number | null; tps: number | null; usage?: NormalizedUsage | null }> {
  const startTime = Date.now();
  let ttft: number | null = null;
  let content = '';
  let completionTokens: number | null = null;
  let lastUsage: unknown = null;

  const isOpenAIReasoning = baseUrl === OPENAI_BASE_URL && OPENAI_REASONING_MODEL_PATTERN.test(modelId);
  const body: Record<string, unknown> = {
    model: modelId,
    messages: [
      { role: 'system', content: 'You are a helpful assistant. Be concise.' },
      { role: 'user', content: prompt },
    ],
    stream: true,
    // Paid providers report usage at the end of the stream (GitHub Models is free).
    ...(baseUrl !== GITHUB_BASE_URL && { stream_options: { include_usage: true } }),
    ...(isOpenAIReasoning ? { max_completion_tokens: 400 } : { temperature: 0.1, max_tokens: 400 }),
  };

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) throw new Error(`API error: ${response.status}`);

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data: ')) continue;
      const data = trimmed.slice(6);
      if (data === '[DONE]') continue;
      try {
        const parsed = JSON.parse(data);
        const token = parsed.choices?.[0]?.delta?.content;
        if (token) {
          if (ttft === null) ttft = Date.now() - startTime;
          content += token;
        }
        if (parsed.usage) lastUsage = parsed.usage;
        if (parsed.usage?.completion_tokens) {
          completionTokens = parsed.usage.completion_tokens;
        }
      } catch { /* skip */ }
    }
  }

  const totalMs = Date.now() - startTime;
  const tokens = completionTokens ?? (content.length > 0 ? Math.round(content.length * 0.75) : null);
  const tps = tokens && totalMs > 0
    ? parseFloat((tokens / (totalMs / 1000)).toFixed(2))
    : null;
  const usage = usageFromOpenAI(lastUsage) ?? estimateUsage(prompt, content);

  return { ttft_ms: ttft, total_ms: totalMs, chars: content.length, tokens, tps, usage };
}

async function runAnthropicPrompt(
  token: string,
  modelId: string,
  prompt: string,
): Promise<{ ttft_ms: number | null; total_ms: number; chars: number; tokens: number | null; tps: number | null; usage?: NormalizedUsage | null }> {
  const startTime = Date.now();
  const client = new Anthropic({ apiKey: token });
  let ttft: number | null = null;
  let content = '';
  let inputTokens = 0;
  let outputTokens = 0;

  const stream = client.messages.stream({
    model: modelId,
    max_tokens: 400,
    system: 'You are a helpful assistant. Be concise.',
    messages: [
      { role: 'user', content: prompt },
    ],
  });

  let firstChunk = true;
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      if (firstChunk) {
        ttft = Date.now() - startTime;
        firstChunk = false;
      }
      content += event.delta.text;
    }
    if (event.type === 'message_start' && event.message.usage) {
      inputTokens = event.message.usage.input_tokens;
    }
    if (event.type === 'message_delta' && event.usage) {
      outputTokens = event.usage.output_tokens;
    }
  }

  const totalMs = Date.now() - startTime;
  const tokens = outputTokens || (content.length > 0 ? Math.round(content.length * 0.75) : null);
  const tps = tokens && totalMs > 0
    ? parseFloat((tokens / (totalMs / 1000)).toFixed(2))
    : null;
  const usage = usageFromAnthropic({ input_tokens: inputTokens, output_tokens: outputTokens })
    ?? estimateUsage(prompt, content);

  return { ttft_ms: ttft, total_ms: totalMs, chars: content.length, tokens, tps, usage };
}

export async function POST(request: Request) {
  // Auth and body must be read here — cookies()/headers() lose context inside ReadableStream callbacks
  let user;
  try {
    user = await requireApiUser('benchmark:write', request);
  } catch (error) {
    const authError = apiAuthError(error);
    if (authError) return authError;
    return Response.json({ error: 'Authentication failed' }, { status: 500 });
  }

  let body: { model?: string; provider?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const { model: modelId, provider } = body;
  if (
    !modelId
    || !MODEL_ID_PATTERN.test(modelId)
    || !provider
    || !ALLOWED_PROVIDERS.has(provider)
  ) {
    return Response.json({ error: 'Invalid model or provider' }, { status: 400 });
  }

  const [settings, systemSettings] = await Promise.all([
    userSettingsService.loadUserSettings(user.id),
    systemSettingsService.loadAll(),
  ]);
  const githubToken = settings?.github_token || systemSettings.github_token || process.env.GITHUB_TOKEN || '';
  const geminiToken = settings?.google_api_key || systemSettings.google_api_key || '';
  const anthropicToken = settings?.anthropic_api_key || systemSettings.anthropic_api_key || '';
  const openaiToken = settings?.openai_api_key || systemSettings.openai_api_key || process.env.OPENAI_API_KEY || '';
  const userId = user.id;
  const providerToken = provider === 'github'
    ? githubToken
    : provider === 'gemini'
      ? geminiToken
      : provider === 'anthropic'
        ? anthropicToken
        : provider === 'openai'
          ? openaiToken
          : 'local';
  if (!providerToken) {
    return Response.json({ error: `API key for ${provider} is not configured` }, { status: 422 });
  }

  const limitResult = await acquireOperationLimitAsync('benchmark', userId);
  if (!limitResult.allowed) {
    return operationLimitResponse(limitResult);
  }

  const stream = new ReadableStream({
    async start(controller) {
      try {

        const runId = crypto.randomUUID();
        const abortCtrl = new AbortController();

        const runPrompt = async (prompt: string): Promise<{ ttft_ms: number | null; total_ms: number; chars: number; tokens: number | null; tps: number | null; usage?: NormalizedUsage | null }> => {
          const run: { ttft_ms: number | null; total_ms: number; chars: number; tokens: number | null; tps: number | null; usage?: NormalizedUsage | null } = provider === 'ollama'
            ? await runOllamaPrompt(modelId, prompt, abortCtrl.signal)
            : provider === 'gemini'
              ? await runOpenAICompatiblePrompt(GEMINI_BASE_URL, geminiToken, modelId, prompt, abortCtrl.signal)
              : provider === 'anthropic'
                ? await runAnthropicPrompt(anthropicToken, modelId, prompt)
                : provider === 'openai'
                  ? await runOpenAICompatiblePrompt(OPENAI_BASE_URL, openaiToken, modelId, prompt, abortCtrl.signal)
                  : await runOpenAICompatiblePrompt(GITHUB_BASE_URL, githubToken, modelId, prompt, abortCtrl.signal);
          // Benchmarks spend real credits: record them like any other call.
          if (run.usage) {
            await recordLlmUsage({
              provider,
              model: modelId,
              usage: run.usage,
              attribution: { purpose: 'benchmark', userId },
            });
          }
          return run;
        };

        // Warmup: silent request to load model into memory before measuring
        controller.enqueue(encode({ type: 'warmup_start' }));
        try {
          await runPrompt('Reply with only: OK');
        } catch { /* warmup failure is non-fatal */ }
        controller.enqueue(encode({ type: 'warmup_done' }));

        for (const bench of BENCHMARK_PROMPTS) {
          controller.enqueue(encode({ type: 'test_start', name: bench.name, label: bench.label }));

          let result: { ttft_ms: number | null; total_ms: number; chars: number; tokens: number | null; tps: number | null; usage?: NormalizedUsage | null };

          try {
            result = await runPrompt(bench.prompt);
          } catch (err: any) {
            controller.enqueue(encode({ type: 'test_error', name: bench.name, message: err.message }));
            continue;
          }

          controller.enqueue(encode({
            type: 'test_done',
            name: bench.name,
            ttft_ms: result.ttft_ms,
            total_ms: result.total_ms,
            chars: result.chars,
            tokens: result.tokens,
            tps: result.tps,
          }));

          // Save to DB
          try {
            await pool.query(
              `INSERT INTO benchmark_results
                (user_id, run_id, model, provider, prompt_name, prompt_label,
                 ttft_ms, total_ms, chars_generated, tokens_generated, tokens_per_second)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
              [
                userId, runId, modelId, provider,
                bench.name, bench.label,
                result.ttft_ms, result.total_ms, result.chars,
                result.tokens, result.tps,
              ]
            );
          } catch (dbErr) {
            console.error('[Benchmark] DB insert failed:', dbErr);
          }
        }

        controller.enqueue(encode({ type: 'done', runId }));
        controller.close();

      } catch (err: any) {
        controller.enqueue(encode({ type: 'error', message: err.message || 'Benchmark failed' }));
        controller.close();
      } finally {
        limitResult.lease.release();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...limitResult.headers,
    },
  });
}
