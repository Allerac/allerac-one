/**
 * Admin Clippy chat orchestration.
 * Prefetches read-only tools so small local models answer from real data.
 */

import { clippyModelId } from '@/app/lib/v1-clippy';
import {
  CLIPPY_TOOL_NAMES,
  getServerHealth,
  getUnitHealth,
  getUnitsSummary,
  type ClippyToolName,
} from '@/app/services/clippy/clippy-tools';
import { chatWithLocalOllama, type ClippyChatMessage } from '@/app/services/clippy/clippy-ollama';

export const CLIPPY_MAX_MESSAGE_CHARS = 2000;
export const CLIPPY_MAX_HISTORY_ITEMS = 8;
export const CLIPPY_MAX_HISTORY_CHARS = 2000;

export interface ClippyHistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

export interface ClippyChatResult {
  reply: string;
  latencyMs: number;
  model: string;
  toolsUsed: ClippyToolName[];
}

export function selectClippyTools(message: string): ClippyToolName[] {
  const text = message.toLowerCase();
  const selected = new Set<ClippyToolName>();
  if (/\b(how many|count|quantas|units?|unidades?)\b/.test(text)) selected.add('get_units_summary');
  if (/\b(status|health of units|unit health|units status|degraded|stopped)\b/.test(text)) {
    selected.add('get_unit_health');
    selected.add('get_units_summary');
  }
  if (/\b(server|postgres|redis|ollama|piino|uptime|sa[uú]de do servidor)\b/.test(text)) {
    selected.add('get_server_health');
  }
  if (selected.size === 0) {
    return [...CLIPPY_TOOL_NAMES];
  }
  return CLIPPY_TOOL_NAMES.filter((name) => selected.has(name));
}

async function loadTool(name: ClippyToolName): Promise<unknown> {
  if (name === 'get_units_summary') return getUnitsSummary();
  if (name === 'get_unit_health') return getUnitHealth();
  return getServerHealth();
}

export async function runClippyChat(input: {
  message: string;
  history?: ClippyHistoryItem[];
}): Promise<ClippyChatResult> {
  const started = Date.now();
  const model = clippyModelId();
  const toolsUsed = selectClippyTools(input.message);
  const toolResults: Record<string, unknown> = {};
  for (const name of toolsUsed) {
    toolResults[name] = await loadTool(name);
  }

  const system = [
    'You are Clippy, the read-only admin helper for Allerac One.',
    'Answer only from the tool results below. Do not invent unit counts, statuses, or health numbers.',
    'If a tool says data is unavailable, say so plainly.',
    'Never mention secrets, API keys, tokens, passwords, or personal data.',
    'Keep the answer short and factual.',
    '',
    'Tool results (JSON):',
    JSON.stringify(toolResults),
  ].join('\n');

  const messages: ClippyChatMessage[] = [{ role: 'system', content: system }];
  for (const item of input.history ?? []) {
    messages.push({ role: item.role, content: item.content });
  }
  messages.push({ role: 'user', content: input.message });

  const reply = await chatWithLocalOllama(model, messages);
  return {
    reply,
    latencyMs: Date.now() - started,
    model,
    toolsUsed,
  };
}
