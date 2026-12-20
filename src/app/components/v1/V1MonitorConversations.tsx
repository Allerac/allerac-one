'use client';

import { useCallback, useEffect, useState } from 'react';
import V1TracePanel, { type V1TraceRecord } from './V1TracePanel';

interface Conversation { id: string; title: string; messageCount: number; lastMessageAt: string | null; flagged: boolean; errors: number; costUsd: number | null; apiKeyId: string | null }
interface Message { id: string; role: string; content: string; createdAt: string | null; flagId: string | null; flagNote: string | null; sentToImprovementAt: string | null; releaseId: string | null }
interface ApiKeyOption { id: string; name: string; prefix?: string }

const button: React.CSSProperties = { fontSize: 12, padding: '2px 8px', marginRight: 6 };

/** V1 Monitor: conversations with their traces, flags, API key filter, and "send to improvement chat". Admins only. */
export default function V1MonitorConversations({ domain, initialConversationId = null }: { domain: string; initialConversationId?: string | null }) {
  const [list, setList] = useState<Conversation[]>([]);
  const [keys, setKeys] = useState<ApiKeyOption[]>([]);
  const [apiKeyId, setApiKeyId] = useState('');
  const [flagged, setFlagged] = useState(false);
  const [errors, setErrors] = useState(false);
  const [selected, setSelected] = useState<string | null>(initialConversationId);
  const [messages, setMessages] = useState<Message[]>([]);
  const [traces, setTraces] = useState<V1TraceRecord[]>([]);
  const [status, setStatus] = useState('');

  const loadList = useCallback(async () => {
    const q = new URLSearchParams({ domain });
    if (flagged) q.set('flagged', '1');
    if (errors) q.set('errors', '1');
    if (apiKeyId) q.set('apiKeyId', apiKeyId);
    const res = await fetch(`/api/v1/monitor/conversations?${q}`, { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not load (${res.status}).`); return; }
    setList((await res.json()).data.conversations);
  }, [domain, flagged, errors, apiKeyId]);

  const open = useCallback(async (id: string) => {
    setSelected(id);
    const res = await fetch(`/api/v1/monitor/conversations/${id}`, { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not open (${res.status}).`); return; }
    const body = await res.json();
    setMessages(body.data.messages);
    setTraces(body.data.traces);
  }, [domain]);

  useEffect(() => { const t = setTimeout(() => { void loadList(); }, 0); return () => clearTimeout(t); }, [loadList]);

  useEffect(() => {
    const t = setTimeout(() => {
      void fetch(`/api/v1/manage/agents/${encodeURIComponent(domain)}/keys`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((b) => {
          const raw = b?.data?.keys ?? b?.data?.apiKeys ?? [];
          if (Array.isArray(raw)) {
            setKeys(raw.map((k: Record<string, unknown>) => ({
              id: String(k.id),
              name: String(k.name ?? k.id),
              prefix: k.token_prefix ? String(k.token_prefix) : (k.prefix ? String(k.prefix) : undefined),
            })));
          }
        })
        .catch(() => {});
    }, 0);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!initialConversationId) return;
    const t = setTimeout(() => { void open(initialConversationId); }, 0);
    return () => clearTimeout(t);
  }, [initialConversationId, open]);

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
    <div data-testid="v1-monitor" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
        <section style={{ width: '38%', border: '1px solid #888', padding: 8 }}>
          <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>Conversations</h2>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 12 }}>
            <label><input type="checkbox" checked={flagged} onChange={(e) => setFlagged(e.target.checked)} /> Flagged</label>
            <label><input type="checkbox" checked={errors} onChange={(e) => setErrors(e.target.checked)} /> Errors</label>
            <label>
              API key:{' '}
              <select
                data-testid="v1-monitor-key-filter"
                value={apiKeyId}
                onChange={(e) => setApiKeyId(e.target.value)}
                style={{ fontSize: 12 }}
              >
                <option value="">All keys</option>
                {keys.map((k) => (
                  <option key={k.id} value={k.id}>{k.name}{k.prefix ? ` (${k.prefix}...)` : ''}</option>
                ))}
              </select>
            </label>
          </div>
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
              {list.length === 0 && (
                <tr><td colSpan={4} style={{ padding: 6, color: '#555' }}>No conversations match the current filters.</td></tr>
              )}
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
                {t && <V1TracePanel trace={t} open />}
              </div>
            );
          })}
          {status && <p data-testid="v1-monitor-status" style={{ fontSize: 12 }}>{status}</p>}
        </section>
      </div>

      <p style={{ fontSize: 12, color: '#555', margin: 0 }}>
        Monitor currently includes Conversations, traces, flags, and API key / error / flagged filters.
        Not yet implemented in this slice: Metrics charts, per-agent Logs viewer, and Benchmark (V1.1).
      </p>
    </div>
  );
}
