/**
 * Framework-agnostic chat handler
 *
 * Extracts the core chat logic from ChatMessageService (React-coupled)
 * so it can be reused by both the web UI and the Telegram bot.
 */

import { acquireConversationLock, isPrimaryConversation, loadPrimaryPromptHistory, scheduleCompaction } from './primary-conversation';
import { formatWebSearchToolResult, wrapRetrievedKnowledge } from './prompt-delimiters';
import { makeSegmentSummarizer } from './segment-summarizer';
import { EMPTY_REPLY_MESSAGE } from './empty-reply';
import { LLMService } from '../llm/llm.service';
import { ConversationMemoryService } from '../memory/conversation-memory.service';
import { loadChatKnowledgeContext } from '../knowledge/chat-knowledge-context';
import { PUBLIC_DOMAINS } from './chat-tool-registry';
import { SearchWebTool } from '../../tools/search-web.tool';
import { ShellTool } from '../../tools/shell.tool';
import { ChatService } from '../database/chat.service';
import { skillsService } from '../skills/skills.service';
import { TOOLS } from '../../tools/tools';
import { buildNotesTools } from '../../tools/notes.tool';
import { buildEmailTools } from '../../tools/email.tool';
import { buildMemoryTools } from '../../tools/memory.tool';
import { CREATE_MEMORY_TOOL_DEFINITION, MEMORY_DOMAIN_TOOL_DEFINITIONS, RECALL_MEMORY_TOOL_DEFINITION, SEARCH_KNOWLEDGE_TOOL_DEFINITION } from '../../tools/memory.tool.definitions';
import { buildJobsTools } from '../../tools/jobs.tool';
import { SCHEDULE_TASK_TOOL_DEFINITION } from '../../tools/jobs.tool.definitions';
import { buildInstructionTools } from '../../tools/instructions.tool';
import { LEARN_INSTRUCTION_TOOL_DEFINITION } from '../../tools/instructions.tool.definitions';
import { HealthTool } from '../../tools/health.tool';
import { loadUserTimeZone } from '@/app/lib/user-timezone';
import { buildSoul } from '@/app/config/allerac-soul';
import { loadSoulIdentity } from '@/federation/unit-profile.repository';
import pool from '@/app/clients/db';
import { normalizeWorkspaceReferences, resolveShellCwd } from '@/app/lib/workspace-paths';
import { instructionDistillerService } from '@/app/services/memory/instruction-distiller.service';
import { canUserIdUseShell, shellAccessDeniedMessage, withoutShellTools } from '@/app/lib/shell-policy';

export interface ChatHandlerConfig {
  userId: string;
  githubToken: string;
  geminiToken?: string;
  anthropicToken?: string;
  openaiToken?: string;
  tavilyApiKey?: string;
  selectedModel: string;
  modelProvider: 'github' | 'ollama' | 'gemini' | 'anthropic' | 'openai';
  modelBaseUrl: string;
  systemMessage: string;
  botId?: string;  // For Telegram bot skill assignment
  domainSlug?: string | null;
  language?: string; // e.g. 'en', 'pt', 'es' — injected into system context
}

export interface ChatImageAttachment {
  data: Buffer;
  mimeType: string;
  filename?: string;
}

export interface ChatHandlerResult {
  conversationId: string;
  response: string;
}

const chatService = new ChatService();

/**
 * Process a user message through the full AI pipeline:
 * 1. Create/reuse conversation
 * 2. Load memory context (past conversation summaries)
 * 3. Load RAG context (relevant documents)
 * 4. Call LLM with enriched context
 * 5. Handle tool calls (web search)
 * 6. Save messages to database
 * 7. Return response
 */
export async function handleChatMessage(
  message: string,
  conversationId: string | null,
  config: ChatHandlerConfig,
  imageAttachments?: ChatImageAttachment[]
): Promise<ChatHandlerResult> {
  if (!conversationId || !(await isPrimaryConversation(conversationId))) {
    return handleChatTurn(message, conversationId, config, imageAttachments, false);
  }
  // Phase 4a: serialize writes to the primary conversation across channels.
  const release = await acquireConversationLock(conversationId);
  let result: ChatHandlerResult;
  try {
    result = await handleChatTurn(message, conversationId, config, imageAttachments, true);
  } finally {
    await release();
  }
  scheduleCompaction(conversationId, makeSegmentSummarizer({
    provider: config.modelProvider,
    baseUrl: config.modelBaseUrl,
    modelId: config.selectedModel,
    githubToken: config.githubToken,
    geminiToken: config.geminiToken,
    anthropicToken: config.anthropicToken,
    openaiToken: config.openaiToken,
    userId: config.userId,
    conversationId,
    domain: config.domainSlug ?? 'chat',
  }));
  return result;
}

