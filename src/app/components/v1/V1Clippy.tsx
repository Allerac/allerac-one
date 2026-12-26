'use client';

import { useState } from 'react';

interface ClippyReply {
  reply: string;
  latencyMs: number;
  model: string;
  toolsUsed: string[];
}

interface HistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

const RAISED = '#ffffff #808080 #808080 #ffffff';
const SUNKEN = '#808080 #ffffff #ffffff #808080';

const CHIPS: Array<{ label: string; message: string }> = [
  { label: 'How many units?', message: 'How many units?' },
  { label: 'Units status', message: 'What is the status of the units?' },
  { label: 'Server health', message: 'What is the server health?' },
];

/** Win95 Clippy helper. Sits inside the desktop, above the taskbar. */
export default function V1Clippy() {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<ClippyReply | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);

  async function ask(message: string) {
    const text = message.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/v1/clippy/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ message: text, history: history.slice(-6) }),
      });
      const payload = await response.json().catch(() => null) as {
        data?: ClippyReply;
        error?: { message?: string };
      } | null;
      if (!response.ok || !payload?.data) {
        setError(payload?.error?.message || 'Clippy could not answer right now.');
        return;
      }
      setAnswer(payload.data);
      setHistory((prev) => [
        ...prev,
        { role: 'user' as const, content: text },
        { role: 'assistant' as const, content: payload.data!.reply },
      ].slice(-6));
      setDraft('');
    } catch {
      setError('Clippy could not answer right now.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-testid="v1-clippy"
      style={{
        position: 'absolute',
        right: 12,
        bottom: 8,
        zIndex: 20,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
        gap: 6,
        fontFamily: 'Arial, sans-serif',
        pointerEvents: 'none',
      }}
    >
      {open && (
        <div
          data-testid="v1-clippy-panel"
          style={{
            pointerEvents: 'auto',
            width: 280,
            background: '#ffffe1',
            border: '2px solid',
            borderColor: RAISED,
            boxShadow: '2px 2px 0 #000',
            padding: 8,
            color: '#000',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <strong style={{ fontSize: 12 }}>Clippy</strong>
            <button
              type="button"
              data-testid="v1-clippy-close"
              onClick={() => setOpen(false)}
              aria-label="Close Clippy"
              style={{
                background: '#c0c0c0',
                border: '2px solid',
                borderColor: RAISED,
                cursor: 'pointer',
                fontSize: 11,
                padding: '0 6px',
              }}
            >
              ×
            </button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 6 }}>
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
                  borderColor: RAISED,
                  cursor: 'pointer',
                  fontSize: 11,
                  padding: '2px 6px',
                }}
              >
                {chip.label}
              </button>
            ))}
          </div>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void ask(draft);
            }}
            style={{ display: 'flex', gap: 4 }}
          >
            <input
              data-testid="v1-clippy-input"
              value={draft}
              maxLength={2000}
              onChange={(event) => setDraft(event.target.value)}
              aria-label="Ask Clippy"
              placeholder="Ask about units or health"
              style={{
                flex: 1,
                minWidth: 0,
                border: '2px solid',
                borderColor: SUNKEN,
                fontSize: 12,
                padding: '2px 4px',
                background: '#fff',
              }}
            />
            <button
              type="submit"
              data-testid="v1-clippy-send"
              disabled={busy || draft.trim().length === 0}
              style={{
                background: '#c0c0c0',
                border: '2px solid',
                borderColor: RAISED,
                cursor: 'pointer',
                fontSize: 11,
                padding: '2px 8px',
              }}
            >
              Ask
            </button>
          </form>
          {busy && <div data-testid="v1-clippy-busy" style={{ fontSize: 11, marginTop: 6 }}>Thinking locally…</div>}
          {error && <div data-testid="v1-clippy-error" style={{ fontSize: 11, marginTop: 6, color: '#800000' }}>{error}</div>}
          {answer && (
            <div data-testid="v1-clippy-reply" style={{ marginTop: 6, fontSize: 12, whiteSpace: 'pre-wrap' }}>
              <div>{answer.reply}</div>
              <div style={{ display: 'flex', gap: 6, marginTop: 6, fontSize: 10 }}>
                <span data-testid="v1-clippy-latency">{answer.latencyMs} ms</span>
                <span
                  data-testid="v1-clippy-model"
                  style={{ border: '1px solid #808080', padding: '0 4px', background: '#c0c0c0' }}
                >
                  local · {answer.model}
                </span>
              </div>
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        data-testid="v1-clippy-toggle"
        aria-expanded={open}
        aria-label={open ? 'Hide Clippy' : 'Show Clippy'}
        onClick={() => setOpen((value) => !value)}
        style={{
          pointerEvents: 'auto',
          width: 44,
          height: 44,
          background: '#c0c0c0',
          border: '2px solid',
          borderColor: RAISED,
          cursor: 'pointer',
          fontSize: 22,
          boxShadow: '2px 2px 0 #000',
        }}
      >
        📎
      </button>
    </div>
  );
}
