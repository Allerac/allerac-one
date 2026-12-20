'use client';

import { useCallback, useEffect, useState } from 'react';
import SystemTab from '@/app/components/system/SystemTab';
import type { SystemOverview } from '@/app/lib/v1-system-apps';

const cell: React.CSSProperties = { padding: '4px 8px', borderBottom: '1px solid #ddd', textAlign: 'left' };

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
    <main data-testid="v1-app-system-page" style={{ padding: 16, fontFamily: 'Arial, sans-serif', fontSize: 13, overflowY: 'auto', flex: 1, minHeight: 0 }}>
      <h1 style={{ fontSize: 18, margin: '0 0 12px' }}>System</h1>
      {error && <p>{error}</p>}
      {data && (
        <section data-testid="v1-system-overview" style={{ marginBottom: 18, padding: 10, border: '1px solid #ccc', maxWidth: 960, fontSize: 12 }}>
          <div><strong>Server:</strong> {data.serverName ?? 'n/a'} · <strong>Base URL:</strong> {data.baseUrl ?? 'n/a'} · <strong>Time zone:</strong> {data.timeZone}</div>
          <div style={{ marginTop: 4 }}>
            <strong>Conversation retention:</strong> {data.retentionDays} days ({data.purgeEnabled ? 'purge enabled' : 'purge flag off'}
            {data.lastPurgeAt ? `, last run ${data.lastPurgeAt.slice(0, 19).replace('T', ' ')} (${data.lastPurgeStatus})` : ''})
          </div>
          <div style={{ marginTop: 4, color: '#555' }}>
            Preferences: retro theme default pending final theme decision; alerts go to the taskbar bell (and Telegram where configured).
          </div>
          <h2 style={{ fontSize: 14, margin: '12px 0 6px' }}>Administrators</h2>
          <table data-testid="v1-system-admins" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%' }}>
            <thead><tr><th style={cell}>Email</th><th style={cell}>Name</th><th style={cell}>Last access</th></tr></thead>
            <tbody>
              {data.admins.map((a) => (
                <tr key={a.id}>
                  <td style={cell}>{a.email}</td>
                  <td style={cell}>{a.name ?? ''}</td>
                  <td style={cell}>{a.lastAccessAt ? a.lastAccessAt.slice(0, 19).replace('T', ' ') : 'never'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <h2 style={{ fontSize: 15, margin: '16px 0 8px' }}>System info, updates &amp; backups</h2>
      <div style={{ maxWidth: 960 }}>
        <SystemTab isDarkMode={false} userId={userId} />
      </div>
    </main>
  );
}
