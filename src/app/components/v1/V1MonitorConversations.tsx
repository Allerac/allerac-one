'use client';

import { useCallback, useEffect, useState } from 'react';

interface Conversation { id: string; title: string; messageCount: number; lastMessageAt: string | null; flagged: boolean; errors: number; costUsd: number | null; apiKeyId: string | null }
interface Message { id: string; role: string; content: string; createdAt: string | null; flagId: string | null; flagNote: string | null; sentToImprovementAt: string | null; releaseId: string | null }
interface Trace { id: string; messageId: string | null; requestId: string | null; releaseId: string | null; preview: boolean; mode: string | null; model: string | null; provider: string | null; modelAttempts: Array<{ model: string; reason: string | null }>; toolSteps: Array<{ name: string; ok: boolean | null }>; durationMs: number | null; promptTokens: number | null; completionTokens: number | null; costUsd: number | null; error: string | null }

const button: React.CSSProperties = { fontSize: 12, padding: '2px 8px', marginRight: 6 };

/** V1 Monitor: conversations with their traces, flags and "send to improvement chat". Admins only. */
export default function V1MonitorConversations({ domain }: { domain: string }) {
  const [list, setList] = useState<Conversation[]>([]);
  const [flagged, setFlagged] = useState(false);
  const [errors, setErrors] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [traces, setTraces] = useState<Trace[]>([]);
  const [status, setStatus] = useState('');

  const loadList = useCallback(async () => {
    const q = new URLSearchParams({ domain });
    if (flagged) q.set('flagged', '1');
    if (errors) q.set('errors', '1');
    const res = await fetch(`/api/v1/monitor/conversations?${q}`, { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not load (${res.status}).`); return; }
    setList((await res.json()).data.conversations);
  }, [domain, flagged, errors]);

  useEffect(() => { const t = setTimeout(() => { void loadList(); }, 0); return () => clearTimeout(t); }, [loadList]);

  const open = async (id: string) => {
    setSelected(id);
    const res = await fetch(`/api/v1/monitor/conversations/${id}`, { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not open (${res.status}).`); return; }
    const body = await res.json();
    setMessages(body.data.messages);
    setTraces(body.data.traces);
  };

  const flag = async (messageId: string) => {
    const note = window.prompt('Why is this answer bad? (optional)') ?? null;
    const res = await fetch('/api/v1/monitor/flags', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messageId, note }),
    });
    setStatus(res.ok ? 'Answer flagged.' : `Flag failed (${res.status}).`);
    if (selected) await open(selected);
    await loadList();
  };

  const improve = async (flagId: string) => {
    const res = await fetch(`/api/v1/monitor/flags/${flagId}/improvement`, { method: 'POST' });
    setStatus(res.ok ? 'Sent to the improvement chat.' : `Could not send (${res.status}).`);
    if (selected) await open(selected);
  };

  const traceFor = (messageId: string) => traces.find((t) => t.messageId === messageId);

  return (
    <main data-testid="v1-monitor" style={{ padding: 16, fontFamily: 'Arial, sans-serif', display: 'flex', gap: 16 }}>
      <section style={{ width: '38%', border: '1px solid #888', padding: 8 }}>
        <h1 style={{ fontSize: 16, margin: '0 0 8px' }}>Monitor: {domain} conversations</h1>
        <label style={{ fontSize: 12, marginRight: 8 }}><input type="checkbox" checked={flagged} onChange={(e) => setFlagged(e.target.checked)} /> Flagged</label>
        <label style={{ fontSize: 12 }}><input type="checkbox" checked={errors} onChange={(e) => setErrors(e.target.checked)} /> Errors</label>
        <table data-testid="v1-monitor-list" style={{ fontSize: 12, width: '100%', marginTop: 8, borderCollapse: 'collapse' }}>
          <tbody>
            {list.map((c) => (
              <tr key={c.id} style={{ background: selected === c.id ? '#e0e7ff' : undefined }}>
                <td style={{ padding: 3 }}><button type="button" style={button} onClick={() => void open(c.id)}>{c.title || c.id.slice(0, 8)}</button></td>
                <td>{c.messageCount} msg</td>
                <td>{c.flagged ? 'flagged' : ''}</td>
                <td>{c.costUsd == null ? '' : `$${c.costUsd.toFixed(4)}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section style={{ flex: 1, border: '1px solid #888', padding: 8 }} data-testid="v1-monitor-detail">
        {!selected && <p style={{ fontSize: 12 }}>Select a conversation.</p>}
        {messages.map((m) => {
          const t = m.role === 'assistant' ? traceFor(m.id) : undefined;
          return (
            <div key={m.id} style={{ marginBottom: 10, fontSize: 12 }}>
              <strong>{m.role}</strong>
              <div style={{ whiteSpace: 'pre-wrap' }}>{m.content}</div>
              {m.role === 'assistant' && (
                <div style={{ marginTop: 4 }}>
                  {m.flagId ? <span>Flagged{m.flagNote ? `: ${m.flagNote}` : ''} </span> : <button type="button" style={button} onClick={() => void flag(m.id)}>Flag as bad</button>}
                  {m.flagId && <button type="button" style={button} onClick={() => void improve(m.flagId!)}>{m.sentToImprovementAt ? 'Send again to improvement chat' : 'Send to improvement chat'}</button>}
                </div>
              )}
              {t && (
                <details data-testid="v1-monitor-trace" open style={{ marginTop: 4, background: '#f3f4f6', padding: 6 }}>
                  <summary>Trace</summary>
                  <div>Request: {t.requestId}</div>
                  <div>Model: {t.model} ({t.provider}) · mode: {t.mode}{t.preview ? ' · preview' : ''}</div>
                  <div>Release: {t.releaseId ?? 'none'}</div>
                  <div>Model attempts: {t.modelAttempts.length ? t.modelAttempts.map((a) => `${a.model} (${a.reason})`).join(', ') : 'none'}</div>
                  <div>Tools: {t.toolSteps.length ? t.toolSteps.map((s) => `${s.name}${s.ok === false ? ' (failed)' : ''}`).join(', ') : 'none'}</div>
                  <div>Duration: {t.durationMs} ms · tokens: {t.promptTokens ?? 0} in / {t.completionTokens ?? 0} out · cost: {t.costUsd == null ? 'unknown' : `$${t.costUsd.toFixed(6)}`}</div>
                  {t.error && <div>Error: {t.error}</div>}
                </details>
              )}
            </div>
          );
        })}
        {status && <p data-testid="v1-monitor-status" style={{ fontSize: 12 }}>{status}</p>}
      </section>
    </main>
  );
}
