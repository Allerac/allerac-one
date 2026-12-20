'use client';

import { useCallback, useEffect, useState } from 'react';
import type { IntegrationItem } from '@/app/lib/v1-system-apps';

const cell: React.CSSProperties = { padding: '4px 8px', borderBottom: '1px solid #ddd', textAlign: 'left' };
const btn: React.CSSProperties = { fontSize: 12, padding: '2px 8px' };

export default function V1IntegrationsApp() {
  const [items, setItems] = useState<IntegrationItem[]>([]);
  const [status, setStatus] = useState('');

  const load = useCallback(async () => {
    const res = await fetch('/api/v1/system-apps/integrations', { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not load integrations (${res.status}).`); return; }
    setItems((await res.json()).data.integrations);
  }, []);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const toggle = async (item: IntegrationItem) => {
    const res = await fetch('/api/v1/system-apps/integrations', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: item.id, enabled: !item.enabled }),
    });
    if (!res.ok) { setStatus(`Could not update ${item.label} (${res.status}).`); return; }
    setItems((await res.json()).data.integrations);
    setStatus(`${item.label} ${!item.enabled ? 'enabled' : 'disabled'} on this server.`);
  };

  const recommended = items.filter((i) => i.group === 'recommended');
  const optional = items.filter((i) => i.group === 'optional');

  return (
    <main data-testid="v1-app-integrations-page" style={{ padding: 16, fontFamily: 'Arial, sans-serif', fontSize: 13, overflowY: 'auto', flex: 1, minHeight: 0 }}>
      <h1 style={{ fontSize: 18, margin: '0 0 8px' }}>Integrations</h1>
      <p style={{ fontSize: 12, color: '#555', marginTop: 0 }}>
        Recommended integrations are ready to configure. Optional integrations use personal accounts and are off by default.
      </p>

      <h2 style={{ fontSize: 15, marginTop: 14 }}>Recommended</h2>
      <table data-testid="v1-integrations-recommended" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%', maxWidth: 960 }}>
        <thead><tr><th style={cell}>Integration</th><th style={cell}>Configured</th><th style={cell}>Connections</th></tr></thead>
        <tbody>
          {recommended.map((i) => (
            <tr key={i.id}>
              <td style={cell}>{i.label}</td>
              <td style={cell}>{i.configured ? 'Configured (masked)' : 'Not configured'}</td>
              <td style={cell}>{i.connections}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2 style={{ fontSize: 15, marginTop: 18 }}>Optional (off by default)</h2>
      <table data-testid="v1-integrations-optional" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%', maxWidth: 960 }}>
        <thead><tr><th style={cell}>Integration</th><th style={cell}>Server enabled</th><th style={cell}>Configured</th><th style={cell}>Warning</th><th style={cell}>Action</th></tr></thead>
        <tbody>
          {optional.map((i) => (
            <tr key={i.id}>
              <td style={cell}>{i.label}</td>
              <td style={cell}>{i.enabled ? 'Enabled' : 'Off'}</td>
              <td style={cell}>{i.configured ? 'Yes' : 'No'}</td>
              <td style={{ ...cell, color: '#7c2d12' }}>{i.warning}</td>
              <td style={cell}>
                <button type="button" style={btn} onClick={() => void toggle(i)}>
                  {i.enabled ? 'Disable' : 'Enable'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {status && <p data-testid="v1-integrations-status" style={{ fontSize: 12, marginTop: 10 }}>{status}</p>}
    </main>
  );
}
