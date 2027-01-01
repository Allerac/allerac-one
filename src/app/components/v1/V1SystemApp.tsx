'use client';

import { useCallback, useEffect, useState } from 'react';
import SystemTab from '@/app/components/system/SystemTab';
import type { SystemOverview } from '@/app/lib/v1-system-apps';
import {
  V1AppHeader,
  V1Badge,
  V1Card,
  V1Notice,
} from './v1-ui';

export default function V1SystemApp({ userId }: { userId: string }) {
  const [data, setData] = useState<SystemOverview | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await fetch('/api/v1/system-apps/system', { cache: 'no-store' });
    if (!res.ok) { setError(`Could not load system overview (${res.status}).`); return; }
    setData((await res.json()).data.system);
  }, []);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  return (
    <div data-testid="v1-app-system-page" className="v1-page">
      <V1AppHeader
        title="System"
        subtitle="Server, administrators, retention and backups"
      />

      <main className="v1-main">
        {error && <V1Notice tone="bad" role="alert">{error}</V1Notice>}

        {data && (
          <div
            data-testid="v1-system-overview"
            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14 }}
          >
            <V1Card title="Server">
              <dl className="v1-kv">
                <dt>Server</dt><dd>{data.serverName ?? 'n/a'}</dd>
                <dt>Base URL</dt><dd>{data.baseUrl ?? 'n/a'}</dd>
                <dt>Time zone</dt><dd>{data.timeZone}</dd>
              </dl>
            </V1Card>

            <V1Card title="Conversation retention">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 18, fontWeight: 'bold' }}>{data.retentionDays} days</span>
                <V1Badge tone={data.purgeEnabled ? 'ok' : 'neutral'}>
                  {data.purgeEnabled ? 'purge enabled' : 'purge flag off'}
                </V1Badge>
              </div>
              {data.lastPurgeAt && (
                <div className="v1-xs v1-muted" style={{ marginTop: 6 }}>
                  Last run {data.lastPurgeAt.slice(0, 19).replace('T', ' ')} ({data.lastPurgeStatus})
                </div>
              )}
            </V1Card>

            <V1Card title="Preferences">
              <div className="v1-small v1-muted">
                Retro theme default pending final theme decision.
                <br />
                Alerts go to the taskbar bell (and Telegram where configured).
              </div>
            </V1Card>
          </div>
        )}

        {data && (
          <V1Card title="Administrators">
            <table data-testid="v1-system-admins" className="v1-table">
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Name</th>
                  <th>Last access</th>
                </tr>
              </thead>
              <tbody>
                {data.admins.map((a) => (
                  <tr key={a.id}>
                    <td style={{ fontWeight: 500 }}>{a.email}</td>
                    <td>{a.name ?? ''}</td>
                    <td className="v1-muted">
                      {a.lastAccessAt ? a.lastAccessAt.slice(0, 19).replace('T', ' ') : 'never'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </V1Card>
        )}

        <V1Card
          title="System info, updates & backups"
          badge={<V1Badge tone="neutral">unchanged</V1Badge>}
        >
          <SystemTab isDarkMode={false} userId={userId} />
        </V1Card>
      </main>
    </div>
  );
}
