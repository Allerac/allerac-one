'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { AgentOverviewData } from '@/app/lib/v1-agent-page';
import { formatAge, formatUsd } from './v1-format';

interface Props {
  unit: string;
  initial: AgentOverviewData;
  spendHref: string;
  tracesEnabled: boolean;
}

export default function V1AgentOverview({ unit, initial, spendHref, tracesEnabled }: Props) {
  const [paused, setPaused] = useState(initial.pause.paused);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const togglePause = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/v1/manage/agents/${encodeURIComponent(unit)}/pause`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: !paused, customMessage: initial.pause.customMessage }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      setPaused(body.data.pause.paused);
      setMsg(body.data.pause.paused ? 'Agent paused.' : 'Agent resumed.');
    } catch (e) {
      setMsg(`Failed to update pause state: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const maxDay = Math.max(1, ...initial.activity.daily7d.map((d) => d.count));

  return (
    <div data-testid="v1-agent-overview" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Kill switch */}
      <section style={{ border: '1px solid #ccc', padding: 12, background: paused ? '#fff8e1' : '#fafafa', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <strong>Status control:</strong>{' '}
          {paused ? 'Agent is paused — public callers receive the pause message.' : 'Agent is live.'}
          {msg && <span style={{ marginLeft: 10, fontSize: 12, color: '#333' }}>{msg}</span>}
        </div>
        <button
          type="button"
          data-testid="v1-pause-toggle"
          disabled={busy}
          onClick={() => { void togglePause(); }}
          style={{ padding: '6px 12px', fontSize: 13, cursor: 'pointer' }}
        >
          {busy ? 'Saving...' : paused ? 'Resume agent' : 'Pause agent'}
        </button>
      </section>

      {/* Alerts */}
      {initial.alerts.length > 0 && (
        <section data-testid="v1-overview-alerts" style={{ border: '1px solid #d9534f', background: '#fdf2f2', padding: 12 }}>
          <h2 style={{ fontSize: 14, margin: '0 0 6px 0', color: '#a00' }}>Alerts</h2>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
            {initial.alerts.map((a, i) => <li key={i}>{a}</li>)}
          </ul>
        </section>
      )}

      {/* 3-column summary */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12 }}>
        <section style={{ border: '1px solid #ddd', padding: 12 }}>
          <h2 style={{ fontSize: 14, margin: '0 0 8px 0' }}>Health</h2>
          <dl style={{ margin: 0, fontSize: 13, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 12px' }}>
            <dt style={{ color: '#555' }}>Unit status</dt><dd style={{ margin: 0 }}>{initial.health.status} ({initial.health.reachable ? 'reachable' : 'unreachable'})</dd>
            <dt style={{ color: '#555' }}>Published release</dt><dd style={{ margin: 0 }}>{initial.health.activeReleaseVersion ? `v${initial.health.activeReleaseVersion}` : 'unmanaged'}</dd>
            <dt style={{ color: '#555' }}>Inventory snapshot</dt><dd style={{ margin: 0 }}>{formatAge(initial.health.snapshotAgeMs)}</dd>
          </dl>
        </section>

        <section style={{ border: '1px solid #ddd', padding: 12 }}>
          <h2 style={{ fontSize: 14, margin: '0 0 8px 0' }}>Spend ({initial.spend.timeZone})</h2>
          <dl style={{ margin: 0, fontSize: 13, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 12px' }}>
            <dt style={{ color: '#555' }}>Today</dt><dd style={{ margin: 0 }}>{formatUsd(initial.spend.todayUsd)}</dd>
            <dt style={{ color: '#555' }}>This month</dt>
            <dd style={{ margin: 0 }}>
              {formatUsd(initial.spend.monthUsd)}
              {initial.spend.budgetUsd != null ? ` / ${formatUsd(initial.spend.budgetUsd)}` : ' (no cap)'}
            </dd>
            <dt style={{ color: '#555' }}>Projected month</dt><dd style={{ margin: 0 }}>{formatUsd(initial.spend.projectedMonthUsd)}</dd>
            <dt style={{ color: '#555' }}>Avg / conversation</dt>
            <dd style={{ margin: 0 }}>{initial.spend.avgCostPerConversation != null ? formatUsd(initial.spend.avgCostPerConversation) : 'n/a'}</dd>
          </dl>
          <div style={{ marginTop: 8, fontSize: 12 }}>
            <Link href={spendHref} style={{ color: '#0366d6' }}>Manage budget in Spend &rarr;</Link>
          </div>
        </section>

        <section style={{ border: '1px solid #ddd', padding: 12 }}>
          <h2 style={{ fontSize: 14, margin: '0 0 8px 0' }}>Activity</h2>
          <dl style={{ margin: 0, fontSize: 13, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 12px' }}>
            <dt style={{ color: '#555' }}>Conversations today</dt><dd style={{ margin: 0 }}>{initial.activity.conversationsToday}</dd>
            <dt style={{ color: '#555' }}>Last 7 days</dt><dd style={{ margin: 0 }}>{initial.activity.conversations7d}</dd>
            <dt style={{ color: '#555' }}>Avg response time</dt><dd style={{ margin: 0 }}>{initial.activity.avgResponseMs != null ? `${initial.activity.avgResponseMs} ms` : 'n/a'}</dd>
            <dt style={{ color: '#555' }}>Error rate (7d)</dt><dd style={{ margin: 0 }}>{initial.activity.errorRatePct != null ? `${initial.activity.errorRatePct}%` : 'n/a'}</dd>
          </dl>
          {initial.activity.daily7d.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 4, height: 36, marginTop: 8 }} aria-label="7-day conversation volume">
              {initial.activity.daily7d.map((d) => (
                <div key={d.day} title={`${d.day}: ${d.count}`} style={{ flex: 1, background: '#555', height: `${Math.max(10, Math.round((d.count / maxDay) * 100))}%` }} />
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Last 5 conversations */}
      <section style={{ border: '1px solid #ddd', padding: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <h2 style={{ fontSize: 14, margin: 0 }}>Last 5 conversations</h2>
          {tracesEnabled && (
            <Link href={`/agents/${encodeURIComponent(unit)}/monitor`} style={{ fontSize: 12, color: '#0366d6' }}>
              Open Monitor &rarr;
            </Link>
          )}
        </div>
        {initial.recentConversations.length === 0 ? (
          <p style={{ fontSize: 13, color: '#555', margin: 0 }}>No conversations recorded yet.</p>
        ) : (
          <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left', borderBottom: '1px solid #ccc' }}>
                <th style={{ padding: '4px 8px 4px 0' }}>Title</th>
                <th style={{ padding: '4px 8px' }}>Messages</th>
                <th style={{ padding: '4px 8px' }}>Last activity</th>
                <th style={{ padding: '4px 0' }}>Monitor</th>
              </tr>
            </thead>
            <tbody>
              {initial.recentConversations.map((c) => (
                <tr key={c.id} style={{ borderBottom: '1px solid #eee' }}>
                  <td style={{ padding: '4px 8px 4px 0' }}>
                    {c.title || '(untitled)'}
                    {c.flagged && <span style={{ marginLeft: 6, color: '#a00', fontSize: 11 }}>[flagged]</span>}
                  </td>
                  <td style={{ padding: '4px 8px' }}>{c.messageCount}</td>
                  <td style={{ padding: '4px 8px', color: '#555' }}>{c.lastMessageAt ? new Date(c.lastMessageAt).toLocaleString() : 'n/a'}</td>
                  <td style={{ padding: '4px 0' }}>
                    {tracesEnabled ? (
                      <Link href={`/agents/${encodeURIComponent(unit)}/monitor?conversation=${encodeURIComponent(c.id)}`} style={{ color: '#0366d6' }}>
                        Inspect
                      </Link>
                    ) : (
                      <span style={{ color: '#999' }}>Monitor off</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
