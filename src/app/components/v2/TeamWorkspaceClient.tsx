'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { logout } from '@/app/actions/auth';
import { V1Badge, V1Button, V1EmptyState, V1Notice } from '@/app/components/v1/v1-ui';

interface CurrentUser {
  id: string;
  name: string | null;
  email: string;
  isAdmin: boolean;
}

interface ConversationItem {
  id: string;
  userId: string;
  title: string;
  visibility: 'private' | 'team';
  aiBusy: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ChatMessageItem {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  authorUserId: string | null;
  authorName: string | null;
  aiInvoked: boolean;
  modelId: string | null;
  modelFallback: boolean;
  createdAt: string;
  optimistic?: boolean;
}

type SidebarSection = 'chat' | 'knowledge';

const AT_AI_DETECT_PATTERN = /(?:^|[^\w.@+-])@ai(?=$|[^\w-])/i;
const AT_AI_SPLIT_PATTERN = /((?:^|[^\w.@+-]))(@ai)(?=$|[^\w-])/gi;

const NORMAL_POLL_MS = 2500;
const FAST_POLL_MS = 1000;
const IDLE_POLL_MS = 10_000;
const IDLE_THRESHOLD_MS = 60_000;

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/**
 * Safely renders message text as React nodes, highlighting @ai mentions in #4c1d95
 * without any HTML injection.
 */
function renderMessageContent(text: string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  AT_AI_SPLIT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = AT_AI_SPLIT_PATTERN.exec(text)) !== null) {
    const prefix = match[1] ?? '';
    const mention = match[2] ?? '@ai';
    const matchStart = match.index;
    const mentionStart = matchStart + prefix.length;

    if (mentionStart > lastIndex) {
      parts.push(<span key={key++}>{text.slice(lastIndex, mentionStart)}</span>);
    }
    parts.push(
      <span
        key={key++}
        style={{
          color: '#4c1d95',
          fontWeight: 600,
          background: '#ede9fe',
          borderRadius: 4,
          padding: '0 4px',
        }}
      >
        {mention}
      </span>,
    );
    lastIndex = mentionStart + mention.length;
  }

  if (lastIndex < text.length) {
    parts.push(<span key={key++}>{text.slice(lastIndex)}</span>);
  }
  return parts.length > 0 ? parts : text;
}

