'use client';

import { useCallback, useEffect, useState } from 'react';
import type { SpendDrilldown, SpendSummary } from '@/app/lib/v1-system-apps';
import {
  V1AppHeader,
  V1Badge,
  V1Button,
  V1Card,
  V1EmptyState,
  V1Kpi,
  V1Notice,
} from './v1-ui';

const usd = (n: number) => `$${n.toFixed(4)}`;

export default function V1SpendApp() {
  const [data, setData] = useState<SpendSummary | null>(null);
  const [drilldown, setDrilldown] = useState<SpendDrilldown | null>(null);
  const [budgets, setBudgets] = useState<Record<string, string>>({});
  const [status, setStatus] = useState('');
  const [statusTone, setStatusTone] = useState<'info' | 'ok' | 'bad'>('info');
  const [provider, setProvider] = useState('anthropic');
  const [recorded, setRecorded] = useState('0');
  const [billed, setBilled] = useState('0');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    const res = await fetch('/api/v1/system-apps/spend', { cache: 'no-store' });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not load spend (${res.status}).`);
      return;
    }
    const spend = (await res.json()).data.spend as SpendSummary;
    setData(spend);
    const next: Record<string, string> = {};
    for (const a of spend.agents) next[a.domainSlug] = a.budgetUsd == null ? '' : String(a.budgetUsd);
    setBudgets(next);
  }, []);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const saveBudget = async (domainSlug: string) => {
    const raw = (budgets[domainSlug] ?? '').trim();
    const monthlySpendUsd = raw === '' ? null : Number(raw);
    if (monthlySpendUsd !== null && (!Number.isFinite(monthlySpendUsd) || monthlySpendUsd < 0)) {
      setStatusTone('bad');
      setStatus('Budget must be a non-negative number or blank.');
      return;
    }
    const res = await fetch('/api/v1/system-apps/spend/budgets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domainSlug, monthlySpendUsd }),
    });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not save budget (${res.status}).`);
      return;
    }
    setData((await res.json()).data.spend);
    setStatusTone('ok');
    setStatus(`Saved monthly budget for ${domainSlug}.`);
  };

  const openDrilldown = async (domainSlug: string) => {
    const res = await fetch(`/api/v1/system-apps/spend?domain=${encodeURIComponent(domainSlug)}`, { cache: 'no-store' });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not load drilldown (${res.status}).`);
      return;
    }
    setDrilldown((await res.json()).data.drilldown);
  };

  const addReconciliation = async () => {
    if (!data) return;
    const res = await fetch('/api/v1/system-apps/spend/reconciliation', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        periodMonth: data.month,
        provider,
        recordedUsd: Number(recorded) || 0,
        billedUsd: Number(billed) || 0,
        note: note.trim() || null,
      }),
    });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not record reconciliation (${res.status}).`);
      return;
    }
    setNote('');
    setStatusTone('ok');
    setStatus('Reconciliation adjustment recorded.');
    await load();
  };

  const maxDay = Math.max(0.0001, ...(data?.daily.map((d) => d.usd) ?? [0]));

  return (
    <div data-testid="v1-app-spend-page" className="v1-page">
      <V1AppHeader
        title="Spend"
        subtitle="Server spend, budgets and reconciliation"
        actions={
          data ? (
            <a
              data-testid="v1-spend-export"
              href={`/api/v1/system-apps/spend/export?month=${encodeURIComponent(data.month)}`}
              className="v1-btn"
            >
              Export CSV ({data.month})
            </a>
          ) : undefined
        }
      />

      <main className="v1-main">
        {data && (
          <div data-testid="v1-spend-summary" className="v1-kpi-row">
            <V1Kpi label="Today" value={usd(data.todayUsd)} />
            <V1Kpi
              label={`Month (${data.month})`}
              value={usd(data.monthUsd)}
              detail={data.unpricedCalls > 0 ? `Unpriced calls: ${data.unpricedCalls}` : undefined}
            />
            <V1Kpi label="Projection to month end" value={usd(data.projectedMonthUsd)} />
            <V1Kpi label="Time zone" value={data.timeZone} detail="Defines 'today' for daily spend" />
          </div>
        )}

        <V1Notice tone="info">
          When an agent reaches its monthly limit, public answers fall back to the shared local Ollama model; admins are alerted at 80% and on fallback.
        </V1Notice>

        {status && (
          <div data-testid="v1-spend-status">
            <V1Notice tone={statusTone} role="status">{status}</V1Notice>
          </div>
        )}

        <div className="v1-row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          {/* Left column: Daily spend + Per agent budgets */}
          <div className="v1-col v1-grow" style={{ minWidth: 380 }}>
            <V1Card title="Daily spend">
              <div data-testid="v1-spend-daily">
                {!data || data.daily.length === 0 ? (
                  <V1EmptyState title="No spend recorded this month." />
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'flex-end',
                        gap: 10,
                        height: 110,
                        borderBottom: '1px solid #d9d9de',
                        padding: '0 8px',
                      }}
                    >
                      {data.daily.map((d) => (
                        <div
                          key={d.day}
                          title={`${d.day}: ${usd(d.usd)} (${d.calls} calls)`}
                          style={{
                            flex: 1,
                            maxWidth: 72,
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            justifyContent: 'flex-end',
                            height: '100%',
                            fontSize: 10,
                            color: '#5b5b66',
                          }}
                        >
                          <span style={{ marginBottom: 2 }}>{usd(d.usd)}</span>
                          <div
                            style={{
                              width: '70%',
                              minHeight: 4,
                              height: `${Math.max(8, Math.round((d.usd / maxDay) * 70))}%`,
                              background: '#4c1d95',
                              borderRadius: '2px 2px 0 0',
                            }}
                          />
                          <span style={{ marginTop: 4 }}>{d.day.slice(5)}</span>
                        </div>
                      ))}
                    </div>
                    <div className="v1-xs v1-muted">
                      {data.daily.map((d) => `${d.day}: ${usd(d.usd)} · ${d.calls} calls`).join('  |  ')}
                    </div>
                  </div>
                )}
              </div>
            </V1Card>

            {data?.units && data.units.length > 0 && (
              <V1Card title="Per Unit (unified server spend)">
                <div style={{ overflowX: 'auto' }}>
                  <table data-testid="v1-spend-units" className="v1-table">
                    <thead>
                      <tr>
                        <th>Unit</th>
                        <th>Source</th>
                        <th className="v1-num">Today</th>
                        <th className="v1-num">Month</th>
                        <th className="v1-num">Projection</th>
                        <th className="v1-num">Budget</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.units.map((u) => (
                        <tr key={u.unit}>
                          <td style={{ fontWeight: 500 }}>
                            {u.unit}{' '}
                            {u.mode === 'private' && <V1Badge tone="neutral">Private</V1Badge>}
                          </td>
                          <td>
                            <V1Badge
                              tone={
                                u.source === 'bridge' || u.source === 'local'
                                  ? 'ok'
                                  : u.source === 'snapshot'
                                    ? 'warn'
                                    : 'bad'
                              }
                            >
                              {u.source === 'bridge'
                                ? 'Live'
                                : u.source === 'local'
                                  ? 'Local'
                                  : u.source === 'snapshot'
                                    ? 'Snapshot'
                                    : 'Unavailable'}
                            </V1Badge>
                          </td>
                          <td className="v1-num">{usd(u.todayUsd)}</td>
                          <td className="v1-num">{usd(u.monthUsd)}</td>
                          <td className="v1-num">{usd(u.projectedMonthUsd)}</td>
                          <td className="v1-num">
                            {u.budgetUsd != null ? usd(u.budgetUsd) : <span className="v1-muted">&mdash;</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </V1Card>
            )}

            <V1Card title="Per agent & monthly budgets">
              <div style={{ overflowX: 'auto' }}>
                <table data-testid="v1-spend-agents" className="v1-table">
                  <thead>
                    <tr>
                      <th>Agent</th>
                      <th className="v1-num">Today</th>
                      <th className="v1-num">Month</th>
                      <th className="v1-num">Projection</th>
                      <th>Monthly budget (USD)</th>
                      <th>% used</th>
                      <th className="v1-num">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data?.agents ?? []).map((a) => (
                      <tr key={a.domainSlug}>
                        <td style={{ fontWeight: 500 }}>{a.domainSlug}</td>
                        <td className="v1-num">{usd(a.todayUsd)}</td>
                        <td className="v1-num">{usd(a.monthUsd)}</td>
                        <td className="v1-num">{usd(a.projectedMonthUsd)}</td>
                        <td>
                          <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                            <input
                              aria-label={`Budget for ${a.domainSlug}`}
                              className="v1-input"
                              value={budgets[a.domainSlug] ?? ''}
                              onChange={(e) => setBudgets((prev) => ({ ...prev, [a.domainSlug]: e.target.value }))}
                              placeholder="none"
                              style={{ width: 76 }}
                            />
                            <V1Button size="sm" onClick={() => void saveBudget(a.domainSlug)}>Save</V1Button>
                          </div>
                        </td>
                        <td>
                          {a.percentUsed == null ? (
                            <span className="v1-muted">&mdash;</span>
                          ) : (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 100 }}>
                              <div className="v1-bar" style={{ flex: 1 }}>
                                <span
                                  className="v1-bar-fill"
                                  style={{
                                    width: `${Math.min(100, a.percentUsed)}%`,
                                    background: a.percentUsed >= 100 ? '#a00' : a.percentUsed >= 80 ? '#d97706' : '#4c1d95',
                                  }}
                                />
                              </div>
                              <span className="v1-xs">{a.percentUsed}%</span>
                            </div>
                          )}
                        </td>
                        <td className="v1-num">
                          <V1Button size="sm" onClick={() => void openDrilldown(a.domainSlug)}>Drill down</V1Button>
                        </td>
                      </tr>
                    ))}
                    {(data?.agents ?? []).length === 0 && (
                      <tr><td colSpan={7} className="v1-muted">No agent spend recorded yet.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </V1Card>

            {drilldown && (
              <div data-testid="v1-spend-drilldown">
                <V1Card
                  title={`Drilldown: ${drilldown.domainSlug}`}
                  actions={<V1Button size="sm" onClick={() => setDrilldown(null)}>Close</V1Button>}
                >
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 16 }}>
                    <div>
                      <h3>By model</h3>
                      <ul style={{ margin: 0, paddingLeft: 18 }} className="v1-small">
                        {drilldown.byModel.map((m) => (
                          <li key={`${m.provider}:${m.model}`}>
                            <strong>{m.model}</strong> ({m.provider}): {usd(m.usd)} ({m.calls} calls)
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <h3>By API key</h3>
                      <ul style={{ margin: 0, paddingLeft: 18 }} className="v1-small">
                        {drilldown.byApiKey.map((k) => (
                          <li key={k.apiKeyId ?? 'none'}>
                            <strong>{k.keyName}</strong>: {usd(k.usd)} ({k.calls} calls)
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </V1Card>
              </div>
            )}
          </div>

          {/* Right column: Reconciliation */}
          <V1Card
            title="Reconciliation"
            subtitle="recorded vs billed"
            style={{ width: 360, flex: '0 0 auto', maxWidth: '100%' }}
          >
            <p className="v1-xs v1-muted" style={{ margin: '0 0 10px' }}>
              Recorded spend is never overwritten; corrections are stored as separate adjustment rows. Provider admin keys live only on the host.
            </p>
            <div className="v1-col" style={{ gap: 8, marginBottom: 12 }}>
              <div className="v1-field">
                <label className="v1-label" htmlFor="v1-rec-provider">Provider</label>
                <select
                  id="v1-rec-provider"
                  aria-label="Reconciliation provider"
                  className="v1-select"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                >
                  <option value="anthropic">Anthropic</option>
                  <option value="openai">OpenAI</option>
                </select>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8 }}>
                <div className="v1-field" style={{ minWidth: 0 }}>
                  <label className="v1-label" htmlFor="v1-rec-recorded">Recorded (USD)</label>
                  <input
                    id="v1-rec-recorded"
                    aria-label="Recorded USD"
                    className="v1-input"
                    style={{ width: '100%', minWidth: 0, boxSizing: 'border-box' }}
                    value={recorded}
                    onChange={(e) => setRecorded(e.target.value)}
                    placeholder="0.00"
                  />
                </div>
                <div className="v1-field" style={{ minWidth: 0 }}>
                  <label className="v1-label" htmlFor="v1-rec-billed">Billed (USD)</label>
                  <input
                    id="v1-rec-billed"
                    aria-label="Billed USD"
                    className="v1-input"
                    style={{ width: '100%', minWidth: 0, boxSizing: 'border-box' }}
                    value={billed}
                    onChange={(e) => setBilled(e.target.value)}
                    placeholder="0.00"
                  />
                </div>
              </div>
              <div className="v1-field">
                <label className="v1-label" htmlFor="v1-rec-note">Note (optional)</label>
                <input
                  id="v1-rec-note"
                  aria-label="Reconciliation note"
                  className="v1-input"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Optional note"
                />
              </div>
              <div>
                <V1Button onClick={() => void addReconciliation()}>Record adjustment</V1Button>
              </div>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table data-testid="v1-spend-reconciliation" className="v1-table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th className="v1-num">Recorded</th>
                    <th className="v1-num">Billed</th>
                    <th className="v1-num">Adj.</th>
                  </tr>
                </thead>
                <tbody>
                  {(data?.reconciliation ?? []).length === 0 && (
                    <tr><td colSpan={4} className="v1-muted">No reconciliation adjustments for this month.</td></tr>
                  )}
                  {(data?.reconciliation ?? []).map((r) => (
                    <tr key={r.id}>
                      <td>
                        <div>{r.provider}</div>
                        {r.note && <div className="v1-xs v1-muted">{r.note}</div>}
                      </td>
                      <td className="v1-num">{usd(r.recordedUsd)}</td>
                      <td className="v1-num">{usd(r.billedUsd)}</td>
                      <td className="v1-num">{usd(r.adjustmentUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </V1Card>
        </div>
      </main>
    </div>
  );
}
