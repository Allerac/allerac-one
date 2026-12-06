import { isSafeRelativeHref } from '@/lib/legacy-domains';
import { Message, MessageAction } from '../../types';
import { withModelEvent } from '@/app/lib/chat-model-events';

interface ChatMessageServiceConfig {
  githubToken: string;
  tavilyApiKey: string;
  userId: string | null;
  systemMessage: string;
  currentConversationId: string | null;
  setCurrentConversationId: (id: string | null) => void;
  messages: Message[];
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  TOOLS: any[];
  activeSkill?: any | null;
  preSelectedSkill?: any | null;
  defaultSkillName?: string;
  domain?: string;
  /** 'agent' in the agents shell: the server only accepts the primary conversation. */
  surface?: 'agent';
  isAdmin?: boolean;
  onConversationCreated?: () => void;
  onConversationCreatedWithSkill?: (conversationId: string, skillId: string) => Promise<void>;
  onSkillActivated?: (skill: { id: string; name: string; display_name: string }) => void;
  onInstagramDraft?: (draft: { caption: string; tags: string; image_url?: string }) => void;
  onStudioUpdate?: (fields: { platform?: 'instagram' | 'tiktok'; caption?: string; tags?: string; price?: string; isProduct?: boolean; imageUrl?: string; tiktokTitle?: string }) => void;
}

export class ChatMessageService {
  private config: ChatMessageServiceConfig;

  constructor(config: ChatMessageServiceConfig) {
    this.config = config;
  }

  async sendMessage(inputMessage: string, imageAttachments?: Array<{ file: File; preview: string }>, activeSkill?: any | null, postContext?: string, signal?: AbortSignal, stoppedByUserMessage?: string) {
    if (!inputMessage.trim() && (!imageAttachments || imageAttachments.length === 0)) return;
    if (!this.config.userId) return;

    const messageContent = inputMessage || 'What do you see in this image?';

    // Build display content (text + image previews for the UI)
    let displayContent: string | any[] = messageContent;
    if (imageAttachments && imageAttachments.length > 0) {
      displayContent = [
        { type: 'text', text: messageContent },
        ...imageAttachments.map(img => ({
          type: 'image_url',
          image_url: { url: img.preview },
        })),
      ];
    }

    // 1. Add user message for immediate display
    this.config.setMessages(prev => [
      ...prev,
      { role: 'user', content: displayContent, timestamp: new Date() } as Message,
    ]);

    // 2. Add empty assistant placeholder so the UI shows a typing indicator
    this.config.setMessages(prev => [
      ...prev,
      { role: 'assistant', content: '', timestamp: new Date() } as Message,
    ]);

    const requestStartTime = Date.now();

    try {
      // 3. Encode images to base64 data URLs for the server
      let encodedImages: Array<{ url: string }> | undefined;
      if (imageAttachments && imageAttachments.length > 0) {
        encodedImages = await Promise.all(
          imageAttachments.map(img => new Promise<{ url: string }>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve({ url: reader.result as string });
            reader.readAsDataURL(img.file);
          }))
        );
      }

