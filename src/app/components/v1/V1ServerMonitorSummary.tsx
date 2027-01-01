'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ServerMonitorSummary } from '@/app/lib/v1-system-apps';
import { V1AppHeader, V1Badge } from './v1-ui';

/**
 * V1 Server monitor header & status cards shown above the existing Monitor logs (/logs)
 * only when ALLERAC_V1_UI_ENABLED and ALLERAC_V1_SYSTEM_APPS_ENABLED are both
 * "true". Leaves LogsClient and its SSE stream completely untouched.
 */
export default function V1ServerMonitorSummary() {
  const [data, setData] = useState<ServerMonitorSummary | null>(null);

  const load = useCallback(async () => {
    const res = await fetch('/api/v1/system-apps/server-monitor', { cache: 'no-store' });
    if (!res.ok) return;
    setData((await res.json()).data.monitor);
  }, []);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  return (
    <div style={{ flex: 'none', background: '#f6f6f8', borderBottom: '1px solid #d9d9de', fontFamily: 'Arial, Helvetica, sans-serif' }}>
      <V1AppHeader
        title="Server monitor"
        subtitle="Units, shared services, resources and system logs"
      />
      {data && (
        <section
          data-testid="v1-server-monitor-summary"
          style={{
            padding: '10px 24px',
            display: 'flex',
            gap: 12,
            flexWrap: 'wrap',
            alignItems: 'stretch',
            maxWidth: 1440,
            margin: '0 auto',
          }}
        >
          {data.services.map((s) => (
            <div key={s.name} className="v1-kpi" style={{ flex: '1 1 180px' }}>
              <div className="v1-kpi-label">{s.name}</div>
              <div style={{ marginTop: 6 }}>
                <V1Badge tone={s.ok ? 'ok' : 'bad'}>{s.detail}</V1Badge>
              </div>
            </div>
          ))}

          <div className="v1-kpi" style={{ flex: '1 1 160px' }}>
            <div className="v1-kpi-label">CPU</div>
            <div style={{ marginTop: 4, fontSize: 13 }}>
              <strong>{data.resources.cpuCores} cores</strong>{' '}
              <span className="v1-xs v1-muted">load {data.resources.load1m}</span>
            </div>
          </div>

          <div className="v1-kpi" style={{ flex: '1 1 180px' }}>
            <div className="v1-kpi-label">RAM</div>
            <div style={{ marginTop: 4, fontSize: 13 }}>
              <strong>{data.resources.memoryUsedPct}%</strong>{' '}
              <span className="v1-xs v1-muted">of {data.resources.memoryTotalGb} GB</span>
            </div>
            <div className="v1-bar" style={{ marginTop: 6 }}>
              <span className="v1-bar-fill" style={{ width: `${Math.min(100, data.resources.memoryUsedPct)}%` }} />
            </div>
          </div>

          {data.maintenance.length > 0 && (
            <div className="v1-kpi" style={{ flex: '1 1 180px' }}>
              <div className="v1-kpi-label">Jobs</div>
              <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                {data.maintenance.map((j) => (
                  <span key={j.name} className="v1-xs" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <span>{j.name}</span>
                    <V1Badge tone={j.lastStatus === 'ok' ? 'ok' : j.lastStatus ? 'warn' : 'neutral'}>
                      {j.lastStatus ?? 'never'}
                    </V1Badge>
                  </span>
                ))}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
