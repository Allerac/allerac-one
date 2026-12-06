// Types and interfaces for the chat admin

export interface MessageContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: {
    url: string; // data:image/jpeg;base64,... or http://...
  };
}

export type MessageAction =
  | {
      type: 'instagram_draft';
      caption: string;
      tags: string;
      image_url?: string;
    }
  | {
      type: 'agent_run';
      agentRunId: string;
    }
  | {
      /** Link to a module data page (e.g. the health dashboard). Relative URL only. */
      type: 'page_link';
      href: string;
      label: string;
    };

export interface Message {
  /** DB id when loaded from history (used for paging, search jumps and dedupe). */
  id?: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string | MessageContentPart[];
  timestamp: Date;
  tool_call_id?: string;
  responseTime?: number; // ms — only set on completed assistant messages
  actions?: MessageAction[];
  /** Phase 4a: a "New topic" divider; context restarts after it. */
  topicMarker?: boolean;
  /** The model that wrote an assistant reply, as the server reports it. */
  model?: MessageModel;
}

/** Which model answered (see services/llm/chat-model-resolver.ts). */
export interface MessageModel {
  id: string;
  name?: string;
  local?: boolean;
  /** The chosen model failed and this one (the fallback) answered. */
  fallback?: boolean;
  /** With fallback: the model that failed. */
  failedModel?: string;
  /** Configured models passed over because they could not run. */
  skipped?: Array<{ modelId: string; source: string; reason: string }>;
}

export interface Conversation {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  pinned: boolean;
}

export interface Model {
  id: string;
  name: string;
  icon: string;
  description?: string;
  provider: 'github' | 'ollama' | 'gemini' | 'anthropic' | 'openai';
  baseUrl?: string;
  requiresToken?: boolean;
  category: 'Fast' | 'Thinking' | 'Pro';
  shortName: string;
}

export interface SearchWebResult {
  answer?: string;
  results: Array<{
    title: string;
    url: string;
    content: string;
    score: number;
  }>;
  query: string;
  from_cache?: boolean;
  cached_at?: string;
  error?: string;
}

export interface ScheduledJob {
  id: string;
  userId: string;
  name: string;
  cronExpr: string;
  prompt: string;
  channels: string[];
  webhookUrl: string | null;
  domainSlug: string | null;
  llmModel: string | null;
  llmProvider: 'github' | 'ollama' | 'gemini' | 'anthropic' | 'openai' | null;
  enabled: boolean;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobExecution {
  id: string;
  jobId: string;
  status: 'running' | 'completed' | 'failed';
  result: string | null;
  startedAt: string;
  completedAt: string | null;
}

export type TicketType     = 'task' | 'bug' | 'improvement' | 'question';
export type TicketStatus   = 'open' | 'in_progress' | 'resolved' | 'cancelled';
export type TicketPriority = 'critical' | 'high' | 'medium' | 'low';

export interface Ticket {
  id: string;
  number: number;
  userId: string;
  title: string;
  description: string | null;
  type: TicketType;
  status: TicketStatus;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  cancelledAt: string | null;
  priorityScore: number;
  priorityLevel: TicketPriority;
  priorityFactors: Record<string, unknown> | null;
  createdByType: 'user' | 'agent';
  createdByRunId: string | null;
  assignedToType: 'user' | 'agent' | null;
  resolvedByType: 'user' | 'agent' | null;
  resolvedByRunId: string | null;
  resolutionNotes: string | null;
  tags: string[];
  context: Record<string, unknown> | null;
}

export interface TicketEvent {
  id: string;
  ticketId: string;
  createdAt: string;
  eventType: string;
  actorType: 'user' | 'agent' | 'system';
  actorRunId: string | null;
  previousValue: Record<string, unknown> | null;
  newValue: Record<string, unknown> | null;
  notes: string | null;
}
