'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ModelsOverview } from '@/app/lib/v1-system-apps';

const cell: React.CSSProperties = { padding: '4px 8px', borderBottom: '1px solid #ddd', textAlign: 'left' };

export default function V1ModelsApp() {
  const [data, setData] = useState<ModelsOverview | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await fetch('/api/v1/system-apps/models', { cache: 'no-store' });
    if (!res.ok) { setError(`Could not load models (${res.status}).`); return; }
    setData((await res.json()).data.models);
  }, []);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  return (
    <main data-testid="v1-app-models-page" style={{ padding: 16, fontFamily: 'Arial, sans-serif', fontSize: 13, overflowY: 'auto', flex: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', maxWidth: 960 }}>
        <h1 style={{ fontSize: 18, margin: 0 }}>Models</h1>
        <a href="/benchmark" style={{ fontSize: 12 }}>Open Model Benchmark</a>
      </div>
      {error && <p>{error}</p>}

      <h2 style={{ fontSize: 15, marginTop: 16 }}>Providers</h2>
      <table data-testid="v1-models-providers" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%', maxWidth: 960 }}>
        <thead><tr><th style={cell}>Provider</th><th style={cell}>Configured</th><th style={cell}>Status</th></tr></thead>
        <tbody>
          {(data?.providers ?? []).map((p) => (
            <tr key={p.id}>
              <td style={cell}>{p.label}</td>
              <td style={cell}>{p.configured ? 'Yes' : 'No'}</td>
              <td style={cell}>{p.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2 style={{ fontSize: 15, marginTop: 18 }}>Server fallback model</h2>
      {data && (
        <div data-testid="v1-models-fallback" style={{ fontSize: 12, padding: 8, border: '1px solid #ccc', maxWidth: 960 }}>
          <div><strong>Model:</strong> {data.fallback.modelId ?? 'Not configured (ALLERAC_V1_FALLBACK_MODEL)'}</div>
          <div><strong>Ollama:</strong> {data.fallback.ollamaConnected ? 'Connected' : 'Not reachable'} · <strong>Model available:</strong> {data.fallback.loaded ? 'Yes' : 'No'}</div>
          <div style={{ color: '#555', marginTop: 4 }}>{data.fallback.note}</div>
        </div>
      )}

      <h2 style={{ fontSize: 15, marginTop: 18 }}>llmfit recommendations</h2>
      {data && (
        <div data-testid="v1-models-llmfit" style={{ fontSize: 12 }}>
          <p style={{ color: '#555', margin: '4px 0' }}>{data.llmfit.note}</p>
          {data.llmfit.recommendations.length > 0 && (
            <ul>
              {data.llmfit.recommendations.map((r) => (
                <li key={r.model}>{r.model}{r.ramGb != null ? ` (${r.ramGb} GB)` : ''}{r.score != null ? ` · score ${r.score}` : ''}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <h2 style={{ fontSize: 15, marginTop: 18 }}>Allowed models</h2>
      <table data-testid="v1-models-list" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%', maxWidth: 960 }}>
        <thead><tr><th style={cell}>Model</th><th style={cell}>Provider</th><th style={cell}>Category</th><th style={cell}>Month calls</th><th style={cell}>Month spend</th></tr></thead>
        <tbody>
          {(data?.models ?? []).map((m) => (
            <tr key={m.id}>
              <td style={cell}>{m.name} ({m.id})</td>
              <td style={cell}>{m.provider}</td>
              <td style={cell}>{m.category}</td>
              <td style={cell}>{m.monthCalls}</td>
              <td style={cell}>${m.monthUsd.toFixed(4)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
