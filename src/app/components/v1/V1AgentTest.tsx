'use client';

import { useState } from 'react';
import V1TracePanel, { type V1TraceRecord } from './V1TracePanel';

interface Turn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  messageId?: string | null;
  trace?: V1TraceRecord | null;
  flagId?: string | null;
  sentToImprovement?: boolean;
}

export default function V1AgentTest({ domain, tracesEnabled }: { domain: string; tracesEnabled: boolean }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [testDraft, setTestDraft] = useState(true);
  const [busy, setBusy] = useState(false);
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  const [status, setStatus] = useState('');

  const resetConversation = () => {
    setTurns([]);
    setConversationId(null);
    setSelectedTurnId(null);
    setStatus('Started a new test conversation.');
  };

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || busy) return;
    setBusy(true);
    setStatus('');
    const userTurnId = `u-${Date.now()}`;
    setTurns((prev) => [...prev, { id: userTurnId, role: 'user', content: text }]);
    setInput('');
    try {
      const res = await fetch(`/api/v1/manage/agents/${encodeURIComponent(domain)}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          mode: testDraft ? 'draft' : 'published',
          conversationId: conversationId ?? undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setStatus(`Test failed (${res.status}): ${body?.error?.message ?? 'unknown error'}`);
        return;
      }
      const p = body.data.preview;
      setConversationId(p.conversationId);
      const aId = `a-${Date.now()}`;
      setTurns((prev) => [...prev, {
        id: aId,
        role: 'assistant',
        content: p.content,
        messageId: p.messageId ?? null,
        trace: p.trace ?? null,
      }]);
      setSelectedTurnId(aId);
    } catch (err) {
      setStatus(`Request failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const flagAnswer = async (turn: Turn) => {
    if (!turn.messageId) { setStatus('No saved message id to flag.'); return; }
    const note = window.prompt('Why is this answer bad? (optional)') ?? null;
    const res = await fetch('/api/v1/monitor/flags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: turn.messageId, note }),
    });
    if (!res.ok) { setStatus(`Flag failed (${res.status}).`); return; }
    const body = await res.json();
    const flagId = body.data?.flag?.id ?? body.data?.id ?? null;
    setTurns((prev) => prev.map((t) => (t.id === turn.id ? { ...t, flagId } : t)));
    setStatus('Answer flagged. You can now send it to the improvement chat in Configure.');
  };

  const sendToImprovement = async (turn: Turn) => {
    if (!turn.flagId) return;
    const res = await fetch(`/api/v1/monitor/flags/${turn.flagId}/improvement`, { method: 'POST' });
    if (!res.ok) { setStatus(`Could not send to improvement (${res.status}).`); return; }
    setTurns((prev) => prev.map((t) => (t.id === turn.id ? { ...t, sentToImprovement: true } : t)));
    setStatus('Sent to the improvement chat (visible in Configure).');
  };

  const assistantTurns = turns.filter((t) => t.role === 'assistant');
  const activeTrace = (turns.find((t) => t.id === selectedTurnId) ?? assistantTurns[assistantTurns.length - 1])?.trace ?? null;
  const totalIn = assistantTurns.reduce((s, t) => s + (t.trace?.promptTokens ?? 0), 0);
  const totalOut = assistantTurns.reduce((s, t) => s + (t.trace?.completionTokens ?? 0), 0);
  const totalCost = assistantTurns.reduce((s, t) => s + (t.trace?.costUsd ?? 0), 0);

  return (
    <div data-testid="v1-agent-test" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, border: '1px solid #ccc', padding: 10, background: '#fafafa' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 13 }}>
          <label>
            <input
              type="checkbox"
              data-testid="v1-test-draft-toggle"
              checked={testDraft}
              onChange={(e) => setTestDraft(e.target.checked)}
            />{' '}
            <strong>Test the draft</strong> (unpublished instructions; uncheck to test published release)
          </label>
          <span style={{ fontSize: 12, color: '#555' }}>Test spend is tagged as <code>test</code>.</span>
        </div>
        <button type="button" data-testid="v1-test-new-conv" onClick={resetConversation} style={{ fontSize: 12, padding: '4px 10px' }}>
          New conversation
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(320px, 1.4fr) minmax(260px, 1fr)', gap: 16 }}>
        {/* Chat panel */}
        <section style={{ border: '1px solid #ccc', padding: 12, display: 'flex', flexDirection: 'column', minHeight: 420 }}>
          <h2 style={{ fontSize: 14, margin: '0 0 8px 0' }}>Admin test chat</h2>
          <div data-testid="v1-test-messages" style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 10 }}>
            {turns.length === 0 && (
              <p style={{ fontSize: 13, color: '#555', margin: 0 }}>
                Send a message to test <strong>{domain}</strong> through the real chat pipeline.
              </p>
            )}
            {turns.map((t) => (
              <div
                key={t.id}
                onClick={() => { if (t.role === 'assistant') setSelectedTurnId(t.id); }}
                style={{
                  border: '1px solid #ddd',
                  padding: 8,
                  background: t.role === 'user' ? '#f8f9fa' : (selectedTurnId === t.id ? '#eef4ff' : '#fff'),
                  fontSize: 13,
                }}
              >
                <div style={{ fontSize: 11, color: '#555', marginBottom: 4 }}>
                  <strong>{t.role === 'user' ? 'You' : domain}</strong>
                </div>
                <div style={{ whiteSpace: 'pre-wrap' }}>{t.content}</div>
                {t.role === 'assistant' && tracesEnabled && t.messageId && (
                  <div style={{ marginTop: 6, display: 'flex', gap: 8 }}>
                    {!t.flagId ? (
                      <button type="button" onClick={(e) => { e.stopPropagation(); void flagAnswer(t); }} style={{ fontSize: 12, padding: '2px 8px' }}>
                        Flag as bad
                      </button>
                    ) : (
                      <>
                        <span style={{ fontSize: 12, color: '#a00' }}>Flagged</span>
                        <button type="button" onClick={(e) => { e.stopPropagation(); void sendToImprovement(t); }} style={{ fontSize: 12, padding: '2px 8px' }}>
                          {t.sentToImprovement ? 'Sent to improvement chat' : 'Send to improvement chat'}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>

          <form onSubmit={(e) => { void send(e); }} style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              data-testid="v1-test-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask the agent something..."
              style={{ flex: 1, fontSize: 13, padding: '6px 8px' }}
              disabled={busy}
            />
            <button type="submit" data-testid="v1-test-send" disabled={busy || !input.trim()} style={{ fontSize: 13, padding: '6px 14px' }}>
              {busy ? 'Sending...' : 'Send'}
            </button>
          </form>
          {status && <p data-testid="v1-test-status" style={{ fontSize: 12, color: '#333', margin: '8px 0 0 0' }}>{status}</p>}
        </section>

        {/* Trace & session totals panel */}
        <aside style={{ border: '1px solid #ccc', padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <h2 style={{ fontSize: 14, margin: '0 0 6px 0' }}>Session totals</h2>
            <dl style={{ margin: 0, fontSize: 12, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 10px' }}>
              <dt style={{ color: '#555' }}>Messages</dt><dd style={{ margin: 0 }}>{turns.length}</dd>
              <dt style={{ color: '#555' }}>Tokens</dt><dd style={{ margin: 0 }}>{totalIn} in / {totalOut} out</dd>
              <dt style={{ color: '#555' }}>Est. cost</dt><dd style={{ margin: 0 }}>${totalCost.toFixed(6)}</dd>
              <dt style={{ color: '#555' }}>Mode</dt><dd style={{ margin: 0 }}>{testDraft ? 'Draft preview' : 'Published release'}</dd>
            </dl>
          </div>

          <div>
            <h2 style={{ fontSize: 14, margin: '0 0 6px 0' }}>Latest trace</h2>
            {!tracesEnabled ? (
              <p style={{ fontSize: 12, color: '#555' }}>Traces flag is off.</p>
            ) : activeTrace ? (
              <V1TracePanel trace={activeTrace} open />
            ) : (
              <p style={{ fontSize: 12, color: '#555' }}>Send a message to inspect its execution trace (model, attempts, tools, latency, tokens, cost).</p>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