async function handleChatTurn(
  message: string,
  conversationId: string | null,
  config: ChatHandlerConfig,
  imageAttachments: ChatImageAttachment[] | undefined,
  isPrimary: boolean,
): Promise<ChatHandlerResult> {
  const { userId, githubToken, geminiToken, anthropicToken, openaiToken, tavilyApiKey, selectedModel, modelProvider, modelBaseUrl, systemMessage, botId, domainSlug, language } = config;

  // 1. Create conversation if needed
  let convId = conversationId;
  if (!convId) {
    // Summarize previous conversation if exists
    // (handled externally by the caller if needed)
    const title = message.slice(0, 50) + (message.length > 50 ? '...' : '');
    convId = await chatService.createConversation(userId, title);
    if (!convId) throw new Error('Failed to create conversation');
  }

  // Load active skill or activate default skill for new conversations
  let activeSkill = await skillsService.getActiveSkill(convId);
  
  if (!activeSkill && !conversationId) {
    // New conversation - try to load default skill
    // Priority: bot default → chat domain default → user default
    let defaultSkill = botId
      ? await skillsService.getDefaultBotSkill(botId)
      : await skillsService.getDefaultUserSkill(userId);

    // Fallback: if bot has no default skill configured, use the chat domain default
    if (!defaultSkill && botId) {
      defaultSkill = await skillsService.getDefaultDomainSkill('chat');
    }

    if (defaultSkill) {
      await skillsService.activateSkill(
        defaultSkill.id,
        convId,
        userId,
        'auto',
        'Default skill activated',
        botId
      );
      activeSkill = defaultSkill;
      console.log(`[ChatHandler] Activated default skill: ${defaultSkill.name}`);
    }
  }

  // Auto-switch skills via LLM intent detection (keyword fallback)
  {
    const availableSkills = botId
      ? await skillsService.getBotSkills(botId)
      : await skillsService.getUserSkills(userId);
    const candidates = availableSkills.filter(s => s.id !== activeSkill?.id);
    const detected = await skillsService.detectIntent(message, candidates);
    if (detected) {
      await skillsService.activateSkill(detected.id, convId, userId, 'auto', message, botId);
      activeSkill = detected;
      console.log(`[ChatHandler] Auto-switched to skill: ${detected.name}`);
    }
  }

  // Filter available tools by skill assignment
  let activeTools: any[] = TOOLS;
  if (activeSkill?.id) {
    const allowedToolNames = await skillsService.getSkillTools(activeSkill.id);
    if (allowedToolNames.length > 0) {
      activeTools = TOOLS.filter(t => allowedToolNames.includes(t.function.name));
    }
  }
  activeTools = [
    ...activeTools.filter(tool => !['recall_memory', 'create_memory', 'search_knowledge'].includes(tool.function.name)),
    RECALL_MEMORY_TOOL_DEFINITION,
    SEARCH_KNOWLEDGE_TOOL_DEFINITION,
    CREATE_MEMORY_TOOL_DEFINITION,
    SCHEDULE_TASK_TOOL_DEFINITION,
    LEARN_INSTRUCTION_TOOL_DEFINITION,
    ...(domainSlug === 'memory' ? MEMORY_DOMAIN_TOOL_DEFINITIONS : []),
  ];

  // Shell access is admin-only by default. This path (Telegram, scheduled
  // jobs) only knows the user id, so the role is looked up; fails closed.
  const shellAllowed = await canUserIdUseShell(userId);
  if (!shellAllowed) {
    activeTools = withoutShellTools(activeTools);
  }

  // Save user message (with image indicator if present)
  const messageToSave = imageAttachments && imageAttachments.length > 0
    ? `${message} [Image attached: ${imageAttachments.length} file(s)]`
    : message;
  await chatService.saveMessage(convId, 'user', messageToSave);

  // 3. Load RAG context
  let relevantContext = '';
  try {
    relevantContext = await loadChatKnowledgeContext({
      userId,
      query: message,
      domainSlug: domainSlug ?? null,
      publicDomain: PUBLIC_DOMAINS.includes(domainSlug ?? ''),
    });
  } catch (error) {
    console.log('[ChatHandler] No documents or RAG search failed:', error);
  }

  // 4. Build system message with context
  const isCustomSoul = systemMessage && systemMessage !== 'You are a helpful AI assistant.';
  let enrichedSystemMessage = buildSoul(domainSlug, await loadSoulIdentity(domainSlug));

  // Inject current date and time
  const now = new Date();
  const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const todayDate = now.toISOString().split('T')[0];
  const todayTime = now.toTimeString().split(' ')[0];
  const todayWeekday = weekdays[now.getDay()];
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const LANGUAGE_NAMES: Record<string, string> = { en: 'English', pt: 'Portuguese', es: 'Spanish', ca: 'Catalan', fr: 'French', de: 'German', it: 'Italian', zh: 'Chinese' };
  const languageName = language ? (LANGUAGE_NAMES[language] ?? language) : null;
  enrichedSystemMessage += `\n\n## Context\n- Current date & time: ${todayDate} ${todayWeekday}, ${todayTime} (${timezone})`;
  if (languageName) enrichedSystemMessage += `\n- Language: ${languageName} — always reply in this language`;

  if (isCustomSoul) {
    enrichedSystemMessage += `\n\n## About the user\n${systemMessage}`;
  }

  // Inject active skill content if available
  if (activeSkill) {
    try {
      const skillContent = await skillsService.getEnrichedSkillContent(
        activeSkill.id,
        userId,
        message
      );
      enrichedSystemMessage = `# Active Skill: ${activeSkill.display_name}\n\n${skillContent}\n\n---\n\n${enrichedSystemMessage}`;
      console.log(`[ChatHandler] Loaded skill content for: ${activeSkill.name}`);
    } catch (error) {
      console.error('[ChatHandler] Failed to load skill content:', error);
    }
  }

  if (relevantContext && !relevantContext.includes('No relevant documents found')) {
    enrichedSystemMessage += '\n\n' + wrapRetrievedKnowledge(relevantContext);
  }

  // Inject user-scoped workspace path so the AI always writes to the right directory
  const workspacePath = `/workspace/projects/${userId}`;
  const before = enrichedSystemMessage;
  enrichedSystemMessage = enrichedSystemMessage.replace(
    /\/workspace\/projects\//g,
    `${workspacePath}/`
  );
  // Also handle cases where the path appears at end of string or without trailing slash
  enrichedSystemMessage = enrichedSystemMessage.replace(
    /\/workspace\/projects(?=\s|$|["'])/g,
    workspacePath
  );

  const pathReplacements = (before.match(/\/workspace\/projects/g) || []).length;
  if (pathReplacements > 0) {
    console.log(`[ChatHandler] Injected workspace path: replaced ${pathReplacements} instances of /workspace/projects with ${workspacePath}`);
  }

  // Load conversation history
  const history = isPrimary
    ? await loadPrimaryPromptHistory(convId)
    : await chatService.loadMessages(convId);
  const conversationMessages: Array<{
    role: string;
    content: string | any[];
    tool_call_id?: string;
    tool_calls?: any;
  }> = [
    { role: 'system', content: enrichedSystemMessage },
    ...history.map((m: any) => ({ role: m.role, content: m.content })),
  ];

  // Build multimodal message if images are provided
  if (imageAttachments && imageAttachments.length > 0) {
    // Replace last user message with multimodal content
    const lastUserMsgIndex = conversationMessages.length - 1;
    const contentParts: any[] = [
      { type: 'text', text: message }
    ];

    // Add images as base64 data URLs
    for (const img of imageAttachments) {
      const base64 = img.data.toString('base64');
      contentParts.push({
        type: 'image_url',
        image_url: {
          url: `data:${img.mimeType};base64,${base64}`
        }
      });
    }

    conversationMessages[lastUserMsgIndex] = {
      role: 'user',
      content: contentParts
    };
  }

  // 5. Call LLM
  const llmService = new LLMService(modelProvider, modelBaseUrl, { githubToken, geminiToken, anthropicToken, openaiToken });

  // If the active skill forces a specific tool, use it on the first call.
  // Otherwise, auto-force search_web for real-time queries (weather, news, prices)
  // when Tavily is available — unreliable models ignore tool_choice:'auto' for these.
  const skillForceTool = activeSkill?.force_tool ?? null;
  const forceTool = skillForceTool && activeTools.some(t => t.function.name === skillForceTool)
    ? skillForceTool
    : null;
  const REALTIME_KEYWORDS = [
    'weather', 'forecast', 'temperature', 'rain', 'snow', 'wind', 'humidity', 'storm',
    'news', 'latest', 'current', 'today', 'tonight', 'right now', 'price', 'stock',
    'clima', 'tempo', 'chuva', 'neve', 'previsão', 'notícia', 'notícias', 'agora', 'hoje',
    'météo', 'actualité', 'maintenant', 'aujourd\'hui',
    'tiempo', 'noticias', 'ahora', 'hoy',
  ];
  const messageLower = message.toLowerCase();
  const isRealtimeQuery = tavilyApiKey && REALTIME_KEYWORDS.some(kw => messageLower.includes(kw));
  // Gemini rejects tool_choice:'auto' — omit it and let the model decide by default
  const initialToolChoice = forceTool
    ? { type: 'function', function: { name: forceTool } }
    : isRealtimeQuery
      ? { type: 'function', function: { name: 'search_web' } }
      : modelProvider !== 'gemini' ? 'auto' : undefined;

  const attribution = { purpose: 'chat' as const, userId, conversationId: convId, domain: domainSlug ?? 'chat' };
  let data = await llmService.chatCompletion({
    messages: conversationMessages,
    model: selectedModel,
    temperature: 0.7,
    max_tokens: 2000,
    tools: activeTools,
    ...(initialToolChoice !== undefined && { tool_choice: initialToolChoice }),
    ...attribution,
  });

  let assistantMessage = data.choices[0].message;

  // 6. Handle tool calls (max 10 iterations to prevent infinite loops)
  let toolIterations = 0;
  while (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0 && toolIterations < 10) {
    toolIterations++;
    // Push the original assistant message unchanged so Ollama receives its own native format
    // (arguments as object, no id). OpenAI always provides id and string arguments — both work as-is.
    conversationMessages.push(assistantMessage);

    for (const toolCall of assistantMessage.tool_calls) {
      const toolName = toolCall.function.name;
      // Ollama omits id — generate one for our own bookkeeping
      const toolCallId = toolCall.id || `call_${toolName}_${Date.now()}`;
      // Ollama sends arguments as an object; OpenAI sends a JSON string — handle both
      const rawArgs = toolCall.function.arguments;
      const toolArgs = rawArgs == null
        ? {}
        : typeof rawArgs === 'object'
          ? rawArgs
          : (() => { try { return JSON.parse(rawArgs); } catch { return {}; } })();

      console.log(`[ChatHandler] Tool call: ${toolName}`, JSON.stringify(toolArgs));

      try {
        let toolResult: any;
        if (toolName === 'get_today_info') {
          const { TodayTool } = await import('@/app/tools/today.tool');
          toolResult = new TodayTool().execute(await loadUserTimeZone(userId));
        } else if (toolName === 'search_web' && tavilyApiKey) {
          const searchTool = new SearchWebTool(tavilyApiKey);
          toolResult = await searchTool.execute(toolArgs.query);
        } else if (['save_note', 'query_vault', 'list_notes', 'delete_note', 'update_note', 'get_note', 'list_children'].includes(toolName)) {
          const noteHandlers = buildNotesTools({ id: userId, githubToken });
          const handler = noteHandlers[toolName as keyof typeof noteHandlers];
          toolResult = await handler(toolArgs);
        } else if (['list_emails', 'read_email', 'send_email'].includes(toolName)) {
          const emailHandlers = buildEmailTools(userId);
          const handler = emailHandlers[toolName as keyof typeof emailHandlers];
          toolResult = await handler(toolArgs as any);
        } else if (['recall_memory', 'search_memory', 'create_memory', 'delete_memory', 'search_knowledge'].includes(toolName)) {
          const userResult = await pool.query(
            'SELECT id, email, name, is_admin, created_at FROM users WHERE id = $1',
            [userId],
          );
          const memoryHandlers = buildMemoryTools({
            user: userResult.rows[0],
            conversationId: convId,
            callerDomain: domainSlug ?? 'chat',
          });
          const handler = memoryHandlers[toolName as keyof typeof memoryHandlers];
          toolResult = await handler(toolArgs as never);
        } else if (toolName === 'schedule_task') {
          toolResult = await buildJobsTools(userId, domainSlug ?? 'chat').schedule_task(toolArgs);
        } else if (toolName === 'learn_instruction') {
          toolResult = await buildInstructionTools(userId, domainSlug ?? 'chat', convId)
            .learn_instruction(toolArgs);
        } else if (['get_health_summary', 'get_health_metrics', 'get_daily_snapshot', 'get_garmin_status', 'get_recent_activities', 'get_activity_detail'].includes(toolName)) {
          const userRes = await pool.query('SELECT id, email, name FROM users WHERE id = $1', [userId]);
          const u = userRes.rows[0];
          if (!u) {
            toolResult = { error: 'User not found' };
          } else {
            const healthTool = new HealthTool();
            const healthUser = { id: u.id, email: u.email, name: u.name || u.email };
            if (toolName === 'get_health_summary') {
              toolResult = await healthTool.getSummary(healthUser, toolArgs.period || 'week', await loadUserTimeZone(u.id));
            } else if (toolName === 'get_health_metrics') {
              toolResult = await healthTool.getMetrics(healthUser, toolArgs.start_date, toolArgs.end_date);
            } else if (toolName === 'get_daily_snapshot') {
              toolResult = await healthTool.getDailySnapshot(healthUser, toolArgs.date);
            } else if (toolName === 'get_recent_activities') {
              toolResult = await healthTool.getRecentActivities(healthUser, toolArgs.limit || 10, toolArgs.start_date, toolArgs.end_date);
            } else if (toolName === 'get_activity_detail') {
              toolResult = await healthTool.getActivityDetail(healthUser, toolArgs.activity_id);
            } else {
              toolResult = await healthTool.getGarminStatus(healthUser);
            }
          }
        } else if (toolName === 'execute_shell') {
          const safeCwd = resolveShellCwd(userId, toolArgs.cwd);
          if (!shellAllowed) {
            toolResult = { error: shellAccessDeniedMessage() };
          } else if (!safeCwd) {
            toolResult = { error: 'Invalid cwd. Shell commands must run inside your workspace.' };
          } else {
            const scopedCommand = normalizeWorkspaceReferences(userId, String(toolArgs.command || ''));
            const shellTool = new ShellTool();
            toolResult = await shellTool.execute(scopedCommand, safeCwd, toolArgs.timeout);
          }
        } else {
          toolResult = { error: `Tool ${toolName} not available` };
        }

        console.log(`[ChatHandler] Tool result for ${toolName}:`, toolResult);

        conversationMessages.push({
          role: 'tool',
          tool_call_id: toolCallId,
          content: toolName === 'search_web'
            ? formatWebSearchToolResult(toolResult)
            : JSON.stringify(toolResult),
        });
      } catch (error: any) {
        console.error(`[ChatHandler] Tool error for ${toolName}:`, error);
        conversationMessages.push({
          role: 'tool',
          tool_call_id: toolCallId,
          content: JSON.stringify({ error: error.message }),
        });
      }
    }

    data = await llmService.chatCompletion({
      messages: conversationMessages,
      model: selectedModel,
      temperature: 0.7,
      max_tokens: 2000,
      tools: activeTools,
      ...(modelProvider !== 'gemini' && { tool_choice: 'auto' }),
      ...attribution,
    });
    assistantMessage = data.choices[0].message;
  }

  // 7. Save assistant response. Never save or send a blank reply (same
  // fallback as the web chat pipeline).
  const replyText = typeof assistantMessage.content === 'string' && assistantMessage.content.trim()
    ? assistantMessage.content
    : EMPTY_REPLY_MESSAGE;
  if (replyText === EMPTY_REPLY_MESSAGE) {
    console.warn(`[ChatHandler] Empty reply from model for conversation ${convId}`);
  }
  await chatService.saveMessage(convId, 'assistant', replyText, { model: { id: selectedModel } });

  // Track skill usage completion
  if (activeSkill) {
    try {
      await skillsService.completeSkillUsage(
        convId,
        true,
        data.usage?.total_tokens,
        assistantMessage.tool_calls?.length || 0
      );
    } catch (error) {
      console.error('[ChatHandler] Failed to track skill usage:', error);
    }
  }

  return {
    conversationId: convId,
    response: replyText,
  };
}

/**
 * Summarize a conversation if it meets the criteria
 */
export async function maybeSummarizeConversation(
  conversationId: string,
  userId: string,
  githubToken: string,
  domainSlug: string = 'chat'
): Promise<void> {
  try {
    const memoryService = new ConversationMemoryService(githubToken, domainSlug);
    const shouldSummarize = await memoryService.shouldSummarizeConversation(conversationId, userId);
    if (shouldSummarize) {
      const summary = await memoryService.generateConversationSummary(conversationId, userId);
      if (summary) {
        await instructionDistillerService.distill({
          userId,
          domainSlug,
          llmConfig: githubToken,
          sourceSummaryId: summary.id,
        });
      }
      console.log(`[ChatHandler] Summary generated for conversation ${conversationId}`);
    }
  } catch (error) {
    console.error('[ChatHandler] Failed to summarize:', error);
  }
}
