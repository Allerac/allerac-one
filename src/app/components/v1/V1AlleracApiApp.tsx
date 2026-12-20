'use client';

import { useCallback, useEffect, useState } from 'react';
import ControlApiAccessTab from '@/app/components/system/ControlApiAccessTab';
import type { AuditLogRow } from '@/app/lib/v1-system-apps';
import {
  V1AppHeader,
  V1Badge,
  V1Card,
  V1EmptyState,
  V1Notice,
} from './v1-ui';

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
    <div data-testid="v1-app-allerac-api-page" className="v1-page">
      <V1AppHeader
        title="Allerac API"
        subtitle="Control-plane access for managing and reading the server by API"
      />

      <main className="v1-main">
        {error && <V1Notice tone="bad" role="alert">{error}</V1Notice>}

        <div className="v1-row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <V1Card
            title="Admin API keys"
            badge={<V1Badge tone="neutral">Read-only in V1</V1Badge>}
            className="v1-grow"
            style={{ minWidth: 380 }}
          >
            <p className="v1-xs v1-muted" style={{ margin: '0 0 12px' }}>
              Control-plane access, separate from each agent&apos;s public API keys. External control-plane access is read-only (status, spend, metrics, conversations); write actions require API review.
            </p>
            <ControlApiAccessTab isDarkMode={false} hideHeader inlineConfirm />
          </V1Card>

          <div className="v1-col" style={{ width: 420, flex: '0 0 auto', maxWidth: '100%' }}>
            <V1Card title="Exposed resources">
              <div style={{ overflowX: 'auto' }}>
                <table data-testid="v1-allerac-api-resources" className="v1-table">
                  <thead>
                    <tr>
                      <th>Endpoint</th>
                      <th>Access</th>
                    </tr>
                  </thead>
                  <tbody>
                    {RESOURCES.map(([ep, desc, scope]) => (
                      <tr key={ep}>
                        <td>
                          <div><code className="v1-code">{ep}</code></div>
                          <div className="v1-xs v1-muted">{desc}</div>
                        </td>
                        <td className="v1-xs">{scope}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </V1Card>

            <V1Card title="Audit log">
              {audit.length === 0 ? (
                <div data-testid="v1-allerac-api-audit">
                  <V1EmptyState title="No control-plane audit entries yet." />
                </div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table data-testid="v1-allerac-api-audit" className="v1-table">
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Scope</th>
                        <th>Operation</th>
                        <th>Outcome</th>
                        <th className="v1-num">HTTP</th>
                      </tr>
                    </thead>
                    <tbody>
                      {audit.map((r) => (
                        <tr key={r.id}>
                          <td className="v1-muted">{r.at ? r.at.slice(0, 19).replace('T', ' ') : ''}</td>
                          <td>{r.scope}</td>
                          <td>
                            <div>{r.operation}</div>
                            {r.target && <div className="v1-xs v1-muted">{r.target}</div>}
                          </td>
                          <td>{r.outcome}</td>
                          <td className="v1-num">{r.httpStatus ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </V1Card>
          </div>
        </div>
      </main>
    </div>
  );
}
