'use client';

import { useCallback, useEffect, useState } from 'react';
import V1TracePanel, { type V1TraceRecord } from './V1TracePanel';
import V1AgentLogs from './V1AgentLogs';
import V1AgentBenchmark from './V1AgentBenchmark';
import {
  V1Badge,
  V1Button,
  V1Card,
  V1EmptyState,
  V1Kpi,
  V1Notice,
  V1Segmented,
} from './v1-ui';

interface Conversation {
  id: string;
  title: string;
  messageCount: number;
  lastMessageAt: string | null;
  flagged: boolean;
  errors: number;
  costUsd: number | null;
  apiKeyId: string | null;
}

interface Message {
  id: string;
  role: string;
  content: string;
  createdAt: string | null;
  flagId: string | null;
  flagNote: string | null;
  sentToImprovementAt: string | null;
  releaseId: string | null;
}

interface ApiKeyOption { id: string; name: string; prefix?: string }

interface MonitorMetrics {
  days: number | null;
  from: string | null;
  to: string | null;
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

/** V2.1 Batch 2: remote Unit state on the Control Plane (absent for local agents or when the bridge is off). */
export interface RemoteMonitorBridge {
  state: 'live' | 'private' | 'unenrolled' | 'unreachable';
  message: string;
}
type PeriodPreset = '1d' | '7d' | '30d' | 'custom';

function isoDaysAgo(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function periodLabel(period: PeriodPreset, fromDate: string, toDate: string): string {
  if (period === '1d') return 'Today';
  if (period === '7d') return '7d';
  if (period === '30d') return '30d';
  if (fromDate && toDate) return `${fromDate} to ${toDate}`;
  if (fromDate) return `from ${fromDate}`;
  if (toDate) return `to ${toDate}`;
  return 'Custom';
}

/**
 * V1 Monitor tab:
 * - Conversations & Metrics (with period presets, custom From/To range, API key, errors, and flagged filters + traces)
 * - Logs (per-agent technical SSE logs)
 * - Benchmark (admin-defined reference questions & run comparison)
 */
export default function V1MonitorConversations({
  domain,
  initialConversationId = null,
  initialView = 'conversations',
  initialPrivateMode = false,
  remoteBridge = null,
}: {
  domain: string;
  initialConversationId?: string | null;
  initialView?: MonitorSubView;
  /** Server-known private Unit flag, so private-only UI and skipped requests apply from first render. */
  initialPrivateMode?: boolean;
  remoteBridge?: RemoteMonitorBridge | null;
}) {
  const remoteBlocked = remoteBridge !== null && remoteBridge.state !== 'live';
  const isRemote = remoteBridge !== null;
  const [view, setView] = useState<MonitorSubView>(initialView);
  const [period, setPeriod] = useState<PeriodPreset>('7d');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [list, setList] = useState<Conversation[]>([]);
  const [privateMode, setPrivateMode] = useState(initialPrivateMode);
  const [keys, setKeys] = useState<ApiKeyOption[]>([]);
  const [apiKeyId, setApiKeyId] = useState('');
  const [flagged, setFlagged] = useState(false);
  const [errors, setErrors] = useState(false);
  const [selected, setSelected] = useState<string | null>(initialConversationId);
  const [messages, setMessages] = useState<Message[]>([]);
  const [traces, setTraces] = useState<V1TraceRecord[]>([]);
  const [status, setStatus] = useState('');
  const [statusTone, setStatusTone] = useState<'info' | 'ok' | 'bad'>('info');
  const [metrics, setMetrics] = useState<MonitorMetrics | null>(null);
  const [flaggingMsgId, setFlaggingMsgId] = useState<string | null>(null);
  const [flagReason, setFlagReason] = useState('');

  const selectPreset = (next: PeriodPreset) => {
    setPeriod(next);
    if (next !== 'custom') {
      setFromDate('');
      setToDate('');
    }
  };

  const loadList = useCallback(async () => {
    if (remoteBlocked) {
      setList([]);
      return;
    }
    const q = new URLSearchParams({ domain });
    if (flagged) q.set('flagged', '1');
    if (errors) q.set('errors', '1');
    if (apiKeyId) q.set('apiKeyId', apiKeyId);
    if (period === 'custom') {
      if (fromDate) q.set('from', fromDate);
      if (toDate) q.set('to', toDate);
    } else if (period === '1d') {
      q.set('from', isoDaysAgo(0));
    } else if (period === '7d') {
      q.set('from', isoDaysAgo(6));
    } else if (period === '30d') {
      q.set('from', isoDaysAgo(29));
    }
    const res = await fetch(`/api/v1/monitor/conversations?${q}`, { cache: 'no-store' });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not load conversations (${res.status}).`);
      return;
    }
    const data = (await res.json()).data;
    setPrivateMode(Boolean(data.privateMode));
    setList(data.conversations);
  }, [domain, flagged, errors, apiKeyId, period, fromDate, toDate, remoteBlocked]);

  const loadMetrics = useCallback(async () => {
    if (remoteBlocked) {
      setMetrics(null);
      return;
    }
    const q = new URLSearchParams({ domain });
    if (period === 'custom' && (fromDate || toDate)) {
      if (fromDate) q.set('from', fromDate);
      if (toDate) q.set('to', toDate);
    } else {
      const days = period === '1d' ? '1' : period === '30d' ? '30' : '7';
      q.set('days', days);
    }
    try {
      const r = await fetch(`/api/v1/monitor/metrics?${q}`, { cache: 'no-store' });
      if (!r.ok) return;
      const b = await r.json();
      if (b?.data?.metrics) setMetrics(b.data.metrics);
    } catch {
      // Ignore transient network errors.
    }
  }, [domain, period, fromDate, toDate, remoteBlocked]);

  const open = useCallback(async (id: string) => {
    if (remoteBlocked) return;
    setSelected(id);
    setFlaggingMsgId(null);
    setFlagReason('');
    const res = await fetch(`/api/v1/monitor/conversations/${id}?domain=${encodeURIComponent(domain)}`, { cache: 'no-store' });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not open conversation (${res.status}).`);
      return;
    }
    const body = await res.json();
    setMessages(body.data.messages);
    setTraces(body.data.traces);
  }, [domain, remoteBlocked]);

