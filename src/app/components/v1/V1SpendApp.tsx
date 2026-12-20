'use client';

import { useCallback, useEffect, useState } from 'react';
import type { SpendDrilldown, SpendSummary } from '@/app/lib/v1-system-apps';

const btn: React.CSSProperties = { fontSize: 12, padding: '2px 8px', marginRight: 6 };
const cell: React.CSSProperties = { padding: '4px 8px', borderBottom: '1px solid #ddd', textAlign: 'left' };
const usd = (n: number) => `$${n.toFixed(4)}`;

export default function V1SpendApp() {
  const [data, setData] = useState<SpendSummary | null>(null);
  const [drilldown, setDrilldown] = useState<SpendDrilldown | null>(null);
  const [budgets, setBudgets] = useState<Record<string, string>>({});
  const [status, setStatus] = useState('');
  const [provider, setProvider] = useState('anthropic');
  const [recorded, setRecorded] = useState('0');
  const [billed, setBilled] = useState('0');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    const res = await fetch('/api/v1/system-apps/spend', { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not load spend (${res.status}).`); return; }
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
      setStatus('Budget must be a non-negative number or blank.');
      return;
    }
    const res = await fetch('/api/v1/system-apps/spend/budgets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domainSlug, monthlySpendUsd }),
    });
    if (!res.ok) { setStatus(`Could not save budget (${res.status}).`); return; }
    setData((await res.json()).data.spend);
    setStatus(`Saved monthly budget for ${domainSlug}.`);
  };

  const openDrilldown = async (domainSlug: string) => {
    const res = await fetch(`/api/v1/system-apps/spend?domain=${encodeURIComponent(domainSlug)}`, { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not load drilldown (${res.status}).`); return; }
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
    if (!res.ok) { setStatus(`Could not record reconciliation (${res.status}).`); return; }
    setNote('');
    setStatus('Reconciliation adjustment recorded.');
    await load();
  };

  const maxDay = Math.max(0.0001, ...(data?.daily.map((d) => d.usd) ?? [0]));

  return (
    <main data-testid="v1-app-spend-page" style={{ padding: 16, fontFamily: 'Arial, sans-serif', fontSize: 13, overflowY: 'auto', flex: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', maxWidth: 1000 }}>
        <h1 style={{ fontSize: 18, margin: 0 }}>Spend</h1>
        {data && (
          <a data-testid="v1-spend-export" href={`/api/v1/system-apps/spend/export?month=${encodeURIComponent(data.month)}`} style={{ fontSize: 12 }}>
            Export CSV ({data.month})
          </a>
        )}
      </div>
      {data && (
        <p data-testid="v1-spend-summary" style={{ fontSize: 13, margin: '8px 0 14px' }}>
          <strong>Today:</strong> {usd(data.todayUsd)} · <strong>Month ({data.month}):</strong> {usd(data.monthUsd)} ·{' '}
          <strong>Projection:</strong> {usd(data.projectedMonthUsd)} · <strong>Time zone:</strong> {data.timeZone}
          {data.unpricedCalls > 0 ? ` · Unpriced calls: ${data.unpricedCalls}` : ''}
        </p>
      )}
      <p style={{ fontSize: 12, color: '#555', marginTop: 0 }}>
        When an agent reaches its monthly limit, public answers fall back to the shared local Ollama model; admins are alerted at 80% and on fallback.
      </p>

      <h2 style={{ fontSize: 15, marginTop: 16 }}>Daily spend</h2>
      <div data-testid="v1-spend-daily" style={{ maxWidth: 1000, fontSize: 12 }}>
        {data && data.daily.length === 0 && <p>No spend recorded this month.</p>}
        {(data?.daily ?? []).map((d) => (
          <div key={d.day} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 3 }}>
            <span style={{ width: 90 }}>{d.day}</span>
            <div style={{ flex: 1, background: '#eee', height: 10 }}>
              <div style={{ width: `${Math.min(100, (d.usd / maxDay) * 100)}%`, background: '#3b82f6', height: '100%' }} />
            </div>
            <span style={{ width: 80, textAlign: 'right' }}>{usd(d.usd)}</span>
            <span style={{ width: 70, color: '#555' }}>{d.calls} calls</span>
          </div>
        ))}
      </div>

      <h2 style={{ fontSize: 15, marginTop: 18 }}>Per agent &amp; monthly budgets</h2>
      <table data-testid="v1-spend-agents" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%', maxWidth: 1000 }}>
        <thead>
          <tr>
            <th style={cell}>Agent</th>
            <th style={cell}>Today</th>
            <th style={cell}>Month</th>
            <th style={cell}>Projection</th>
            <th style={cell}>Monthly budget (USD)</th>
            <th style={cell}>% used</th>
            <th style={cell}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {(data?.agents ?? []).map((a) => (
            <tr key={a.domainSlug}>
              <td style={cell}>{a.domainSlug}</td>
              <td style={cell}>{usd(a.todayUsd)}</td>
              <td style={cell}>{usd(a.monthUsd)}</td>
              <td style={cell}>{usd(a.projectedMonthUsd)}</td>
              <td style={cell}>
                <input
                  aria-label={`Budget for ${a.domainSlug}`}
                  value={budgets[a.domainSlug] ?? ''}
                  onChange={(e) => setBudgets((prev) => ({ ...prev, [a.domainSlug]: e.target.value }))}
                  placeholder="none"
                  style={{ width: 80, fontSize: 12, marginRight: 6 }}
                />
                <button type="button" style={btn} onClick={() => void saveBudget(a.domainSlug)}>Save</button>
              </td>
              <td style={cell}>{a.percentUsed == null ? '—' : `${a.percentUsed}%`}</td>
              <td style={cell}><button type="button" style={btn} onClick={() => void openDrilldown(a.domainSlug)}>Drill down</button></td>
            </tr>
          ))}
        </tbody>
      </table>

      {drilldown && (
        <section data-testid="v1-spend-drilldown" style={{ marginTop: 16, padding: 10, border: '1px solid #bbb', maxWidth: 1000, fontSize: 12 }}>
          <strong>Drilldown: {drilldown.domainSlug}</strong>
          <div style={{ display: 'flex', gap: 24, marginTop: 8, flexWrap: 'wrap' }}>
            <div>
              <strong>By model</strong>
              <ul>{drilldown.byModel.map((m) => <li key={`${m.provider}:${m.model}`}>{m.model} ({m.provider}): {usd(m.usd)} ({m.calls} calls)</li>)}</ul>
            </div>
            <div>
              <strong>By API key</strong>
              <ul>{drilldown.byApiKey.map((k) => <li key={k.apiKeyId ?? 'none'}>{k.keyName}: {usd(k.usd)} ({k.calls} calls)</li>)}</ul>
            </div>
          </div>
        </section>
      )}

      <h2 style={{ fontSize: 15, marginTop: 20 }}>Reconciliation (recorded vs billed)</h2>
      <p style={{ fontSize: 12, color: '#555' }}>
        Recorded spend is never overwritten; reconciliation corrections are stored as separate adjustment rows. Provider admin keys live only on the host, never in the app or database.
      </p>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
        <select aria-label="Reconciliation provider" value={provider} onChange={(e) => setProvider(e.target.value)} style={{ fontSize: 12 }}>
          <option value="anthropic">Anthropic</option>
          <option value="openai">OpenAI</option>
        </select>
        <input aria-label="Recorded USD" value={recorded} onChange={(e) => setRecorded(e.target.value)} placeholder="Recorded USD" style={{ width: 90, fontSize: 12 }} />
        <input aria-label="Billed USD" value={billed} onChange={(e) => setBilled(e.target.value)} placeholder="Billed USD" style={{ width: 90, fontSize: 12 }} />
        <input aria-label="Reconciliation note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" style={{ width: 200, fontSize: 12 }} />
        <button type="button" style={btn} onClick={() => void addReconciliation()}>Record adjustment</button>
      </div>
      <table data-testid="v1-spend-reconciliation" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%', maxWidth: 1000 }}>
        <thead><tr><th style={cell}>Provider</th><th style={cell}>Recorded</th><th style={cell}>Billed</th><th style={cell}>Adjustment</th><th style={cell}>Note</th></tr></thead>
        <tbody>
          {(data?.reconciliation ?? []).length === 0 && <tr><td style={cell} colSpan={5}>No reconciliation adjustments for this month.</td></tr>}
          {(data?.reconciliation ?? []).map((r) => (
            <tr key={r.id}>
              <td style={cell}>{r.provider}</td>
              <td style={cell}>{usd(r.recordedUsd)}</td>
              <td style={cell}>{usd(r.billedUsd)}</td>
              <td style={cell}>{usd(r.adjustmentUsd)}</td>
              <td style={cell}>{r.note ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {status && <p data-testid="v1-spend-status" style={{ fontSize: 12, marginTop: 10 }}>{status}</p>}
    </main>
  );
}
