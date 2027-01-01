/**
 * /api/benchmark/vision — Test which models support image description
 *
 * Tests different models (Ollama, GitHub, Gemini, Anthropic) with the same image
 * and shows which ones can process it + their descriptions
 *
 * SSE events:
 *   {"type":"test_start","model":"gpt-4o","provider":"github"}
 *   {"type":"test_done","model":"gpt-4o","provider":"github","success":true,"ttft_ms":234,"total_ms":1200,"description":"..."}
 *   {"type":"test_error","model":"llava","provider":"ollama","error":"Model not found"}
 *   {"type":"done"}
 */

import Anthropic from '@anthropic-ai/sdk';
import { authenticationErrorResponse, requireCurrentUser, UnauthorizedError } from '@/app/lib/auth-session';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import { providerBaseUrl } from '@/app/services/llm/provider-credentials';
import {
  estimateTokens,
  recordLlmUsage,
  usageFromAnthropic,
  usageFromOpenAI,
  type NormalizedUsage,
} from '@/app/services/llm/usage';
import * as metricActions from '@/app/actions/metrics';
import {
  acquireOperationLimitAsync,
  operationLimitResponse,
} from '@/app/lib/operation-limiter';

const userSettingsService = new UserSettingsService();

const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://ollama:11434';
const GITHUB_BASE_URL = providerBaseUrl('github');
const GEMINI_BASE_URL = providerBaseUrl('gemini');
const OPENAI_BASE_URL = providerBaseUrl('openai');

/** Output-only estimate for when a provider sends no usage (the image's input tokens are unknown). */
function estimatedOutputUsage(text: string): NormalizedUsage {
  return {
    promptTokens: 0,
    completionTokens: estimateTokens(text),
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    estimated: true,
  };
}
const MAX_IMAGE_INPUT_LENGTH = 8 * 1024 * 1024;

interface VisionModel {
  model: string;
  provider: 'ollama' | 'github' | 'gemini' | 'anthropic' | 'openai';
  label: string;
}

const VISION_MODELS: VisionModel[] = [
  { model: 'gpt-4o', provider: 'github', label: 'GPT-4o (GitHub)' },
  { model: 'gemini-2.5-flash', provider: 'gemini', label: 'Gemini 2.5 Flash' },
  { model: 'gpt-5.6-sol', provider: 'openai', label: 'GPT-5.6 Sol (OpenAI)' },
];

