'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ModelsOverview } from '@/app/lib/v1-system-apps';
import {
  V1AppHeader,
  V1Badge,
  V1Card,
  V1EmptyState,
  V1Notice,
} from './v1-ui';

export default function V1ModelsApp() {
  const [data, setData] = useState<ModelsOverview | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [providerFilter, setProviderFilter] = useState('all');

  const load = useCallback(async () => {
    const res = await fetch('/api/v1/system-apps/models', { cache: 'no-store' });
    if (!res.ok) { setError(`Could not load models (${res.status}).`); return; }
    setData((await res.json()).data.models);
  }, []);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const providerOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of data?.models ?? []) set.add(m.provider);
    return [...set].sort();
  }, [data]);

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.models ?? []).filter((m) => {
      if (providerFilter !== 'all' && m.provider !== providerFilter) return false;
      if (q && !(`${m.name} ${m.id} ${m.provider} ${m.category}`.toLowerCase().includes(q))) return false;
      return true;
    });
  }, [data, search, providerFilter]);

  return (
    <div data-testid="v1-app-models-page" className="v1-page">
      <V1AppHeader
        title="Models"
        subtitle="Providers, fallback model and allowed models"
        actions={
          <a href="/benchmark" className="v1-btn">Open Model Benchmark</a>
        }
      />

      <main className="v1-main">
        {error && <V1Notice tone="bad" role="alert">{error}</V1Notice>}

        <div className="v1-row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <V1Card title="Providers" className="v1-grow" style={{ minWidth: 360 }}>
            <table data-testid="v1-models-providers" className="v1-table">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {(data?.providers ?? []).map((p) => (
                  <tr key={p.id}>
                    <td style={{ fontWeight: 500 }}>{p.label}</td>
                    <td>
                      <V1Badge tone={p.connected === false ? 'bad' : p.configured ? 'ok' : 'neutral'}>
                        {p.detail || (p.configured ? 'Configured' : 'Not configured')}
                      </V1Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="v1-xs v1-muted" style={{ margin: '10px 0 0' }}>
              Provider keys are held by the server/gateway. A key can be added or replaced but never shown in full again.
            </p>
          </V1Card>

          <div className="v1-col" style={{ width: 380, flex: '0 0 auto', maxWidth: '100%' }}>
            <V1Card title="Server fallback model">
              <div data-testid="v1-models-fallback">
                {data ? (
                  <>
                    <dl className="v1-kv">
                      <dt>Model</dt>
                      <dd><strong>{data.fallback.modelId ?? 'Not configured (ALLERAC_V1_FALLBACK_MODEL)'}</strong></dd>
                      <dt>Ollama</dt>
                      <dd>
                        <V1Badge tone={data.fallback.ollamaConnected ? 'ok' : 'bad'}>
                          {data.fallback.ollamaConnected ? 'Connected' : 'Not reachable'}
                        </V1Badge>
                      </dd>
                      <dt>Model available</dt>
                      <dd>
                        <V1Badge tone={data.fallback.loaded ? 'ok' : 'warn'}>
                          {data.fallback.loaded ? 'Yes' : 'No'}
                        </V1Badge>
                      </dd>
                    </dl>
                    {data.fallback.note && (
                      <div className="v1-xs v1-muted" style={{ marginTop: 10 }}>{data.fallback.note}</div>
                    )}
                  </>
                ) : (
                  <div className="v1-small v1-muted">Loading…</div>
                )}
              </div>
            </V1Card>

            <V1Card title="llmfit recommendations">
              <div data-testid="v1-models-llmfit">
                {data && data.llmfit.recommendations.length > 0 ? (
                  <>
                    {data.llmfit.note && <p className="v1-xs v1-muted" style={{ margin: '0 0 8px' }}>{data.llmfit.note}</p>}
                    <ul style={{ margin: 0, paddingLeft: 18 }} className="v1-small">
                      {data.llmfit.recommendations.map((r) => (
                        <li key={r.model}>
                          <strong>{r.model}</strong>
                          {r.ramGb != null ? ` (${r.ramGb} GB)` : ''}
                          {r.score != null ? ` · score ${r.score}` : ''}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <V1EmptyState title={data?.llmfit.note || 'No host llmfit snapshot found yet.'} />
                )}
              </div>
            </V1Card>
          </div>
        </div>

        <V1Card
          title="Allowed models"
          actions={
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="text"
                aria-label="Filter models"
                className="v1-input"
                placeholder="Filter models..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ width: 200 }}
              />
              <select
                aria-label="Filter by provider"
                className="v1-select"
                value={providerFilter}
                onChange={(e) => setProviderFilter(e.target.value)}
              >
                <option value="all">All providers</option>
                {providerOptions.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </div>
          }
        >
          <div style={{ overflowX: 'auto' }}>
            <table data-testid="v1-models-list" className="v1-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Provider</th>
                  <th>Category</th>
                  <th className="v1-num">Month calls</th>
                  <th className="v1-num">Month spend</th>
                </tr>
              </thead>
              <tbody>
                {filteredModels.map((m) => (
                  <tr key={m.id}>
                    <td>
                      <span style={{ fontWeight: 500 }}>{m.name}</span>{' '}
                      <span className="v1-xs v1-muted">({m.id})</span>
                    </td>
                    <td>{m.provider}</td>
                    <td>{m.category}</td>
                    <td className="v1-num">{m.monthCalls}</td>
                    <td className="v1-num">${m.monthUsd.toFixed(4)}</td>
                  </tr>
                ))}
                {filteredModels.length === 0 && (
                  <tr><td colSpan={5} className="v1-muted">No models match the current filter.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </V1Card>
      </main>
    </div>
  );
}
