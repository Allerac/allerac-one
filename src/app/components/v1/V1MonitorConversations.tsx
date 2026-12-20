'use client';

import { useCallback, useEffect, useState } from 'react';
import V1TracePanel, { type V1TraceRecord } from './V1TracePanel';
import V1AgentLogs from './V1AgentLogs';
import V1AgentBenchmark from './V1AgentBenchmark';

interface Conversation { id: string; title: string; messageCount: number; lastMessageAt: string | null; flagged: boolean; errors: number; costUsd: number | null; apiKeyId: string | null }
interface Message { id: string; role: string; content: string; createdAt: string | null; flagId: string | null; flagNote: string | null; sentToImprovementAt: string | null; releaseId: string | null }
interface ApiKeyOption { id: string; name: string; prefix?: string }
interface MonitorMetrics {
  days: number;
  timeZone: string;
  conversations: number;
  spendWindowUsd: number;
  spend30dUsd: number;
  avgResponseMs: number | null;
  p95ResponseMs: number | null;
  errors: number;
  errorRatePct: number | null;
  flagged: number;
  daily: Array<{ day: string; conversations: number; spendUsd: number; avgResponseMs: number | null; errors: number }>;
}

export type MonitorSubView = 'conversations' | 'logs' | 'benchmark';

const button: React.CSSProperties = { fontSize: 12, padding: '2px 8px', marginRight: 6 };

/**
 * V1 Monitor tab:
 * - Conversations & Metrics (with API key, date range, errors, and flagged filters + traces)
 * - Logs (per-agent technical SSE logs)
 * - Benchmark (admin-defined reference questions & run comparison)
 */
