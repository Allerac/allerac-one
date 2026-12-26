import { buildSoul, type SoulIdentity } from '@/app/config/allerac-soul';
import { isPublicDomain as isPublicDomainSlug, isTextOnlyPublicDomain } from './public-domains';
import type { User } from '@/app/services/auth/auth.service';
import type { Skill } from '@/app/services/skills/skills.service';
import { localDateParts, resolveTimeZone } from '@/app/lib/timezone';
import { wrapRetrievedKnowledge } from './prompt-delimiters';

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  pt: 'Portuguese',
  es: 'Spanish',
  ca: 'Catalan',
  zh: 'Chinese',
};

export interface PromptBuilderInput {
  user: User;
  locale: string;
  domain: string;
  userLocation: string | null;
  tavilyConfigured: boolean;
  userInstructions?: string;
  postContext?: string;
  activeSkill?: Skill | null;
  skillContent?: string;
  /** V1: skillContent holds published or preview instructions (releases flag on). */
  releaseInstructions?: boolean;
  conversationMemories?: string;
  relevantContext?: string;
  /** Domain-scoped knowledge retrieved specifically for a public domain (never private memories/notes). */
  publicKnowledgeContext?: string;
  now?: Date;
  timezone?: string;
  /**
   * Unit identity & role (federation P3.5), already filtered for the domain.
   * Required key (value may be undefined) so no chat path can silently fall
   * back to the generic "You are Allerac" opening by omitting it.
   */
  unitIdentity: SoulIdentity | undefined;
}

export function buildChatSystemPrompt(input: PromptBuilderInput): string {
  const now = input.now ?? new Date();
  const language = LANGUAGE_NAMES[input.locale] || 'English';
  // Date and time in the user's timezone (not UTC), so "today"/"yesterday" match the user's day.
  const timezone = resolveTimeZone(input.timezone);
  const { date, time, weekday } = localDateParts(now, timezone);
  const contextLines: string[] = [];
  const isPublicDomain = isPublicDomainSlug(input.domain);

  if (!isPublicDomain && input.user.name) contextLines.push(`- Name: ${input.user.name}`);
  contextLines.push(`- Language: ${language} — always reply in this language`);
  contextLines.push(`- Current date & time: ${date} ${weekday}, ${time} (${timezone})`);
  if (!isPublicDomain && input.userLocation) contextLines.push(`- Location: ${input.userLocation}`);

  let prompt = `${buildSoul(input.domain, input.unitIdentity)}\n\n## User context\n${contextLines.join('\n')}`;
  if (!isPublicDomain) prompt += `\n\n## Memory, notes, and reminders
- Durable memory is for stable facts, preferences, corrections, relationships, and decisions that should shape future conversations. Use create_memory.
- Notes are user-authored information to keep for later reference. Requests such as "anote isso" or "crie uma nota" use save_note.
- Time-bound reminders and future actions such as "me lembre amanhã" use schedule_task.
Only confirm that something was stored or scheduled after the corresponding tool returns success. Never claim that unsaved information exists in memory, notes, jobs, or the initial instructions.`;

  prompt += `\n\n## Tool use is invisible to the user
Never show the user which tool you called, its raw arguments, or its raw output — no tool names, no JSON, no "Tool:" / "Tool Response:" labels. After using one or more tools, respond with only the natural final answer, exactly as if you already knew the information. If a tool found nothing useful, say so in plain language without describing the search itself.`;

  if (!isPublicDomain && input.userInstructions) {
    prompt += `\n\n## User instructions\n${input.userInstructions}`;
  }

  if (!isPublicDomain && input.userLocation) {
    prompt += '\n\nWhen the user asks about weather, temperature, or anything requiring real-time local information, use the search_web tool to find current data for their location.';
  } else if (!isTextOnlyPublicDomain(input.domain) && input.tavilyConfigured) {
    prompt += '\n\nWhen the user asks about current weather, news, prices, or any real-time information, use the search_web tool.';
  }

  if (!isPublicDomain && input.postContext) prompt += `\n\n${input.postContext}`;

  if (input.activeSkill && input.skillContent) {
    prompt = `# Active Skill: ${input.activeSkill.display_name}\n\n${input.skillContent}\n\n---\n\n${prompt}`;
  } else if (input.releaseInstructions && input.skillContent) {
    // V1 releases: published or preview instructions for a domain without an active skill.
    prompt = `${input.skillContent}\n\n---\n\n${prompt}`;
  }

  if (!isPublicDomain && input.conversationMemories) {
    prompt = `${input.conversationMemories}\n\n${prompt}`;
  }

  const knowledgeContext = isPublicDomain ? input.publicKnowledgeContext : input.relevantContext;
  if (knowledgeContext && !knowledgeContext.includes('No relevant documents found')) {
    prompt += `\n\n${wrapRetrievedKnowledge(knowledgeContext)}`;
  }

  if (input.activeSkill?.name === 'programmer') {
    const workspacePath = `/workspace/projects/${input.user.id}`;
    prompt = prompt
      .replace(/\/workspace\/projects\//g, `${workspacePath}/`)
      .replace(/\/workspace\/projects(?=\s|$|["'])/g, workspacePath);
  }

  return prompt;
}