export default function TeamWorkspaceClient({
  unitName,
  currentUser,
}: {
  unitName: string;
  currentUser: CurrentUser;
}) {
  const router = useRouter();
  const [section, setSection] = useState<SidebarSection>('chat');
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [loadingConversations, setLoadingConversations] = useState(true);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [aiThinking, setAiThinking] = useState(false);

  const [draft, setDraft] = useState('');
  const [busyNotice, setBusyNotice] = useState(false);
  const [privacyNotice, setPrivacyNotice] = useState(false);
  const [fallbackNotice, setFallbackNotice] = useState(false);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);

  const [menuOpen, setMenuOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [hasNewMessages, setHasNewMessages] = useState(false);

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const lastActivityRef = useRef<number>(Date.now());
  const lastMessageIdRef = useRef<string | null>(null);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeId) ?? null,
    [conversations, activeId],
  );

  const privateConversations = useMemo(
    () => conversations.filter((c) => c.visibility === 'private'),
    [conversations],
  );
  const teamConversations = useMemo(
    () => conversations.filter((c) => c.visibility === 'team'),
    [conversations],
  );

  const draftHasAtAi = useMemo(
    () => activeConversation?.visibility === 'team' && AT_AI_DETECT_PATTERN.test(draft),
    [activeConversation?.visibility, draft],
  );

  const displayName = currentUser.name?.trim() || currentUser.email.split('@')[0] || 'Member';

  const canModifyConversation = useCallback(
    (conv: ConversationItem): boolean => {
      if (conv.visibility === 'private') return conv.userId === currentUser.id;
      return conv.userId === currentUser.id || currentUser.isAdmin;
    },
    [currentUser.id, currentUser.isAdmin],
  );

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const el = messagesContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setHasNewMessages(false);
    isNearBottomRef.current = true;
  }, []);

  const handleScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distanceFromBottom < 80;
    isNearBottomRef.current = near;
    if (near) setHasNewMessages(false);
  }, []);

  // Close user menu on outside click
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  // Track user activity for idle polling backoff
  useEffect(() => {
    const bump = () => {
      lastActivityRef.current = Date.now();
    };
    window.addEventListener('pointerdown', bump, { passive: true });
    window.addEventListener('keydown', bump, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', bump);
      window.removeEventListener('keydown', bump);
    };
  }, []);

  const loadConversations = useCallback(async (selectIfEmpty = false) => {
    try {
      const res = await fetch('/api/v1/private/conversations', { cache: 'no-store' });
      if (res.status === 401) {
        router.push('/login');
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      const list: ConversationItem[] = Array.isArray(data.conversations) ? data.conversations : [];
      setConversations(list);
      if (selectIfEmpty) {
        setActiveId((prev) => (prev && list.some((c) => c.id === prev) ? prev : list[0]?.id ?? null));
      }
    } catch {
      // ignore transient network errors
    } finally {
      setLoadingConversations(false);
    }
  }, [router]);

  useEffect(() => {
    void loadConversations(true);
  }, [loadConversations]);

  // Load initial messages when active conversation changes
  useEffect(() => {
    if (!activeId) {
      setMessages([]);
      setAiBusy(false);
      lastMessageIdRef.current = null;
      return;
    }

    let cancelled = false;
    setLoadingMessages(true);
    setBusyNotice(false);
    setPrivacyNotice(false);
    setErrorNotice(null);
    setHasNewMessages(false);
    lastMessageIdRef.current = null;

    (async () => {
      try {
        const res = await fetch(`/api/v1/private/conversations/${activeId}/messages`, {
          cache: 'no-store',
        });
        if (res.status === 401) {
          router.push('/login');
          return;
        }
        if (!res.ok || cancelled) return;
        const data = await res.json();
        const loaded: ChatMessageItem[] = Array.isArray(data.messages) ? data.messages : [];
        if (cancelled) return;
        setMessages(loaded);
        setAiBusy(Boolean(data.aiBusy));
        lastMessageIdRef.current = loaded.length > 0 ? loaded[loaded.length - 1].id : null;
        requestAnimationFrame(() => scrollToBottom('auto'));
      } catch {
        // ignore transient error
      } finally {
        if (!cancelled) setLoadingMessages(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeId, router, scrollToBottom]);

  // Short polling with visibility pause, fast poll during AI thinking, and idle backoff
  useEffect(() => {
    if (!activeId || section !== 'chat') return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const nextIntervalMs = (): number => {
      if (aiThinking || aiBusy) return FAST_POLL_MS;
      if (Date.now() - lastActivityRef.current > IDLE_THRESHOLD_MS) return IDLE_POLL_MS;
      return NORMAL_POLL_MS;
    };

    const pollOnce = async () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.hidden) {
        return;
      }
      try {
        const after = lastMessageIdRef.current;
        const qs = after ? `?after=${encodeURIComponent(after)}` : '';
        const res = await fetch(`/api/v1/private/conversations/${activeId}/poll${qs}`, {
          cache: 'no-store',
        });
        if (res.status === 401) {
          router.push('/login');
          return;
        }
        if (res.ok && !cancelled) {
          const data = await res.json();
          setAiBusy(Boolean(data.aiBusy));
          const incoming: ChatMessageItem[] = Array.isArray(data.messages) ? data.messages : [];
          if (incoming.length > 0) {
            setMessages((prev) => {
              const existingIds = new Set(prev.filter((m) => !m.optimistic).map((m) => m.id));
              const fresh = incoming.filter((m) => !existingIds.has(m.id));
              if (fresh.length === 0) return prev;
              const withoutOptimistic = prev.filter((m) => !m.optimistic);
              const merged = [...withoutOptimistic, ...fresh];
              lastMessageIdRef.current = merged[merged.length - 1].id;
              return merged;
            });
            if (isNearBottomRef.current) {
              requestAnimationFrame(() => scrollToBottom('smooth'));
            } else {
              setHasNewMessages(true);
            }
          }
        }
      } catch {
        // ignore transient poll errors
      }
      if (!cancelled) {
        timer = setTimeout(pollOnce, nextIntervalMs());
      }
    };

    const schedule = () => {
      if (timer) clearTimeout(timer);
      if (!cancelled && !(typeof document !== 'undefined' && document.hidden)) {
        timer = setTimeout(pollOnce, nextIntervalMs());
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (timer) clearTimeout(timer);
      } else {
        lastActivityRef.current = Date.now();
        void pollOnce();
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    schedule();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeId, section, aiThinking, aiBusy, router, scrollToBottom]);

  const handleCreateConversation = async (visibility: 'private' | 'team') => {
    lastActivityRef.current = Date.now();
    setSection('chat');
    setErrorNotice(null);
    try {
      const res = await fetch('/api/v1/private/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visibility }),
      });
      if (res.status === 401) {
        router.push('/login');
        return;
      }
      if (!res.ok) {
        setErrorNotice('Could not start a new chat. Please try again.');
        return;
      }
      const data = await res.json();
      const created: ConversationItem = data.conversation;
      setConversations((prev) => [created, ...prev]);
      setActiveId(created.id);
    } catch {
      setErrorNotice('Could not start a new chat. Please try again.');
    }
  };

  const handleRenameSubmit = async (convId: string) => {
    const trimmed = renameValue.trim();
    setRenamingId(null);
    if (!trimmed) return;
    try {
      const res = await fetch(`/api/v1/private/conversations/${convId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: trimmed }),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.conversation) {
        setConversations((prev) =>
          prev.map((c) => (c.id === convId ? data.conversation : c)),
        );
      }
    } catch {
      // ignore
    }
  };

  const handleDeleteConversation = async (conv: ConversationItem) => {
    try {
      const res = await fetch(`/api/v1/private/conversations/${conv.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) return;
      setConversations((prev) => {
        const remaining = prev.filter((c) => c.id !== conv.id);
        if (activeId === conv.id) {
          setActiveId(remaining[0]?.id ?? null);
        }
        return remaining;
      });
    } catch {
      // ignore
    }
  };

  const sendMessage = async (options: { askAi: boolean; stripAtAi?: boolean }) => {
    if (!activeConversation) return;
    let text = draft.trim();
    if (!text) return;

    if (options.stripAtAi) {
      text = text.replace(AT_AI_SPLIT_PATTERN, '$1').replace(/\s{2,}/g, ' ').trim();
      if (!text) return;
    }

    lastActivityRef.current = Date.now();
    const isTeam = activeConversation.visibility === 'team';
    const willInvokeAi = !isTeam || options.askAi || AT_AI_DETECT_PATTERN.test(text);

    setBusyNotice(false);
    setPrivacyNotice(false);
    setErrorNotice(null);
    setSending(true);
    if (willInvokeAi) setAiThinking(true);

    // Optimistic display of sender's own message (kept only if request succeeds; rolled back on 409/503)
    const optimisticId = `optimistic-${Date.now()}`;
    const optimisticMsg: ChatMessageItem = {
      id: optimisticId,
      conversationId: activeConversation.id,
      role: 'user',
      content: text,
      authorUserId: currentUser.id,
      authorName: displayName,
      aiInvoked: willInvokeAi,
      modelId: null,
      modelFallback: false,
      createdAt: new Date().toISOString(),
      optimistic: true,
    };

    // Only clear draft immediately for non-AI team sends; for AI sends, preserve draft until 201 so 409/503 never loses text!
    if (!willInvokeAi) {
      setDraft('');
    }
    setMessages((prev) => [...prev, optimisticMsg]);
    requestAnimationFrame(() => scrollToBottom('smooth'));

    try {
      const res = await fetch(`/api/v1/private/conversations/${activeConversation.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          askAi: options.askAi,
        }),
      });

      if (res.status === 401) {
        router.push('/login');
        return;
      }

      if (res.status === 409) {
        // 409 ai_busy: rollback optimistic message and NEVER clear typed text
        setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
        setBusyNotice(true);
        setAiBusy(true);
        return;
      }

      if (res.status === 503) {
        // PIIno unavailable: rollback optimistic message and NEVER clear typed text
        setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
        setPrivacyNotice(true);
        return;
      }

      if (!res.ok) {
        setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
        const errData = await res.json().catch(() => ({}));
        setErrorNotice(
          typeof errData?.message === 'string'
            ? errData.message
            : 'Could not send your message. Please try again.',
        );
        return;
      }

      const data = await res.json();
      setDraft('');
      if (data.meta?.mode === 'fallback') {
        setFallbackNotice(true);
      } else if (data.meta?.mode === 'normal') {
        setFallbackNotice(false);
      }

      setMessages((prev) => {
        const cleaned = prev.filter((m) => m.id !== optimisticId);
        const existingIds = new Set(cleaned.map((m) => m.id));
        const toAdd: ChatMessageItem[] = [];
        if (data.userMessage && !existingIds.has(data.userMessage.id)) {
          toAdd.push(data.userMessage);
        }
        if (data.assistantMessage && !existingIds.has(data.assistantMessage.id)) {
          toAdd.push(data.assistantMessage);
        }
        const merged = [...cleaned, ...toAdd];
        if (merged.length > 0) {
          lastMessageIdRef.current = merged[merged.length - 1].id;
        }
        return merged;
      });

      requestAnimationFrame(() => scrollToBottom('smooth'));
      void loadConversations(false);
    } catch {
      setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
      setErrorNotice('Connection interrupted. Please try again.');
    } finally {
      setSending(false);
      setAiThinking(false);
    }
  };

  const handleLogout = async () => {
    setMenuOpen(false);
    await logout().catch(() => {});
    router.push('/login');
  };

  const handleLogoutEverywhere = async () => {
    setMenuOpen(false);
    await fetch('/api/v1/private/sessions/revoke-all', { method: 'POST' }).catch(() => {});
    router.push('/login');
  };

  const renderSidebarList = (
    title: string,
    visibility: 'private' | 'team',
    items: ConversationItem[],
  ) => (
    <div style={{ marginBottom: 16 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '4px 8px',
          marginBottom: 4,
        }}
      >
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            textTransform: 'uppercase',
            letterSpacing: '0.04em',
            color: '#6b7280',
          }}
        >
          {title}
        </span>
        <button
          type="button"
          data-testid={`team-new-${visibility}`}
          onClick={() => handleCreateConversation(visibility)}
          style={{
            border: '1px solid #d1d5db',
            background: '#ffffff',
            color: '#4c1d95',
            borderRadius: 6,
            fontSize: 12,
            fontWeight: 600,
            padding: '2px 8px',
            cursor: 'pointer',
          }}
        >
          + New
        </button>
      </div>
      {items.length === 0 ? (
        <div style={{ padding: '4px 8px', fontSize: 12, color: '#9ca3af' }}>
          No {visibility === 'private' ? 'personal' : 'team'} chats yet
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {items.map((conv) => {
            const isSelected = section === 'chat' && activeId === conv.id;
            const editable = canModifyConversation(conv);
            return (
              <div
                key={conv.id}
                data-testid={`team-conv-${conv.id}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '6px 8px',
                  borderRadius: 6,
                  background: isSelected ? '#ede9fe' : 'transparent',
                  color: isSelected ? '#4c1d95' : '#1f2937',
                }}
              >
                {renamingId === conv.id ? (
                  <input
                    type="text"
                    value={renameValue}
                    autoFocus
                    onChange={(e) => setRenameValue(e.target.value)}
                    onBlur={() => handleRenameSubmit(conv.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleRenameSubmit(conv.id);
                      if (e.key === 'Escape') setRenamingId(null);
                    }}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      padding: '2px 6px',
                      border: '1px solid #4c1d95',
                      borderRadius: 4,
                      background: '#ffffff',
                      color: '#111827',
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setSection('chat');
                      setActiveId(conv.id);
                    }}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      textAlign: 'left',
                      background: 'transparent',
                      border: 'none',
                      padding: 0,
                      cursor: 'pointer',
                      fontSize: 13,
                      fontWeight: isSelected ? 600 : 400,
                      color: 'inherit',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={conv.title}
                  >
                    {conv.title}
                  </button>
                )}
                {editable && renamingId !== conv.id && (
                  <div style={{ display: 'flex', gap: 2, flexShrink: 0 }}>
                    <button
                      type="button"
                      aria-label="Rename chat"
                      title="Rename chat"
                      onClick={() => {
                        setRenamingId(conv.id);
                        setRenameValue(conv.title);
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: '#6b7280',
                        cursor: 'pointer',
                        fontSize: 11,
                        padding: '2px 4px',
                      }}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      aria-label="Delete chat"
                      title="Delete chat"
                      onClick={() => handleDeleteConversation(conv)}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: '#6b7280',
                        cursor: 'pointer',
                        fontSize: 11,
                        padding: '2px 4px',
                      }}
                    >
                      ×
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <div
      data-testid="team-workspace"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100dvh',
        background: '#f8fafc',
        color: '#111827',
        fontFamily: 'var(--font-geist-sans), system-ui, -apple-system, sans-serif',
      }}
    >
      {/* Top header with Unit/company name and user menu */}
      <header
        style={{
          height: 54,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 16px',
          background: '#ffffff',
          borderBottom: '1px solid #e5e7eb',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <span
            data-testid="team-unit-name"
            style={{
              fontWeight: 700,
              fontSize: 15,
              color: '#4c1d95',
              whiteSpace: 'nowrap',
            }}
          >
            {unitName}
          </span>
          <V1Badge tone="draft">Private</V1Badge>
          {section === 'chat' && activeConversation && (
            <>
              <span style={{ color: '#d1d5db' }}>/</span>
              <span
                style={{
                  fontSize: 14,
                  fontWeight: 500,
                  color: '#374151',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {activeConversation.title}
              </span>
              <V1Badge tone={activeConversation.visibility === 'team' ? 'ok' : 'neutral'}>
                {activeConversation.visibility === 'team' ? 'Team' : 'Private'}
              </V1Badge>
            </>
          )}
        </div>

        <div ref={userMenuRef} style={{ position: 'relative' }}>
          <button
            type="button"
            data-testid="team-user-menu-btn"
            onClick={() => setMenuOpen((v) => !v)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              border: '1px solid #e5e7eb',
              background: '#ffffff',
              borderRadius: 8,
              padding: '5px 10px',
              fontSize: 13,
              fontWeight: 500,
              color: '#1f2937',
              cursor: 'pointer',
            }}
          >
            <span>{displayName}</span>
            <span style={{ fontSize: 10, color: '#6b7280' }}>▾</span>
          </button>

          {menuOpen && (
            <div
              data-testid="team-user-menu"
              style={{
                position: 'absolute',
                top: 'calc(100% + 6px)',
                right: 0,
                width: 210,
                background: '#ffffff',
                border: '1px solid #e5e7eb',
                borderRadius: 8,
                boxShadow: '0 8px 24px rgba(15, 23, 42, 0.12)',
                padding: 6,
                zIndex: 50,
              }}
            >
              <div style={{ padding: '6px 8px', borderBottom: '1px solid #f3f4f6', marginBottom: 4 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: '#111827' }}>{displayName}</div>
                <div style={{ fontSize: 11, color: '#6b7280', wordBreak: 'break-all' }}>{currentUser.email}</div>
              </div>
              {currentUser.isAdmin && (
                <Link
                  href="/hub"
                  data-testid="team-admin-desktop-link"
                  onClick={() => setMenuOpen(false)}
                  style={{
                    display: 'block',
                    padding: '7px 8px',
                    borderRadius: 6,
                    fontSize: 13,
                    color: '#4c1d95',
                    fontWeight: 600,
                    textDecoration: 'none',
                  }}
                >
                  Admin desktop
                </Link>
              )}
              <button
                type="button"
                data-testid="team-logout-btn"
                onClick={handleLogout}
                style={{
                  display: 'block',
                  width: '100%',
                  textAlign: 'left',
                  border: 'none',
                  background: 'transparent',
                  padding: '7px 8px',
                  borderRadius: 6,
                  fontSize: 13,
                  color: '#374151',
                  cursor: 'pointer',
                }}
              >
                Sign out
              </button>
              <button
                type="button"
                data-testid="team-logout-all-btn"
                onClick={handleLogoutEverywhere}
                style={{
                  display: 'block',
                  width: '100%',
                  textAlign: 'left',
                  border: 'none',
                  background: 'transparent',
                  padding: '7px 8px',
                  borderRadius: 6,
                  fontSize: 12,
                  color: '#6b7280',
                  cursor: 'pointer',
                }}
              >
                Sign out everywhere
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Body: fixed left sidebar + main workspace */}
      <div style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden' }}>
        <aside
          data-testid="team-sidebar"
          style={{
            width: 260,
            flexShrink: 0,
            background: '#ffffff',
            borderRight: '1px solid #e5e7eb',
            display: 'flex',
            flexDirection: 'column',
            padding: 12,
            overflowY: 'auto',
          }}
        >
          {loadingConversations ? (
            <div style={{ fontSize: 13, color: '#6b7280', padding: 8 }}>Loading chats…</div>
          ) : (
            <>
              {renderSidebarList('My chats', 'private', privateConversations)}
              {renderSidebarList('Team chats', 'team', teamConversations)}
            </>
          )}

          <div style={{ marginTop: 'auto', paddingTop: 12, borderTop: '1px solid #f3f4f6' }}>
            <button
              type="button"
              data-testid="team-nav-knowledge"
              onClick={() => setSection('knowledge')}
              style={{
                width: '100%',
                textAlign: 'left',
                padding: '8px 10px',
                borderRadius: 6,
                border: 'none',
                background: section === 'knowledge' ? '#ede9fe' : 'transparent',
                color: section === 'knowledge' ? '#4c1d95' : '#374151',
                fontWeight: section === 'knowledge' ? 600 : 500,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              Knowledge
            </button>
          </div>
        </aside>

        {/* Main content */}
        <main
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            position: 'relative',
            background: '#f8fafc',
          }}
        >
          {section === 'knowledge' ? (
            <div style={{ padding: 32, maxWidth: 680 }}>
              <V1EmptyState
                title="Shared team knowledge"
                description="Uploaded team documents and shared knowledge management will appear here in the next update."
              />
            </div>
          ) : !activeConversation ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 32,
              }}
            >
              <div style={{ textAlign: 'center', maxWidth: 420 }}>
                <h2 style={{ fontSize: 18, fontWeight: 600, color: '#111827', marginBottom: 8 }}>
                  Welcome to {unitName}
                </h2>
                <p style={{ fontSize: 14, color: '#6b7280', marginBottom: 20 }}>
                  Start a personal chat with the assistant, or open a shared team chat where you can invite the AI with @ai or Ask AI.
                </p>
                <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
                  <V1Button variant="primary" onClick={() => handleCreateConversation('private')}>
                    New personal chat
                  </V1Button>
                  <V1Button variant="secondary" onClick={() => handleCreateConversation('team')}>
                    New team chat
                  </V1Button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Messages list */}
              <div
                ref={messagesContainerRef}
                onScroll={handleScroll}
                data-testid="team-messages-list"
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: 'auto',
                  padding: '20px 24px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                {loadingMessages ? (
                  <div style={{ fontSize: 13, color: '#6b7280' }}>Loading messages…</div>
                ) : messages.length === 0 ? (
                  <div style={{ fontSize: 14, color: '#6b7280', marginTop: 24 }}>
                    {activeConversation.visibility === 'team'
                      ? 'No messages yet. Say hello to the team, or mention @ai / click Ask AI when you want the assistant to join.'
                      : 'Start a private conversation with the assistant.'}
                  </div>
                ) : (
                  messages.map((msg) => {
                    const isAssistant = msg.role === 'assistant';
                    return (
                      <div
                        key={msg.id}
                        data-testid={`team-msg-${msg.role}`}
                        style={{
                          padding: '12px 14px',
                          borderRadius: 10,
                          background: isAssistant ? '#f5f3ff' : '#ffffff',
                          border: isAssistant ? '1px solid #ddd6fe' : '1px solid #e5e7eb',
                          borderLeft: isAssistant ? '3px solid #4c1d95' : '1px solid #e5e7eb',
                          opacity: msg.optimistic ? 0.75 : 1,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            marginBottom: 6,
                            fontSize: 12,
                            color: '#6b7280',
                          }}
                        >
                          <span style={{ fontWeight: 600, color: isAssistant ? '#4c1d95' : '#111827' }}>
                            {isAssistant ? unitName : (msg.authorName || 'Member')}
                          </span>
                          {isAssistant && <V1Badge tone="draft">AI</V1Badge>}
                          <span>·</span>
                          <span>{formatTime(msg.createdAt)}</span>
                          {!isAssistant && activeConversation.visibility === 'team' && msg.aiInvoked && (
                            <V1Badge tone="draft" data-testid="team-asked-ai-badge">
                              Asked AI
                            </V1Badge>
                          )}
                        </div>
                        <div
                          style={{
                            fontSize: 14,
                            lineHeight: 1.55,
                            color: '#111827',
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                          }}
                        >
                          {isAssistant ? msg.content : renderMessageContent(msg.content)}
                        </div>
                      </div>
                    );
                  })
                )}

                {(aiThinking || aiBusy) && (
                  <div
                    data-testid="team-ai-status"
                    style={{
                      fontSize: 13,
                      color: '#4c1d95',
                      fontWeight: 500,
                      padding: '6px 4px',
                    }}
                  >
                    {aiThinking ? 'AI is thinking…' : 'AI is typing…'}
                  </div>
                )}
              </div>

              {hasNewMessages && (
                <div
                  style={{
                    position: 'absolute',
                    bottom: 136,
                    left: '50%',
                    transform: 'translateX(-50%)',
                    zIndex: 20,
                  }}
                >
                  <V1Button
                    variant="primary"
                    size="sm"
                    data-testid="team-new-messages-btn"
                    onClick={() => scrollToBottom('smooth')}
                  >
                    New messages ↓
                  </V1Button>
                </div>
              )}

              {/* Notices & Composer */}
              <div
                style={{
                  flexShrink: 0,
                  background: '#ffffff',
                  borderTop: '1px solid #e5e7eb',
                  padding: '12px 24px 16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                {fallbackNotice && (
                  <V1Notice tone="info" data-testid="team-fallback-notice">
                    This workspace is using the backup assistant for now, so replies may be a bit simpler or slower.
                  </V1Notice>
                )}

                {busyNotice && (
                  <V1Notice tone="info" data-testid="team-ai-busy-notice">
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <span>
                        AI is replying to another message. Wait a moment to ask again, or send a regular message to the team.
                      </span>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <V1Button
                          variant="primary"
                          size="sm"
                          disabled={sending || !draft.trim()}
                          onClick={() => sendMessage({ askAi: true })}
                        >
                          Try Ask AI again
                        </V1Button>
                        <V1Button
                          variant="secondary"
                          size="sm"
                          disabled={sending || !draft.trim()}
                          onClick={() => sendMessage({ askAi: false, stripAtAi: true })}
                        >
                          Send to team without AI
                        </V1Button>
                      </div>
                    </div>
                  </V1Notice>
                )}

                {privacyNotice && (
                  <V1Notice tone="warn" data-testid="team-privacy-notice">
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <span>
                        The AI couldn&apos;t answer right now because our privacy check is temporarily unavailable. Your message wasn&apos;t sent to an external service — please try again in a few minutes.
                      </span>
                      <div>
                        <V1Button
                          variant="secondary"
                          size="sm"
                          disabled={sending || !draft.trim()}
                          onClick={() => sendMessage({ askAi: true })}
                        >
                          Try again
                        </V1Button>
                      </div>
                    </div>
                  </V1Notice>
                )}

                {errorNotice && (
                  <V1Notice tone="bad" data-testid="team-error-notice">
                    {errorNotice}
                  </V1Notice>
                )}

                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <textarea
                    data-testid="team-composer-input"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        if (!draft.trim() || sending) return;
                        void sendMessage({
                          askAi: activeConversation.visibility === 'private',
                        });
                      }
                    }}
                    placeholder={
                      activeConversation.visibility === 'team'
                        ? 'Message the team… (type @ai or click Ask AI to include the assistant)'
                        : 'Message the assistant…'
                    }
                    rows={2}
                    style={{
                      width: '100%',
                      resize: 'vertical',
                      minHeight: 48,
                      maxHeight: 160,
                      padding: '10px 12px',
                      borderRadius: 8,
                      border: draftHasAtAi ? '1.5px solid #4c1d95' : '1px solid #d1d5db',
                      fontSize: 14,
                      fontFamily: 'inherit',
                      color: '#111827',
                      background: '#ffffff',
                      outline: 'none',
                    }}
                  />

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                    }}
                  >
                    <div style={{ fontSize: 12, color: draftHasAtAi ? '#4c1d95' : '#6b7280' }}>
                      {activeConversation.visibility === 'team'
                        ? draftHasAtAi
                          ? '@ai detected — Send will also include the assistant.'
                          : 'Press Enter to send to the team. Shift+Enter for a new line.'
                        : 'Press Enter to send. Shift+Enter for a new line.'}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {activeConversation.visibility === 'team' ? (
                        <>
                          <V1Button
                            variant="secondary"
                            data-testid="team-send-btn"
                            disabled={!draft.trim() || sending || (draftHasAtAi && aiBusy)}
                            onClick={() => sendMessage({ askAi: false })}
                          >
                            Send
                          </V1Button>
                          <V1Button
                            variant="primary"
                            data-testid="team-ask-ai-btn"
                            disabled={!draft.trim() || sending || aiBusy}
                            onClick={() => sendMessage({ askAi: true })}
                          >
                            Ask AI
                          </V1Button>
                        </>
                      ) : (
                        <V1Button
                          variant="primary"
                          data-testid="team-send-btn"
                          disabled={!draft.trim() || sending}
                          onClick={() => sendMessage({ askAi: true })}
                        >
                          Send
                        </V1Button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
