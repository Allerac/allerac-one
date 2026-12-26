'use client';

import { useEffect, useRef, useState } from 'react';
import { AlleracIcon } from '@/app/components/ui/AlleracIcon';
import { StaplerSVG } from '@/app/components/clippy/StaplerSVG';

interface ClippyReply {
  reply: string;
  latencyMs: number;
  model: string;
  toolsUsed: string[];
}

interface ChatLine {
  role: 'user' | 'assistant';
  content: string;
  latencyMs?: number;
  model?: string;
}

const W95 = {
  raised: '#ffffff #808080 #808080 #ffffff',
  inset: '#808080 #ffffff #ffffff #808080',
};

const CHIPS: Array<{ label: string; message: string }> = [
  { label: 'How many units?', message: 'How many units?' },
  { label: 'Units status', message: 'What is the status of the units?' },
  { label: 'Server health', message: 'What is the server health?' },
];

const IDLE_BUBBLE = 'How can I help with the units?';

/**
 * V1 admin Clippy, using the original Grampeador visual:
 * isometric stapler, speech bubble with tail, and the Win95 chat window.
 */
export default function V1Clippy() {
  const [open, setOpen] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [bubble, setBubble] = useState<string | null>(IDLE_BUBBLE);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lines, setLines] = useState<ChatLine[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timer = setTimeout(() => setBubble(null), 5000);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 50);
  }, [open]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [lines, busy]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  async function ask(message: string) {
    const text = message.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    setDraft('');
    setLines((prev) => [...prev, { role: 'user', content: text }]);
    const history = lines.slice(-6).map((line) => ({ role: line.role, content: line.content }));
    try {
      const response = await fetch('/api/v1/clippy/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ message: text, history }),
      });
      const payload = await response.json().catch(() => null) as {
        data?: ClippyReply;
        error?: { message?: string };
      } | null;
      if (!response.ok || !payload?.data) {
        setError(payload?.error?.message || 'Clippy could not answer right now.');
        return;
      }
      const data = payload.data;
      setLines((prev) => [...prev, {
        role: 'assistant',
        content: data.reply,
        latencyMs: data.latencyMs,
        model: data.model,
      }]);
    } catch {
      setError('Clippy could not answer right now.');
    } finally {
      setBusy(false);
    }
  }

  const toggleOpen = () => {
    setBubble(null);
    setOpen((value) => !value);
  };

  return (
    <div
      ref={rootRef}
      data-testid="v1-clippy"
      style={{
        position: 'absolute',
        right: 24,
        bottom: 8,
        zIndex: 20,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
        gap: 8,
        pointerEvents: 'none',
      }}
    >
      {open && (
        <div
          className="clippy-window"
          data-testid="v1-clippy-panel"
          style={{
            pointerEvents: 'auto',
            width: 'clamp(340px, 38vw, 620px)',
            maxWidth: 'calc(100vw - 32px)',
            height: 'clamp(460px, 70vh, 820px)',
            maxHeight: 'calc(100% - 90px)',
            background: '#c0c0c0',
            border: '2px solid',
            borderColor: W95.raised,
            boxShadow: '4px 4px 0 #000000',
            display: 'flex',
            flexDirection: 'column',
            fontFamily: '"MS Sans Serif", "Segoe UI", Arial, sans-serif',
            fontSize: 11,
          }}
        >
          <div style={{
            background: 'linear-gradient(to right, #4338ca, #6366f1)',
            padding: '3px 4px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexShrink: 0,
            userSelect: 'none',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <AlleracIcon size={16} />
              <span style={{ color: 'white', fontSize: 11, fontWeight: 'bold' }}>Allerac Assistant</span>
            </div>
            <button
              type="button"
              data-testid="v1-clippy-close"
              onClick={() => setOpen(false)}
              aria-label="Close Clippy"
              style={{
                width: 16, height: 14, background: '#c0c0c0',
                border: '1px solid', borderColor: W95.raised,
                fontSize: 9, fontWeight: 'bold', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: '#000', padding: 0, lineHeight: 1,
              }}
            >✕</button>
          </div>

          <div style={{
            flex: 1,
            background: 'white',
            margin: '3px 3px 0 3px',
            border: '1px solid',
            borderColor: W95.inset,
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            fontSize: 15,
            fontFamily: 'var(--font-geist-sans), system-ui, -apple-system, sans-serif',
          }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: '6px 8px', borderBottom: '1px solid #c0c0c0' }}>
              {CHIPS.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  data-testid={`v1-clippy-chip-${chip.label}`}
                  onClick={() => { void ask(chip.message); }}
                  disabled={busy}
                  style={{
                    background: '#c0c0c0',
                    border: '2px solid',
                    borderColor: W95.raised,
                    cursor: 'pointer',
                    fontSize: 11,
                    padding: '2px 6px',
                    fontFamily: '"MS Sans Serif", "Segoe UI", Arial, sans-serif',
                  }}
                >
                  {chip.label}
                </button>
              ))}
            </div>
            {lines.length === 0 ? (
              <div style={{
                flex: 1, display: 'flex', flexDirection: 'column',
                alignItems: 'center', justifyContent: 'center',
                color: '#808080', textAlign: 'center', padding: 16,
              }}>
                <div style={{ marginBottom: 12 }}><AlleracIcon size={48} /></div>
                <div style={{ fontWeight: 'bold', color: '#000', marginBottom: 4 }}>Hello!</div>
                <div>How can I help with the units?</div>
              </div>
            ) : (
              <div data-testid="v1-clippy-reply" style={{ flex: 1, overflowY: 'auto', padding: 8 }}>
                {lines.map((line, index) => (
                  <div key={`${line.role}-${index}`} style={{ marginBottom: 10, textAlign: line.role === 'user' ? 'right' : 'left' }}>
                    <div style={{
                      display: 'inline-block',
                      maxWidth: '90%',
                      textAlign: 'left',
                      whiteSpace: 'pre-wrap',
                      background: line.role === 'user' ? '#e8e8ff' : '#f4f4f4',
                      border: '1px solid #c0c0c0',
                      padding: '6px 8px',
                      color: '#000',
                      fontSize: 13,
                    }}>
                      {line.content}
                    </div>
                    {line.role === 'assistant' && line.latencyMs !== undefined && (
                      <div style={{ display: 'flex', gap: 6, marginTop: 4, fontSize: 10, color: '#404040' }}>
                        <span data-testid="v1-clippy-latency">{line.latencyMs} ms</span>
                        <span
                          data-testid="v1-clippy-model"
                          style={{ border: '1px solid #808080', padding: '0 4px', background: '#c0c0c0' }}
                        >
                          local · {line.model}
                        </span>
                      </div>
                    )}
                  </div>
                ))}
                {busy && <div data-testid="v1-clippy-busy" style={{ fontSize: 12, color: '#808080' }}>Thinking locally…</div>}
                {error && <div data-testid="v1-clippy-error" style={{ fontSize: 12, color: '#800000' }}>{error}</div>}
                <div ref={endRef} />
              </div>
            )}
            {lines.length === 0 && busy && <div data-testid="v1-clippy-busy" style={{ fontSize: 12, padding: 8 }}>Thinking locally…</div>}
            {lines.length === 0 && error && <div data-testid="v1-clippy-error" style={{ fontSize: 12, padding: 8, color: '#800000' }}>{error}</div>}
          </div>

          <div style={{ padding: 3, flexShrink: 0 }}>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void ask(draft);
              }}
              style={{
                border: '2px solid',
                borderColor: W95.inset,
                background: 'white',
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <textarea
                ref={inputRef}
                data-testid="v1-clippy-input"
                value={draft}
                maxLength={2000}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void ask(draft);
                  }
                }}
                aria-label="Ask Clippy"
                placeholder="Write a message..."
                disabled={busy}
                rows={3}
                style={{
                  resize: 'none',
                  border: 'none',
                  outline: 'none',
                  padding: '6px 8px 2px 8px',
                  fontSize: 14,
                  fontFamily: 'var(--font-geist-sans), system-ui, -apple-system, sans-serif',
                  background: 'white',
                  color: '#000',
                  width: '100%',
                  boxSizing: 'border-box',
                }}
              />
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-end',
                padding: '4px 6px',
                background: 'white',
              }}>
                <button
                  type="submit"
                  data-testid="v1-clippy-send"
                  disabled={busy || draft.trim().length === 0}
                  title="Send (Enter)"
                  style={{
                    width: 26, height: 26,
                    background: draft.trim() && !busy ? '#6366f1' : '#c0c0c0',
                    border: '2px solid',
                    borderColor: draft.trim() && !busy ? '#818cf8 #4338ca #4338ca #818cf8' : W95.raised,
                    cursor: draft.trim() && !busy ? 'pointer' : 'default',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    padding: 0,
                    opacity: busy ? 0.5 : 1,
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke={draft.trim() ? 'white' : '#808080'} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="12" y1="19" x2="12" y2="5" /><polyline points="5 12 12 5 19 12" />
                  </svg>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {bubble && !open && (
        <button
          type="button"
          data-testid="v1-clippy-bubble"
          onClick={() => { setBubble(null); setOpen(true); }}
          style={{
            pointerEvents: 'auto',
            background: '#e8e8e8',
            border: '1px solid #808080',
            padding: '6px 10px',
            fontSize: 11,
            fontFamily: '"MS Sans Serif", "Segoe UI", Arial, sans-serif',
            color: '#111',
            maxWidth: 200,
            boxShadow: '2px 2px 0 #808080',
            cursor: 'pointer',
            position: 'relative',
            textAlign: 'left',
          }}
        >
          {bubble}
          <span style={{
            position: 'absolute', bottom: -9, right: 22,
            width: 0, height: 0,
            borderLeft: '9px solid transparent',
            borderRight: '5px solid transparent',
            borderTop: '9px solid #808080',
          }} />
          <span style={{
            position: 'absolute', bottom: -7, right: 23,
            width: 0, height: 0,
            borderLeft: '8px solid transparent',
            borderRight: '4px solid transparent',
            borderTop: '8px solid #ffffc0',
          }} />
        </button>
      )}

      <button
        type="button"
        data-testid="v1-clippy-toggle"
        aria-expanded={open}
        aria-label={open ? 'Hide Clippy' : 'Show Clippy'}
        title="Allerac Assistant"
        onClick={toggleOpen}
        onMouseDown={() => setPressed(true)}
        onMouseUp={() => setPressed(false)}
        onMouseEnter={() => { setHovered(true); if (!open) setBubble(IDLE_BUBBLE); }}
        onMouseLeave={() => { setPressed(false); setHovered(false); }}
        className={!open && !pressed ? 'clippy-idle' : ''}
        style={{
          pointerEvents: 'auto',
          background: 'none',
          border: 'none',
          padding: 8,
          margin: -8,
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          opacity: pressed ? 0.75 : 1,
          transition: 'opacity 0.1s, filter 0.2s',
          filter: hovered && !open
            ? 'drop-shadow(0 4px 12px rgba(99,102,241,0.7)) drop-shadow(0 0 6px rgba(99,102,241,0.4))'
            : 'drop-shadow(2px 4px 6px rgba(0,0,0,0.5))',
        }}
      >
        <StaplerSVG isOpen={open} pressed={pressed} hovered={hovered && !open} />
      </button>
    </div>
  );
}