function encode(obj: object): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`);
}

async function testOllamaVision(
  modelId: string,
  imageUrl: string,
  signal: AbortSignal,
): Promise<{ success: boolean; ttft_ms: number | null; total_ms: number; description: string; error?: string }> {
  const startTime = Date.now();
  let ttft: number | null = null;
  let description = '';

  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId,
        messages: [
          {
            role: 'user',
            content: 'Describe this image in detail.',
            images: [imageUrl], // Ollama accepts base64 directly
          },
        ],
        stream: true,
        options: { temperature: 0.7, num_predict: 500 },
      }),
      signal,
    });

    if (!response.ok) {
      const text = await response.text();
      return {
        success: false,
        ttft_ms: null,
        total_ms: Date.now() - startTime,
        description: '',
        error: `Ollama error ${response.status}: ${text.substring(0, 100)}`,
      };
    }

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
            description += parsed.message.content;
          }
        } catch {}
      }
    }

    return {
      success: true,
      ttft_ms: ttft,
      total_ms: Date.now() - startTime,
      description,
    };
  } catch (error: any) {
    return {
      success: false,
      ttft_ms: null,
      total_ms: Date.now() - startTime,
      description: '',
      error: error.message,
    };
  }
}

async function testOpenAIVision(
  baseUrl: string,
  token: string,
  modelId: string,
  imageUrl: string,
  signal: AbortSignal,
): Promise<{ success: boolean; ttft_ms: number | null; total_ms: number; description: string; error?: string; usage?: NormalizedUsage | null }> {
  const startTime = Date.now();
  let ttft: number | null = null;
  let description = '';
  let lastUsage: unknown = null;

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: modelId,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this image in detail.' },
              { type: 'image_url', image_url: { url: imageUrl } },
            ],
          },
        ],
        stream: true,
        ...(baseUrl !== GITHUB_BASE_URL && { stream_options: { include_usage: true } }),
        temperature: 0.7,
        max_tokens: 500,
      }),
      signal,
    });

    if (!response.ok) {
      const text = await response.text();
      return {
        success: false,
        ttft_ms: null,
        total_ms: Date.now() - startTime,
        description: '',
        error: `API error ${response.status}: ${text.substring(0, 100)}`,
      };
    }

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
          if (parsed.usage) lastUsage = parsed.usage;
          const token = parsed.choices?.[0]?.delta?.content;
          if (token) {
            if (ttft === null) ttft = Date.now() - startTime;
            description += token;
          }
        } catch {}
      }
    }

    return {
      success: true,
      ttft_ms: ttft,
      total_ms: Date.now() - startTime,
      description,
      usage: usageFromOpenAI(lastUsage) ?? estimatedOutputUsage(description),
    };
  } catch (error: any) {
    return {
      success: false,
      ttft_ms: null,
      total_ms: Date.now() - startTime,
      description: '',
      error: error.message,
    };
  }
}

async function testAnthropicVision(
  token: string,
  modelId: string,
  imageUrl: string,
): Promise<{ success: boolean; ttft_ms: number | null; total_ms: number; description: string; error?: string; usage?: NormalizedUsage | null }> {
  const startTime = Date.now();
  let ttft: number | null = null;
  let description = '';
  let usage: Record<string, unknown> = {};

  try {
    const client = new Anthropic({ apiKey: token });
    let firstChunk = true;

    const stream = client.messages.stream({
      model: modelId,
      max_tokens: 500,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image in detail.' },
            { type: 'image', source: { type: 'url', url: imageUrl } },
          ],
        },
      ],
    });

    for await (const event of stream) {
      if (event.type === 'message_start' && event.message?.usage) {
        usage = { ...event.message.usage };
      } else if (event.type === 'message_delta' && event.usage) {
        usage = { ...usage, output_tokens: event.usage.output_tokens };
      } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        if (firstChunk) {
          ttft = Date.now() - startTime;
          firstChunk = false;
        }
        description += event.delta.text;
      }
    }

    return {
      success: true,
      ttft_ms: ttft,
      total_ms: Date.now() - startTime,
      description,
      usage: usageFromAnthropic(usage) ?? estimatedOutputUsage(description),
    };
  } catch (error: any) {
    return {
      success: false,
      ttft_ms: null,
      total_ms: Date.now() - startTime,
      description: '',
      error: error.message,
    };
  }
}

export async function POST(request: Request) {
  let user;
  try {
    user = await requireCurrentUser();
  } catch (error) {
    const authError = authenticationErrorResponse(error);
    if (authError) return authError;
    return Response.json({ error: 'Authentication failed' }, { status: 500 });
  }

  let body: { imageUrl?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const { imageUrl } = body;

  if (
    !imageUrl
    || imageUrl.length > MAX_IMAGE_INPUT_LENGTH
    || (!imageUrl.startsWith('data:image/') && !imageUrl.startsWith('https://'))
  ) {
    return Response.json({ error: 'Invalid imageUrl' }, { status: 400 });
  }

  const settings = await userSettingsService.loadUserSettings(user.id);
  const githubToken = settings?.github_token || '';
  const geminiToken = settings?.google_api_key || '';
  const anthropicToken = settings?.anthropic_api_key || '';
  const openaiToken = settings?.openai_api_key || '';

  const limitResult = await acquireOperationLimitAsync('benchmark', user.id);
  if (!limitResult.allowed) {
    return operationLimitResponse(limitResult);
  }

  const stream = new ReadableStream({
    async start(controller) {
      try {
        const abortCtrl = new AbortController();

        for (const visionModel of VISION_MODELS) {
          controller.enqueue(encode({
            type: 'test_start',
            model: visionModel.model,
            provider: visionModel.provider,
            label: visionModel.label,
          }));

          let result: { success: boolean; ttft_ms: number | null; total_ms: number; description: string; error?: string; usage?: NormalizedUsage | null };

          try {
            if (visionModel.provider === 'ollama') {
              result = await testOllamaVision(visionModel.model, imageUrl, abortCtrl.signal);
            } else if (visionModel.provider === 'github') {
              result = await testOpenAIVision(
                GITHUB_BASE_URL,
                githubToken,
                visionModel.model,
                imageUrl,
                abortCtrl.signal,
              );
            } else if (visionModel.provider === 'gemini') {
              result = await testOpenAIVision(
                GEMINI_BASE_URL,
                geminiToken,
                visionModel.model,
                imageUrl,
                abortCtrl.signal,
              );
            } else if (visionModel.provider === 'openai') {
              result = await testOpenAIVision(
                OPENAI_BASE_URL,
                openaiToken,
                visionModel.model,
                imageUrl,
                abortCtrl.signal,
              );
            } else {
              // anthropic
              result = await testAnthropicVision(anthropicToken, visionModel.model, imageUrl);
            }
            if (result.usage) {
              await recordLlmUsage({
                provider: visionModel.provider,
                model: visionModel.model,
                usage: result.usage,
                attribution: { purpose: 'benchmark', userId: user.id },
              });
            }
          } catch (err: any) {
            controller.enqueue(encode({
              type: 'test_error',
              model: visionModel.model,
              provider: visionModel.provider,
              error: err.message,
            }));
            continue;
          }

          controller.enqueue(encode({
            type: 'test_done',
            model: visionModel.model,
            provider: visionModel.provider,
            label: visionModel.label,
            success: result.success,
            ttft_ms: result.ttft_ms,
            total_ms: result.total_ms,
            description: result.description.substring(0, 300), // Truncate for SSE
            error: result.error,
          }));

          // Log to metrics
          try {
            await metricActions.logApiCall({
              api_name: `vision-benchmark-${visionModel.provider}`,
              endpoint: '/api/benchmark/vision',
              method: 'POST',
              response_time_ms: result.total_ms,
              status_code: result.success ? 200 : 400,
              success: result.success,
              error_message: result.error,
              metadata: {
                model: visionModel.model,
                ttft_ms: result.ttft_ms,
                description_length: result.description.length,
              },
            });
          } catch (logErr) {
            console.error('[VisionBenchmark] Log failed:', logErr);
          }
        }

        controller.enqueue(encode({ type: 'done' }));
        controller.close();
      } catch (err: any) {
        controller.enqueue(encode({ type: 'error', message: err.message || 'Vision benchmark failed' }));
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
