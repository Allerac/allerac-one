'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ServerMonitorSummary } from '@/app/lib/v1-system-apps';

/**
 * Compact V1 Server monitor header shown above the existing Monitor logs (/logs)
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

  if (!data) return null;

  return (
    <section
      data-testid="v1-server-monitor-summary"
      style={{
        padding: '6px 12px',
        fontFamily: 'Arial, sans-serif',
        fontSize: 12,
        background: '#f3f4f6',
        borderBottom: '1px solid #d1d5db',
        display: 'flex',
        gap: 16,
        flexWrap: 'wrap',
        alignItems: 'center',
      }}
    >
      <strong>Server monitor:</strong>
      {data.services.map((s) => (
        <span key={s.name}>
          <span style={{ color: s.ok ? '#15803d' : '#b91c1c', fontWeight: 'bold' }}>●</span> {s.name} ({s.detail})
        </span>
      ))}
      <span>
        CPU: {data.resources.cpuCores} cores (load {data.resources.load1m}) · RAM: {data.resources.memoryUsedPct}% of {data.resources.memoryTotalGb} GB
      </span>
      {data.maintenance.length > 0 && (
        <span>
          Jobs: {data.maintenance.map((j) => `${j.name}=${j.lastStatus ?? 'never'}`).join(', ')}
        </span>
      )}
    </section>
  );
}
