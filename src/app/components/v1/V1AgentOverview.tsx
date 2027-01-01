'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { AgentOverviewData } from '@/app/lib/v1-agent-page';
import { formatAge, formatUsd } from './v1-format';
import {
  V1Badge,
  V1Button,
  V1Card,
  V1EmptyState,
  V1Notice,
} from './v1-ui';

interface Props {
  unit: string;
  initial: AgentOverviewData;
  spendHref: string;
  tracesEnabled: boolean;
  /** V2.1 Batch 1 polish: show the privacy notice instead of the public empty state (local private Unit, bridge on). */
  localPrivateMode?: boolean;
}

export default function V1AgentOverview({ unit, initial, spendHref, tracesEnabled, localPrivateMode = false }: Props) {
  const [paused, setPaused] = useState(initial.pause.paused);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const base = `/agents/${encodeURIComponent(unit)}`;
  const isRemotePrivate = Boolean(initial.bridge?.isRemoteUnit && initial.bridge.mode === 'private');
  const showPrivateConversationsNotice = isRemotePrivate || localPrivateMode;
  const isBridgeDisconnected = Boolean(initial.bridge?.isRemoteUnit && initial.bridge.status !== 'connected');
  const writesDisabled = isBridgeDisconnected || isRemotePrivate;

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
    <div data-testid="v1-agent-overview" className="v1-col">
      {/* Status control strip */}
      <div
        className="v1-card"
        style={{
          padding: '10px 16px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 10,
          background: paused ? '#fff8e1' : '#fff',
          borderColor: paused ? '#f0d48a' : undefined,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <V1Badge tone={paused ? 'warn' : 'ok'}>{paused ? 'Paused' : 'Live'}</V1Badge>
          <span className="v1-small">
            {paused
              ? 'Agent is paused — public callers receive the pause message.'
              : 'Public callers get answers from the live version.'}
          </span>
          {msg && <span className="v1-xs v1-muted">{msg}</span>}
        </div>
        <V1Button
          data-testid="v1-pause-toggle"
          disabled={busy || writesDisabled}
          title={
            isBridgeDisconnected
              ? 'Write actions are disabled until this Unit is connected via the Control Plane Bridge'
              : isRemotePrivate
                ? 'Private Units are strictly read-only on the Control Plane Bridge'
                : undefined
          }
          onClick={() => { void togglePause(); }}
        >
          {busy ? 'Saving…' : paused ? 'Resume agent' : 'Pause agent'}
        </V1Button>
      </div>

      {/* Alerts */}
      {initial.alerts.length > 0 && (
        <div data-testid="v1-overview-alerts">
          <V1Notice tone="bad" role="alert">
            <strong>Alerts</strong>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {initial.alerts.map((a, i) => <li key={i}>{a}</li>)}
            </ul>
          </V1Notice>
        </div>
      )}

      {/* 3-column summary */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14 }}>
        <V1Card title="Health">
          <dl className="v1-kv">
            <dt>Unit status</dt>
            <dd style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span>{initial.health.status}</span>
              <V1Badge tone={initial.health.reachable ? 'ok' : 'bad'}>
                {initial.health.reachable ? 'reachable' : 'unreachable'}
              </V1Badge>
            </dd>
            <dt>Published release</dt>
            <dd style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <V1Badge tone={initial.health.activeReleaseVersion ? 'ok' : 'neutral'}>
                {initial.health.activeReleaseVersion ? `v${initial.health.activeReleaseVersion}` : 'unmanaged'}
              </V1Badge>
              {!initial.health.activeReleaseVersion && (
                <span className="v1-xs v1-muted">no managed release yet</span>
              )}
            </dd>
            <dt>Inventory snapshot</dt>
            <dd>{formatAge(initial.health.snapshotAgeMs)}</dd>
            {initial.bridge?.activeMemberCount != null && (
              <>
                <dt>Active members</dt>
                <dd data-testid="v1-overview-active-members">{initial.bridge.activeMemberCount}</dd>
              </>
            )}
          </dl>
        </V1Card>

        <V1Card title="Spend" subtitle={initial.spend.timeZone}>
          <dl className="v1-kv">
            <dt>Today</dt>
            <dd>{formatUsd(initial.spend.todayUsd)}</dd>
            <dt>This month</dt>
            <dd>
              {formatUsd(initial.spend.monthUsd)}
              {initial.spend.budgetUsd != null ? ` / ${formatUsd(initial.spend.budgetUsd)}` : ' (no cap)'}
            </dd>
            <dt>Projected month</dt>
            <dd>{formatUsd(initial.spend.projectedMonthUsd)}</dd>
            <dt>Avg / conversation</dt>
            <dd>{initial.spend.avgCostPerConversation != null ? formatUsd(initial.spend.avgCostPerConversation) : 'n/a'}</dd>
          </dl>
          <div style={{ marginTop: 10 }}>
            <Link href={spendHref} className="v1-link v1-small">Manage budget in Spend &rarr;</Link>
          </div>
        </V1Card>

        <V1Card title="Activity">
          <dl className="v1-kv">
            <dt>Conversations today</dt>
            <dd>{initial.activity.conversationsToday}</dd>
            <dt>Last 7 days</dt>
            <dd>{initial.activity.conversations7d}</dd>
            <dt>Avg response time</dt>
            <dd>{initial.activity.avgResponseMs != null ? `${initial.activity.avgResponseMs} ms` : 'n/a'}</dd>
            <dt>Error rate (7d)</dt>
            <dd>{initial.activity.errorRatePct != null ? `${initial.activity.errorRatePct}%` : 'n/a'}</dd>
          </dl>
          {initial.activity.daily7d.length > 0 && (
            <div
              style={{ display: 'flex', alignItems: 'flex-end', gap: 4, height: 36, marginTop: 10 }}
              aria-label="7-day conversation volume"
            >
              {initial.activity.daily7d.map((d) => (
                <div
                  key={d.day}
                  title={`${d.day}: ${d.count}`}
                  style={{
                    flex: 1,
                    background: '#c9b8ea',
                    borderRadius: '2px 2px 0 0',
                    height: `${Math.max(10, Math.round((d.count / maxDay) * 100))}%`,
                  }}
                />
              ))}
            </div>
          )}
        </V1Card>
      </div>

      {/* Last 5 conversations */}
      <V1Card
        title="Last 5 conversations"
        actions={
          tracesEnabled ? (
            <Link href={`${base}/monitor`} className="v1-link v1-small">
              Open Monitor &rarr;
            </Link>
          ) : undefined
        }
      >
        {showPrivateConversationsNotice ? (
          <div data-testid="v1-overview-private-conversations-notice">
            <V1Notice tone="info">
              <strong>Private Unit:</strong> conversations are private to this Unit and its members. They are never exposed to the Control Plane, so no conversation list is shown here.
            </V1Notice>
          </div>
        ) : initial.recentConversations.length === 0 ? (
          <V1EmptyState
            title="No conversations recorded yet."
            description="Public conversations appear here once the agent's API receives calls."
            actions={
              <>
                <Link href={`${base}/test`} className="v1-btn">Open Test</Link>
                <Link href={`${base}/publish`} className="v1-btn">Check API access in Publish</Link>
              </>
            }
          />
        ) : (
          <div className="v1-mobile-table-scroll">
            <table className="v1-table">
              <thead>
                <tr>
                  <th>Title</th>
                  <th className="v1-num">Messages</th>
                  <th>Last activity</th>
                  <th className="v1-num">Monitor</th>
                </tr>
              </thead>
              <tbody>
                {initial.recentConversations.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <span style={{ fontWeight: 500 }}>{c.title || '(untitled)'}</span>{' '}
                      {c.flagged && <V1Badge tone="warn">Flagged</V1Badge>}
                    </td>
                    <td className="v1-num">{c.messageCount}</td>
                    <td className="v1-muted">
                      {c.lastMessageAt ? new Date(c.lastMessageAt).toLocaleString() : 'n/a'}
                    </td>
                    <td className="v1-num">
                      {tracesEnabled ? (
                        <Link
                          href={`${base}/monitor?conversation=${encodeURIComponent(c.id)}`}
                          className="v1-link"
                        >
                          Inspect
                        </Link>
                      ) : (
                        <span className="v1-muted">Monitor off</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </V1Card>

      {/* Next steps */}
      <V1Card title="Next steps">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
          <div>
            <Link href={`${base}/test`} className="v1-link" style={{ fontWeight: 'bold', fontSize: 13 }}>
              Test
            </Link>
            <div className="v1-xs v1-muted" style={{ marginTop: 2 }}>
              Send a message and inspect the trace.
            </div>
          </div>
          <div>
            <Link href={`${base}/configure`} className="v1-link" style={{ fontWeight: 'bold', fontSize: 13 }}>
              Configure
            </Link>
            <div className="v1-xs v1-muted" style={{ marginTop: 2 }}>
              Edit instructions, tools, model and rules in the draft.
            </div>
          </div>
          <div>
            <Link href={`${base}/publish`} className="v1-link" style={{ fontWeight: 'bold', fontSize: 13 }}>
              Publish
            </Link>
            <div className="v1-xs v1-muted" style={{ marginTop: 2 }}>
              Review the diff, manage API keys, and test public access.
            </div>
          </div>
        </div>
      </V1Card>
    </div>
  );
}
