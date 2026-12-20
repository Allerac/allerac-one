'use client';

import { useCallback, useEffect, useState } from 'react';
import ControlApiAccessTab from '@/app/components/system/ControlApiAccessTab';
import type { AuditLogRow } from '@/app/lib/v1-system-apps';

const cell: React.CSSProperties = { padding: '4px 8px', borderBottom: '1px solid #ddd', textAlign: 'left' };

const RESOURCES: Array<[string, string, string]> = [
  ['GET /api/v1/unit', 'Unit status, health and profile', 'manage:status'],
  ['GET /api/v1/system-apps/spend', 'Spend summary and per-agent drilldown', 'admin session'],
  ['GET /api/v1/monitor/conversations', 'Conversations and traces', 'admin session'],
  ['GET /api/v1/manage/agents/:domain/releases', 'Agent configuration releases', 'admin session'],
  ['GET /api/v1/manage/agents/:domain/knowledge', 'Agent knowledge sources', 'admin session'],
];

export default function V1AlleracApiApp() {
  const [audit, setAudit] = useState<AuditLogRow[]>([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await fetch('/api/v1/system-apps/allerac-api', { cache: 'no-store' });
    if (!res.ok) { setError(`Could not load audit log (${res.status}).`); return; }
    setAudit((await res.json()).data.auditLog);
  }, []);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  return (
    <main data-testid="v1-app-allerac-api-page" style={{ padding: 16, fontFamily: 'Arial, sans-serif', fontSize: 13, overflowY: 'auto', flex: 1, minHeight: 0 }}>
      <h1 style={{ fontSize: 18, margin: '0 0 8px' }}>Allerac API</h1>
      <p style={{ fontSize: 12, color: '#555', marginTop: 0 }}>
        Control-plane access for managing and reading the server by API. Separate from each agent&apos;s public API keys.
        In V1, external control-plane access is read-only (status, spend, metrics, conversations); write actions require API review.
      </p>

      <h2 style={{ fontSize: 15, marginTop: 16 }}>Admin API keys</h2>
      <div style={{ maxWidth: 960, border: '1px solid #ccc', padding: 12, background: '#fff' }}>
        <ControlApiAccessTab isDarkMode={false} />
      </div>

      <h2 style={{ fontSize: 15, marginTop: 20 }}>Exposed resources</h2>
      <table data-testid="v1-allerac-api-resources" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%', maxWidth: 960 }}>
        <thead><tr><th style={cell}>Endpoint</th><th style={cell}>Description</th><th style={cell}>Access</th></tr></thead>
        <tbody>
          {RESOURCES.map(([ep, desc, scope]) => (
            <tr key={ep}>
              <td style={cell}><code>{ep}</code></td>
              <td style={cell}>{desc}</td>
              <td style={cell}>{scope}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2 style={{ fontSize: 15, marginTop: 20 }}>Audit log</h2>
      {error && <p>{error}</p>}
      <table data-testid="v1-allerac-api-audit" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%', maxWidth: 960 }}>
        <thead><tr><th style={cell}>Time</th><th style={cell}>Scope</th><th style={cell}>Operation</th><th style={cell}>Target</th><th style={cell}>Outcome</th><th style={cell}>HTTP</th></tr></thead>
        <tbody>
          {audit.length === 0 && <tr><td style={cell} colSpan={6}>No control-plane audit entries yet.</td></tr>}
          {audit.map((r) => (
            <tr key={r.id}>
              <td style={cell}>{r.at ? r.at.slice(0, 19).replace('T', ' ') : ''}</td>
              <td style={cell}>{r.scope}</td>
              <td style={cell}>{r.operation}</td>
              <td style={cell}>{r.target ?? ''}</td>
              <td style={cell}>{r.outcome}</td>
              <td style={cell}>{r.httpStatus ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