      // The server picks the model (Settings, Domains, the Unit's default).
      // 4. POST to the SSE Route Handler
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          message: messageContent,
          conversationId: this.config.currentConversationId,
          imageAttachments: encodedImages,
          domain: this.config.domain,
          ...(this.config.surface ? { surface: this.config.surface } : {}),
          // Pass pre-selected skill ID only for new conversations so the server
          // activates and uses it on the very first message
          preSelectedSkillId: !this.config.currentConversationId && this.config.preSelectedSkill
            ? this.config.preSelectedSkill.id
            : undefined,
          // Fallback: send skill name so server can resolve even if client-side lookup raced
          defaultSkillName: !this.config.currentConversationId && !this.config.preSelectedSkill
            ? this.config.defaultSkillName
            : undefined,
          postContext: postContext || undefined,
        }),
      });

      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => `HTTP ${response.status}`);
        throw new Error(text || `HTTP error ${response.status}`);
      }

      // 5. Parse the SSE stream, updating the assistant placeholder as tokens arrive
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          let event: any;
          try {
            event = JSON.parse(line.slice(6));
          } catch { continue; }

          if (event.type === 'model' || event.type === 'model_fallback') {
            // Which model answers (and any fallback): shown on the reply.
            this.config.setMessages(prev => withModelEvent(prev, event));
          } else if (event.type === 'token') {
            // Append token to the last (assistant placeholder) message
            this.config.setMessages(prev => {
              const msgs = [...prev];
              const last = msgs[msgs.length - 1];
              if (last && last.role === 'assistant') {
                msgs[msgs.length - 1] = {
                  ...last,
                  content: (last.content as string) + event.content,
                };
              }
              return msgs;
            });
          } else if (event.type === 'done') {
            const newConvId: string = event.conversationId;
            const wasNew = !this.config.currentConversationId;
            const elapsed = Date.now() - requestStartTime;

            // Stamp the response time on the completed assistant message
            this.config.setMessages(prev => {
              const msgs = [...prev];
              const last = msgs[msgs.length - 1];
              if (last && last.role === 'assistant') {
                msgs[msgs.length - 1] = { ...last, responseTime: elapsed };
              }
              return msgs;
            });

            this.config.setCurrentConversationId(newConvId);

            if (wasNew) {
              if (this.config.onConversationCreated) {
                this.config.onConversationCreated();
              }
              // Activate pre-selected skill on the new conversation
              if (this.config.preSelectedSkill && this.config.onConversationCreatedWithSkill) {
                console.log('[Skills] Auto-activating pre-selected skill:', this.config.preSelectedSkill.name);
                await this.config.onConversationCreatedWithSkill(newConvId, this.config.preSelectedSkill.id);
              }
            }
          } else if (event.type === 'skill_activated') {
            if (this.config.onSkillActivated) {
              this.config.onSkillActivated(event.skill);
            }
          } else if (event.type === 'tool_result' && event.link) {
            const link = event.link;
            if (isSafeRelativeHref(link.href) && typeof link.label === 'string') {
              this.config.setMessages(prev => addPageLink(prev, link.href, link.label));
            }
          } else if (event.type === 'instagram_draft') {
            // Add instagram_draft action to the assistant message
            this.config.setMessages(prev => {
              const msgs = [...prev];
              const last = msgs[msgs.length - 1];
              if (last && last.role === 'assistant') {
                msgs[msgs.length - 1] = {
                  ...last,
                  actions: [...(last.actions || []), {
                    type: 'instagram_draft' as const,
                    caption: event.caption || '',
                    tags: event.tags || '',
                    image_url: event.image_url || '',
                  }],
                };
              }
              return msgs;
            });
            if (this.config.onInstagramDraft) {
              this.config.onInstagramDraft({ caption: event.caption, tags: event.tags, image_url: event.image_url });
            }
          } else if (event.type === 'studio_update') {
            if (this.config.onStudioUpdate) {
              this.config.onStudioUpdate({
                platform: event.platform,
                caption: event.caption,
                tags: event.tags,
                price: event.price,
                isProduct: event.isProduct,
                imageUrl: event.imageUrl,
                tiktokTitle: event.tiktokTitle,
              });
            }
          } else if (event.type === 'error') {
            throw new Error(event.message || 'Server error');
          }
        }
      }
    } catch (error: any) {
      if (error.name === 'AbortError') {
        if (stoppedByUserMessage) {
          this.config.setMessages(prev => {
            const msgs = [...prev];
            const last = msgs[msgs.length - 1];
            if (last?.role === 'assistant') msgs[msgs.length - 1] = { ...last, content: last.content || stoppedByUserMessage };
            return msgs;
          });
        }
        return;
      }
      console.error('❌ Error sending message:', error);
      const raw = error.message || '';
      const isRateLimit = raw.includes('Rate Limit') || raw.includes('rate limit') || raw.includes('429');
      const displayMessage = isRateLimit && this.config.isAdmin
        ? raw
        : 'Ocorreu um erro. Tente novamente em alguns minutos ou contacte o administrador.';
      this.config.setMessages(prev => {
        const msgs = [...prev];
        const last = msgs[msgs.length - 1];
        if (last && last.role === 'assistant' && last.content === '') {
          msgs[msgs.length - 1] = { ...last, content: displayMessage };
        } else {
          msgs.push({ role: 'assistant', content: displayMessage, timestamp: new Date() } as Message);
        }
        return msgs;
      });
    }
  }
}

/** Adds a data page link to the streaming assistant message, once per href. */
export function addPageLink(messages: Message[], href: string, label: string): Message[] {
  const msgs = [...messages];
  const last = msgs[msgs.length - 1];
  if (!last || last.role !== 'assistant') return messages;
  if (last.actions?.some(a => a.type === 'page_link' && a.href === href)) return messages;
  msgs[msgs.length - 1] = { ...last, actions: [...(last.actions || []), { type: 'page_link' as const, href, label }] };
  return msgs;
}