export default function V1MonitorConversations({
  domain,
  initialConversationId = null,
  initialView = 'conversations',
}: {
  domain: string;
  initialConversationId?: string | null;
  initialView?: MonitorSubView;
}) {
  const [view, setView] = useState<MonitorSubView>(initialView);
  const [list, setList] = useState<Conversation[]>([]);
  const [keys, setKeys] = useState<ApiKeyOption[]>([]);
  const [apiKeyId, setApiKeyId] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [flagged, setFlagged] = useState(false);
  const [errors, setErrors] = useState(false);
  const [selected, setSelected] = useState<string | null>(initialConversationId);
  const [messages, setMessages] = useState<Message[]>([]);
  const [traces, setTraces] = useState<V1TraceRecord[]>([]);
  const [status, setStatus] = useState('');
  const [metrics, setMetrics] = useState<MonitorMetrics | null>(null);

  const loadList = useCallback(async () => {
    const q = new URLSearchParams({ domain });
    if (flagged) q.set('flagged', '1');
    if (errors) q.set('errors', '1');
    if (apiKeyId) q.set('apiKeyId', apiKeyId);
    if (fromDate) q.set('from', fromDate);
    if (toDate) q.set('to', toDate);
    const res = await fetch(`/api/v1/monitor/conversations?${q}`, { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not load (${res.status}).`); return; }
    setList((await res.json()).data.conversations);
  }, [domain, flagged, errors, apiKeyId, fromDate, toDate]);

  const open = useCallback(async (id: string) => {
    setSelected(id);
    const res = await fetch(`/api/v1/monitor/conversations/${id}`, { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not open (${res.status}).`); return; }
    const body = await res.json();
    setMessages(body.data.messages);
    setTraces(body.data.traces);
  }, []);

  useEffect(() => { const t = setTimeout(() => { void loadList(); }, 0); return () => clearTimeout(t); }, [loadList]);

  useEffect(() => {
    const t = setTimeout(() => {
      void fetch(`/api/v1/monitor/metrics?domain=${encodeURIComponent(domain)}&days=7`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((b) => { if (b?.data?.metrics) setMetrics(b.data.metrics); })
        .catch(() => {});
    }, 0);
    return () => clearTimeout(t);
  }, [domain]);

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
  }, [domain]);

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

  const subTabStyle = (active: boolean): React.CSSProperties => ({
    fontSize: 12,
    padding: '5px 12px',
    cursor: 'pointer',
    fontWeight: active ? 'bold' : 'normal',
    background: active ? '#e5e7eb' : '#fff',
    border: '1px solid #999',
  });

  return (
    <div data-testid="v1-monitor" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div data-testid="v1-monitor-subtabs" style={{ display: 'flex', gap: 6 }}>
        <button type="button" style={subTabStyle(view === 'conversations')} onClick={() => setView('conversations')}>
          Conversations &amp; Metrics
        </button>
        <button type="button" style={subTabStyle(view === 'logs')} onClick={() => setView('logs')}>
          Logs
        </button>
        <button type="button" style={subTabStyle(view === 'benchmark')} onClick={() => setView('benchmark')}>
          Benchmark
        </button>
      </div>

      {view === 'logs' && <V1AgentLogs domain={domain} />}
      {view === 'benchmark' && <V1AgentBenchmark domain={domain} />}

      {view === 'conversations' && (
        <>
          {metrics && (
            <section data-testid="v1-monitor-metrics" style={{ border: '1px solid #ccc', padding: 10, background: '#fafafa' }}>
              <h2 style={{ fontSize: 14, margin: '0 0 8px' }}>Metrics (last {metrics.days} days · {metrics.timeZone})</h2>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, fontSize: 12 }}>
                <div style={{ border: '1px solid #ddd', background: '#fff', padding: 8 }}>
                  <div style={{ color: '#555' }}>Conversations</div>
                  <strong style={{ fontSize: 15 }}>{metrics.conversations}</strong>
                </div>
                <div style={{ border: '1px solid #ddd', background: '#fff', padding: 8 }}>
                  <div style={{ color: '#555' }}>Spend (7d / 30d)</div>
                  <strong style={{ fontSize: 15 }}>${metrics.spendWindowUsd.toFixed(4)} / ${metrics.spend30dUsd.toFixed(4)}</strong>
                </div>
                <div style={{ border: '1px solid #ddd', background: '#fff', padding: 8 }}>
                  <div style={{ color: '#555' }}>Response time (avg / p95)</div>
                  <strong style={{ fontSize: 15 }}>
                    {metrics.avgResponseMs != null ? `${metrics.avgResponseMs} ms` : 'n/a'}
                    {metrics.p95ResponseMs != null ? ` / ${metrics.p95ResponseMs} ms` : ''}
                  </strong>
                </div>
                <div style={{ border: '1px solid #ddd', background: '#fff', padding: 8 }}>
                  <div style={{ color: '#555' }}>Errors (7d)</div>
                  <strong style={{ fontSize: 15 }}>
                    {metrics.errors}{metrics.errorRatePct != null ? ` (${metrics.errorRatePct}%)` : ''}
                  </strong>
                </div>
                <div style={{ border: '1px solid #ddd', background: '#fff', padding: 8 }}>
                  <div style={{ color: '#555' }}>Flagged answers (7d)</div>
                  <strong style={{ fontSize: 15 }}>{metrics.flagged}</strong>
                </div>
              </div>
              {metrics.daily.length > 0 && (
                <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse', marginTop: 8 }}>
                  <thead>
                    <tr style={{ textAlign: 'left', borderBottom: '1px solid #ccc' }}>
                      <th style={{ padding: '3px 8px 3px 0' }}>Day</th>
                      <th style={{ padding: '3px 8px' }}>Conversations</th>
                      <th style={{ padding: '3px 8px' }}>Spend</th>
                      <th style={{ padding: '3px 8px' }}>Avg latency</th>
                      <th style={{ padding: '3px 0' }}>Errors</th>
                    </tr>
                  </thead>
                  <tbody>
                    {metrics.daily.map((d) => (
                      <tr key={d.day} style={{ borderBottom: '1px solid #eee' }}>
                        <td style={{ padding: '3px 8px 3px 0' }}>{d.day}</td>
                        <td style={{ padding: '3px 8px' }}>{d.conversations}</td>
                        <td style={{ padding: '3px 8px' }}>${d.spendUsd.toFixed(4)}</td>
                        <td style={{ padding: '3px 8px' }}>{d.avgResponseMs != null ? `${d.avgResponseMs} ms` : 'n/a'}</td>
                        <td style={{ padding: '3px 0' }}>{d.errors}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          )}

          <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
            <section style={{ width: '40%', border: '1px solid #888', padding: 8 }}>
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
                <label>
                  From:{' '}
                  <input
                    type="date"
                    data-testid="v1-monitor-date-from"
                    value={fromDate}
                    onChange={(e) => setFromDate(e.target.value)}
                    style={{ fontSize: 12 }}
                  />
                </label>
                <label>
                  To:{' '}
                  <input
                    type="date"
                    data-testid="v1-monitor-date-to"
                    value={toDate}
                    onChange={(e) => setToDate(e.target.value)}
                    style={{ fontSize: 12 }}
                  />
                </label>
                {(fromDate || toDate) && (
                  <button type="button" style={button} onClick={() => { setFromDate(''); setToDate(''); }}>Clear dates</button>
                )}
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
        </>
      )}
    </div>
  );
}
