'use client';

import { useState } from 'react';
import V1TracePanel, { type V1TraceRecord } from './V1TracePanel';
import {
  V1Badge,
  V1Button,
  V1Card,
  V1EmptyState,
  V1Notice,
  V1Segmented,
} from './v1-ui';

interface Turn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  mode?: 'draft' | 'published';
  messageId?: string | null;
  trace?: V1TraceRecord | null;
  flagId?: string | null;
  flagNote?: string | null;
  sentToImprovement?: boolean;
}

/** V2.1 Batch 2: remote Unit state on the Control Plane (absent for local agents or when the bridge is off). */
export interface RemoteTestBridge {
  state: 'live' | 'private' | 'unenrolled' | 'unreachable';
  message: string;
}

export default function V1AgentTest({
  domain,
  tracesEnabled,
  remoteBridge = null,
}: {
  domain: string;
  tracesEnabled: boolean;
  remoteBridge?: RemoteTestBridge | null;
}) {
  const remoteBlocked = remoteBridge !== null && remoteBridge.state !== 'live';
  const isRemote = remoteBridge !== null;
  const [turns, setTurns] = useState<Turn[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<'draft' | 'published'>('draft');
  const [busy, setBusy] = useState(false);
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [statusTone, setStatusTone] = useState<'info' | 'ok' | 'bad'>('info');
  const [flaggingTurnId, setFlaggingTurnId] = useState<string | null>(null);
  const [flagReason, setFlagReason] = useState('');

  const resetConversation = () => {
    setTurns([]);
    setConversationId(null);
    setSelectedTurnId(null);
    setFlaggingTurnId(null);
    setFlagReason('');
    setStatusTone('info');
    setStatus('Started a new test conversation.');
  };

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || busy || remoteBlocked) return;
    setBusy(true);
    setStatus('');
    const currentMode = mode;
    const userTurnId = `u-${Date.now()}`;
    setTurns((prev) => [...prev, { id: userTurnId, role: 'user', content: text }]);
    setInput('');
    try {
      const res = await fetch(`/api/v1/manage/agents/${encodeURIComponent(domain)}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          mode: currentMode,
          conversationId: conversationId ?? undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setStatusTone('bad');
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
        mode: currentMode,
        messageId: p.messageId ?? null,
        trace: p.trace ?? null,
      }]);
      setSelectedTurnId(aId);
    } catch (err) {
      setStatusTone('bad');
      setStatus(`Request failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const submitFlag = async (turn: Turn) => {
    if (!turn.messageId) {
      setStatusTone('bad');
      setStatus('No saved message id to flag.');
      return;
    }
    const note = flagReason.trim() || null;
    const res = await fetch('/api/v1/monitor/flags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: turn.messageId, note, ...(isRemote ? { domain } : {}) }),
    });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Flag failed (${res.status}).`);
      return;
    }
    const body = await res.json();
    const flagId = body.data?.flag?.id ?? body.data?.id ?? null;
    setTurns((prev) => prev.map((t) => (t.id === turn.id ? { ...t, flagId, flagNote: note } : t)));
    setFlaggingTurnId(null);
    setFlagReason('');
    setStatusTone('ok');
    setStatus('Answer flagged. You can now send it to the improvement chat in Configure.');
  };

  const sendToImprovement = async (turn: Turn) => {
    if (!turn.flagId) return;
    const res = await fetch(`/api/v1/monitor/flags/${turn.flagId}/improvement${isRemote ? `?domain=${encodeURIComponent(domain)}` : ''}`, { method: 'POST' });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not send to improvement (${res.status}).`);
      return;
    }
    setTurns((prev) => prev.map((t) => (t.id === turn.id ? { ...t, sentToImprovement: true } : t)));
    setStatusTone('ok');
    setStatus('Sent to the improvement chat (visible in Configure).');
  };

  const assistantTurns = turns.filter((t) => t.role === 'assistant');
  const activeTurn = turns.find((t) => t.id === selectedTurnId) ?? assistantTurns[assistantTurns.length - 1] ?? null;
  const activeTrace = activeTurn?.trace ?? null;
  const totalIn = assistantTurns.reduce((s, t) => s + (t.trace?.promptTokens ?? 0), 0);
  const totalOut = assistantTurns.reduce((s, t) => s + (t.trace?.completionTokens ?? 0), 0);
  const totalCost = assistantTurns.reduce((s, t) => s + (t.trace?.costUsd ?? 0), 0);

  return (
    <div data-testid="v1-agent-test" className="v1-col">
      {/* Mode bar */}
      <div className="v1-sticky-bar">
        <span className="v1-label" style={{ margin: 0 }}>Testing:</span>
        <div data-testid="v1-test-draft-toggle">
          <V1Segmented
            ariaLabel="Test target"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'draft', label: 'Draft' },
              { value: 'published', label: 'Published' },
            ]}
          />
        </div>
        <span className="v1-xs v1-muted">
          {mode === 'draft'
            ? 'Draft = unpublished instructions. Test spend is tagged as '
            : 'Published = live release. Test spend is tagged as '}
          <code className="v1-code">test</code>.
        </span>
        <div className="v1-ml-auto">
          <V1Button data-testid="v1-test-new-conv" onClick={resetConversation}>
            New conversation
          </V1Button>
        </div>
      </div>

      {remoteBridge?.state === 'private' && (
        <div data-testid="v1-test-private-wall">
          <V1Notice tone="info" role="status">
            <strong>Private Unit:</strong> Private Units cannot be tested remotely from the Control Plane.
          </V1Notice>
        </div>
      )}
      {(remoteBridge?.state === 'unenrolled' || remoteBridge?.state === 'unreachable') && (
        <div data-testid="v1-test-remote-unavailable">
          <V1Notice tone="warn" role="alert">
            <strong>{remoteBridge.state === 'unenrolled' ? 'Control Plane Bridge not connected' : 'Unit unreachable'}:</strong>{' '}
            {remoteBridge.message} Test messages are disabled for this Unit.
          </V1Notice>
        </div>
      )}
      {remoteBridge?.state === 'live' && (
        <div data-testid="v1-test-remote-live">
          <V1Notice tone="info">
            Remote test: messages run on Unit <strong>{domain}</strong> against its own draft or published release (Bridge: Live). Flagging remote answers is not available from the Control Plane yet.
          </V1Notice>
        </div>
      )}

      {status && (
        <div data-testid="v1-test-status">
          <V1Notice tone={statusTone} role="status">{status}</V1Notice>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(360px, 1.5fr) minmax(280px, 1fr)', gap: 14, alignItems: 'start' }}>
        {/* Chat panel */}
        <V1Card title="Test chat" style={{ display: 'flex', flexDirection: 'column', minHeight: 460 }}>
          <div data-testid="v1-test-messages" className="v1-chat-list" style={{ flex: 1, marginBottom: 12 }}>
            {turns.length === 0 && (
              <V1EmptyState
                title={`Test ${domain}`}
                description="Send a message below to test the agent through the real chat pipeline and inspect its execution trace."
              />
            )}
            {turns.map((t) => {
              const isUser = t.role === 'user';
              const isSelected = !isUser && activeTurn?.id === t.id;
              return (
                <div
                  key={t.id}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: isUser ? 'flex-end' : 'flex-start',
                    gap: 4,
                  }}
                >
                  <div
                    onClick={() => { if (!isUser) setSelectedTurnId(t.id); }}
                    className={`v1-bubble ${isUser ? 'v1-bubble-user' : 'v1-bubble-assistant'} ${isSelected ? 'v1-bubble-selected' : ''}`.trim()}
                    style={{ cursor: isUser ? 'default' : 'pointer' }}
                  >
                    <div className="v1-bubble-who">
                      {isUser ? 'You' : `${domain} · ${t.mode ?? mode}`}
                    </div>
                    <div>{t.content}</div>
                  </div>

                  {!isUser && !isRemote && (
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', maxWidth: '82%' }}>
                      {t.flagId ? (
                        <>
                          <V1Badge tone="warn">
                            Flagged{t.flagNote ? `: ${t.flagNote}` : ''}
                          </V1Badge>
                          <V1Button
                            size="sm"
                            disabled={t.sentToImprovement}
                            onClick={() => void sendToImprovement(t)}
                          >
                            {t.sentToImprovement ? 'Sent to improvement chat' : 'Send to improvement chat'}
                          </V1Button>
                        </>
                      ) : flaggingTurnId === t.id ? (
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <input
                            type="text"
                            aria-label="Flag reason"
                            className="v1-input"
                            style={{ minWidth: 220 }}
                            placeholder="Why is this answer bad? (optional)"
                            value={flagReason}
                            onChange={(e) => setFlagReason(e.target.value)}
                          />
                          <V1Button size="sm" variant="primary" onClick={() => void submitFlag(t)}>
                            Save flag
                          </V1Button>
                          <V1Button size="sm" onClick={() => { setFlaggingTurnId(null); setFlagReason(''); }}>
                            Cancel
                          </V1Button>
                        </div>
                      ) : (
                        <V1Button
                          size="sm"
                          disabled={!t.messageId}
                          onClick={() => { setFlaggingTurnId(t.id); setFlagReason(''); }}
                        >
                          Flag as bad
                        </V1Button>
                      )}
                      {t.trace && (
                        <V1Button size="sm" onClick={() => setSelectedTurnId(t.id)}>
                          View trace
                        </V1Button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <form onSubmit={(e) => { void send(e); }} className="v1-composer">
            <input
              type="text"
              data-testid="v1-test-input"
              className="v1-input v1-grow"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask the agent something..."
              disabled={busy || remoteBlocked}
            />
            <V1Button type="submit" variant="primary" data-testid="v1-test-send" disabled={busy || remoteBlocked || !input.trim()}>
              {busy ? 'Sending…' : 'Send'}
            </V1Button>
          </form>
        </V1Card>

        {/* Right column: Session totals + Trace */}
        <aside className="v1-col">
          <V1Card title="Session totals">
            <dl className="v1-kv">
              <dt>Messages</dt>
              <dd>{turns.length}</dd>
              <dt>Tokens</dt>
              <dd>{totalIn} in / {totalOut} out</dd>
              <dt>Est. cost</dt>
              <dd>${totalCost.toFixed(6)}</dd>
              <dt>Mode</dt>
              <dd>
                <V1Badge tone={mode === 'draft' ? 'draft' : 'ok'}>
                  {mode === 'draft' ? 'Draft preview' : 'Published release'}
                </V1Badge>
              </dd>
            </dl>
          </V1Card>

          <V1Card title="Trace" subtitle="selected answer">
            {!tracesEnabled ? (
              <div className="v1-small v1-muted">Traces flag is off.</div>
            ) : activeTrace ? (
              <V1TracePanel trace={activeTrace} collapsible={false} />
            ) : (
              <div className="v1-small v1-muted">
                Send a message to inspect its execution trace (model, attempts, tools, latency, tokens, cost).
              </div>
            )}
          </V1Card>
        </aside>
      </div>
    </div>
  );
}