  useEffect(() => { const t = setTimeout(() => { void loadList(); }, 0); return () => clearTimeout(t); }, [loadList]);
  useEffect(() => { const t = setTimeout(() => { void loadMetrics(); }, 0); return () => clearTimeout(t); }, [loadMetrics]);

  useEffect(() => {
    // API keys are disabled in private mode; the endpoint answers 403, so do not call it.
    if (initialPrivateMode || isRemote) return;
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
  }, [domain, initialPrivateMode, isRemote]);

  useEffect(() => {
    if (!initialConversationId) return;
    const t = setTimeout(() => { void open(initialConversationId); }, 0);
    return () => clearTimeout(t);
  }, [initialConversationId, open]);

  const submitFlag = async (messageId: string) => {
    const res = await fetch('/api/v1/monitor/flags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId, note: flagReason.trim() || null, ...(isRemote ? { domain } : {}) }),
    });
    setStatusTone(res.ok ? 'ok' : 'bad');
    setStatus(res.ok ? 'Answer flagged.' : `Flag failed (${res.status}).`);
    setFlaggingMsgId(null);
    setFlagReason('');
    if (selected) await open(selected);
    await loadList();
    await loadMetrics();
  };

  const improve = async (flagId: string) => {
    const res = await fetch(
      `/api/v1/monitor/flags/${flagId}/improvement${isRemote ? `?domain=${encodeURIComponent(domain)}` : ''}`,
      { method: 'POST' },
    );
    setStatusTone(res.ok ? 'ok' : 'bad');
    setStatus(res.ok ? 'Sent to the improvement chat.' : `Could not send (${res.status}).`);
    if (selected) await open(selected);
  };

  const traceFor = (messageId: string) => traces.find((t) => t.messageId === messageId);
  const selectedConv = list.find((c) => c.id === selected) ?? null;
  const winTag = periodLabel(period, fromDate, toDate);

  return (
    <div data-testid="v1-monitor" className="v1-col">
      <div
        data-testid="v1-monitor-subtabs"
        className="v1-tabs"
        style={{ borderBottom: '1px solid #d9d9de', marginBottom: 2 }}
      >
        <button
          type="button"
          className={`v1-tab ${view === 'conversations' ? 'v1-tab-active' : ''}`.trim()}
          onClick={() => setView('conversations')}
        >
          Conversations &amp; Metrics
        </button>
        <button
          type="button"
          className={`v1-tab ${view === 'logs' ? 'v1-tab-active' : ''}`.trim()}
          onClick={() => setView('logs')}
        >
          Logs
        </button>
        <button
          type="button"
          className={`v1-tab ${view === 'benchmark' ? 'v1-tab-active' : ''}`.trim()}
          onClick={() => setView('benchmark')}
        >
          Benchmark
        </button>
      </div>

      {view === 'logs' && (isRemote ? (
        <div data-testid="v1-monitor-remote-logs-notice">
          <V1Notice tone="info">
            Technical logs of a remote Unit are not available through the Control Plane Bridge. Open the Unit&apos;s own Monitor to view them.
          </V1Notice>
        </div>
      ) : <V1AgentLogs domain={domain} />)}
      {view === 'benchmark' && (isRemote ? (
        <div data-testid="v1-monitor-remote-benchmark-notice">
          <V1Notice tone="info">
            Benchmarks of a remote Unit are not available through the Control Plane Bridge. Open the Unit&apos;s own Monitor to run them.
          </V1Notice>
        </div>
      ) : <V1AgentBenchmark domain={domain} />)}

      {view === 'conversations' && remoteBridge?.state === 'private' && (
        <div data-testid="v1-monitor-private-wall">
          <V1Notice tone="info" role="status">
            <strong>Private Unit:</strong> Monitor conversation logs and traces are visible only to its members and are never exposed to the Control Plane.
          </V1Notice>
        </div>
      )}

      {view === 'conversations' && (remoteBridge?.state === 'unenrolled' || remoteBridge?.state === 'unreachable') && (
        <div data-testid="v1-monitor-remote-unavailable">
          <V1EmptyState
            title={remoteBridge.state === 'unenrolled' ? 'Remote Monitor unavailable' : 'Unit unreachable'}
            description="Monitor conversations and metrics for this remote Unit will appear here once the Control Plane Bridge is connected."
          />
        </div>
      )}

      {view === 'conversations' && !remoteBlocked && (
        <>
          {privateMode && (
            <V1Notice tone="info">
              Private mode is active. Member chats are never shown here; only aggregate operational metrics are available.
            </V1Notice>
          )}
          <div className="v1-sticky-bar" data-testid="v1-monitor-filter-bar">
            <span className="v1-label" style={{ margin: 0 }}>Period</span>
            <V1Segmented
              ariaLabel="Monitor period"
              value={period}
              onChange={selectPreset}
              options={[
                { value: '1d', label: 'Today' },
                { value: '7d', label: 'Last 7 days' },
                { value: '30d', label: 'Last 30 days' },
                { value: 'custom', label: 'Custom' },
              ]}
            />
            <label className="v1-small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span className="v1-muted">From</span>
              <input
                type="date"
                aria-label="From date"
                data-testid="v1-monitor-from"
                className="v1-input"
                value={fromDate}
                onChange={(e) => { setPeriod('custom'); setFromDate(e.target.value); }}
              />
            </label>
            <label className="v1-small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span className="v1-muted">To</span>
              <input
                type="date"
                aria-label="To date"
                data-testid="v1-monitor-to"
                className="v1-input"
                value={toDate}
                onChange={(e) => { setPeriod('custom'); setToDate(e.target.value); }}
              />
            </label>
            <span className="v1-xs v1-muted">
              {metrics?.timeZone ?? 'UTC'} &middot; conversations kept 30 days
            </span>
            <div className="v1-ml-auto v1-monitor-filter-options" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <label className="v1-small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                <input type="checkbox" checked={flagged} onChange={(e) => setFlagged(e.target.checked)} /> Flagged
              </label>
              <label className="v1-small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                <input type="checkbox" checked={errors} onChange={(e) => setErrors(e.target.checked)} /> Errors
              </label>
              {!privateMode && (
              <label className="v1-small v1-monitor-key-filter" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <span className="v1-muted">API key</span>
                <select
                  aria-label="API key filter"
                  className="v1-select"
                  value={apiKeyId}
                  onChange={(e) => setApiKeyId(e.target.value)}
                >
                  <option value="">All keys</option>
                  {keys.map((k) => (
                    <option key={k.id} value={k.id}>{k.name}{k.prefix ? ` (${k.prefix})` : ''}</option>
                  ))}
                </select>
              </label>
              )}
            </div>
          </div>

          {metrics && (
            <div data-testid="v1-monitor-metrics" className="v1-kpi-row">
              <V1Kpi label={`Conversations (${winTag})`} value={metrics.conversations} />
              <V1Kpi
                label={`Spend (${winTag} / 30d)`}
                value={`$${metrics.spendWindowUsd.toFixed(4)}`}
                detail={`30d: $${metrics.spend30dUsd.toFixed(4)}`}
              />
              <V1Kpi
                label="Response time (avg / p95)"
                value={metrics.avgResponseMs != null ? `${metrics.avgResponseMs} ms` : 'n/a'}
                detail={metrics.p95ResponseMs != null ? `p95: ${metrics.p95ResponseMs} ms` : undefined}
              />
              <V1Kpi
                label={`Errors (${winTag})`}
                value={metrics.errors}
                detail={metrics.errorRatePct != null ? `${metrics.errorRatePct}% error rate` : '0%'}
              />
              <V1Kpi label={`Flagged answers (${winTag})`} value={metrics.flagged} />
            </div>
          )}

          {status && (
            <div data-testid="v1-monitor-status">
              <V1Notice tone={statusTone} role="status">{status}</V1Notice>
            </div>
          )}

          <div className="v1-row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <V1Card
              title="Conversations"
              badge={<V1Badge tone="neutral">{list.length}</V1Badge>}
              style={{ width: 420, flex: '0 0 auto', maxWidth: '100%' }}
            >
              {list.length === 0 ? (
                <V1EmptyState
                  title="No matching conversations"
                  description="Try widening the period or clearing the Flagged, Errors, or API key filters."
                />
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table className="v1-table" data-testid="v1-monitor-list">
                    <thead>
                      <tr>
                        <th>Conversation</th>
                        <th className="v1-num">Msgs</th>
                        <th className="v1-num">Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map((c) => {
                        const isSel = selected === c.id;
                        return (
                          <tr
                            key={c.id}
                            className={`v1-row-clickable ${isSel ? 'v1-row-selected' : ''}`.trim()}
                            onClick={() => void open(c.id)}
                          >
                            <td>
                              <div style={{ fontWeight: isSel ? 'bold' : 500 }}>
                                {c.title || c.id.slice(0, 8)}
                              </div>
                              {(c.flagged || c.errors > 0) && (
                                <div style={{ display: 'flex', gap: 4, marginTop: 3 }}>
                                  {c.flagged && <V1Badge tone="warn">Flagged</V1Badge>}
                                  {c.errors > 0 && <V1Badge tone="bad">{c.errors} err</V1Badge>}
                                </div>
                              )}
                            </td>
                            <td className="v1-num">{c.messageCount}</td>
                            <td className="v1-num">{c.costUsd == null ? '' : `$${c.costUsd.toFixed(4)}`}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {metrics && metrics.daily.length > 0 && (
                <details style={{ marginTop: 12 }}>
                  <summary className="v1-link v1-small" style={{ cursor: 'pointer' }}>
                    Daily breakdown ({metrics.daily.length} {metrics.daily.length === 1 ? 'day' : 'days'})
                  </summary>
                  <div className="v1-mobile-table-scroll">
                    <table className="v1-table" style={{ marginTop: 8 }}>
                      <thead>
                        <tr>
                          <th>Day</th>
                          <th className="v1-num">Convs</th>
                          <th className="v1-num">Spend</th>
                          <th className="v1-num">Avg ms</th>
                          <th className="v1-num">Errs</th>
                        </tr>
                      </thead>
                      <tbody>
                        {metrics.daily.map((d) => (
                          <tr key={d.day}>
                            <td>{d.day}</td>
                            <td className="v1-num">{d.conversations}</td>
                            <td className="v1-num">${d.spendUsd.toFixed(4)}</td>
                            <td className="v1-num">{d.avgResponseMs != null ? `${d.avgResponseMs} ms` : 'n/a'}</td>
                            <td className="v1-num">{d.errors}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}
            </V1Card>

            <V1Card
              title={selectedConv ? (selectedConv.title || selectedConv.id.slice(0, 8)) : 'Conversation detail'}
              subtitle={selected ? `${messages.length} ${messages.length === 1 ? 'message' : 'messages'}` : undefined}
              className="v1-grow v1-agent-fluid-panel"
            >
              <div data-testid="v1-monitor-detail">
                {!selected ? (
                  <V1EmptyState
                    title="Select a conversation"
                    description="Click any row on the left to inspect its messages, traces and flags."
                  />
                ) : messages.length === 0 ? (
                  <V1EmptyState title="No messages in this conversation" />
                ) : (
                  <div className="v1-chat-list">
                    {messages.map((m) => {
                      const t = m.role === 'assistant' ? traceFor(m.id) : undefined;
                      const isUser = m.role === 'user';
                      return (
                        <div
                          key={m.id}
                          className={`v1-bubble ${isUser ? 'v1-bubble-user' : 'v1-bubble-assistant'}`.trim()}
                        >
                          <div className="v1-bubble-who">{m.role}</div>
                          <div>{m.content}</div>
                          {m.role === 'assistant' && !isRemote && (
                            <div style={{ marginTop: 8, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                              {m.flagId ? (
                                <>
                                  <V1Badge tone="warn">
                                    Flagged{m.flagNote ? `: ${m.flagNote}` : ''}
                                  </V1Badge>
                                  <V1Button size="sm" onClick={() => void improve(m.flagId!)}>
                                    {m.sentToImprovementAt ? 'Send again to improvement chat' : 'Send to improvement chat'}
                                  </V1Button>
                                </>
                              ) : flaggingMsgId === m.id ? (
                                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', width: '100%' }}>
                                  <input
                                    type="text"
                                    aria-label="Flag reason"
                                    className="v1-input v1-grow"
                                    placeholder="Why is this answer bad? (optional)"
                                    value={flagReason}
                                    onChange={(e) => setFlagReason(e.target.value)}
                                  />
                                  <V1Button size="sm" variant="primary" onClick={() => void submitFlag(m.id)}>
                                    Save flag
                                  </V1Button>
                                  <V1Button size="sm" onClick={() => { setFlaggingMsgId(null); setFlagReason(''); }}>
                                    Cancel
                                  </V1Button>
                                </div>
                              ) : (
                                <V1Button size="sm" onClick={() => { setFlaggingMsgId(m.id); setFlagReason(''); }}>
                                  Flag as bad
                                </V1Button>
                              )}
                            </div>
                          )}
                          {t && <V1TracePanel trace={t} open />}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </V1Card>
          </div>
        </>
      )}
    </div>
  );
}
