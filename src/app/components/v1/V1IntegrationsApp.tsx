'use client';

import { useCallback, useEffect, useState } from 'react';
import type { IntegrationItem } from '@/app/lib/v1-system-apps';
import {
  V1AppHeader,
  V1Badge,
  V1Button,
  V1Card,
  V1Notice,
} from './v1-ui';

export default function V1IntegrationsApp() {
  const [items, setItems] = useState<IntegrationItem[]>([]);
  const [status, setStatus] = useState('');
  const [statusTone, setStatusTone] = useState<'info' | 'ok' | 'bad'>('info');

  const load = useCallback(async () => {
    const res = await fetch('/api/v1/system-apps/integrations', { cache: 'no-store' });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not load integrations (${res.status}).`);
      return;
    }
    setItems((await res.json()).data.integrations);
  }, []);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const toggle = async (item: IntegrationItem) => {
    const res = await fetch('/api/v1/system-apps/integrations', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: item.id, enabled: !item.enabled }),
    });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not update ${item.label} (${res.status}).`);
      return;
    }
    setItems((await res.json()).data.integrations);
    setStatusTone('ok');
    setStatus(`${item.label} ${!item.enabled ? 'enabled' : 'disabled'} on this server.`);
  };

  const recommended = items.filter((i) => i.group === 'recommended');
  const optional = items.filter((i) => i.group === 'optional');

  return (
    <div data-testid="v1-app-integrations-page" className="v1-page">
      <V1AppHeader
        title="Integrations"
        subtitle="Recommended and optional integrations"
      />

      <main className="v1-main">
        {status && (
          <div data-testid="v1-integrations-status">
            <V1Notice tone={statusTone} role="status">{status}</V1Notice>
          </div>
        )}

        <V1Card title="Recommended" subtitle="Ready to configure">
          <table data-testid="v1-integrations-recommended" className="v1-table">
            <thead>
              <tr>
                <th>Integration</th>
                <th>Configured</th>
                <th className="v1-num">Connections</th>
              </tr>
            </thead>
            <tbody>
              {recommended.map((i) => (
                <tr key={i.id}>
                  <td style={{ fontWeight: 500 }}>{i.label}</td>
                  <td>
                    <V1Badge tone={i.configured ? 'ok' : 'neutral'}>
                      {i.configured ? 'Configured (masked)' : 'Not configured'}
                    </V1Badge>
                  </td>
                  <td className="v1-num">{i.connections}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </V1Card>

        <V1Card title="Optional" subtitle="off by default">
          <V1Notice tone="warn" className="v1-small" role="note">
            These integrations use a connected personal account. When enabled for a public agent, the public can query that data.
          </V1Notice>
          <div style={{ marginTop: 10, overflowX: 'auto' }}>
            <table data-testid="v1-integrations-optional" className="v1-table">
              <thead>
                <tr>
                  <th>Integration</th>
                  <th>Server enabled</th>
                  <th>Configured</th>
                  <th className="v1-num">Action</th>
                </tr>
              </thead>
              <tbody>
                {optional.map((i) => (
                  <tr key={i.id}>
                    <td style={{ fontWeight: 500 }}>{i.label}</td>
                    <td>
                      <V1Badge tone={i.enabled ? 'ok' : 'neutral'}>
                        {i.enabled ? 'Enabled' : 'Off'}
                      </V1Badge>
                    </td>
                    <td>
                      <V1Badge tone={i.configured ? 'ok' : 'neutral'}>
                        {i.configured ? 'Configured' : 'Not configured'}
                      </V1Badge>
                    </td>
                    <td className="v1-num">
                      <V1Button size="sm" onClick={() => void toggle(i)}>
                        {i.enabled ? 'Disable' : 'Enable'}
                      </V1Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </V1Card>
      </main>
    </div>
  );
}
