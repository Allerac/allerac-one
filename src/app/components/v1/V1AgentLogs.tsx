'use client';

import { useEffect, useRef, useState } from 'react';
import { V1Badge, V1Button, V1Card, V1Segmented } from './v1-ui';

interface LogEntry {
  id?: number;
  ts?: string;
  timestamp?: string;
  level: string;
  context?: string;
  message: string;
}

/** Per-agent technical logs SSE viewer (reuses logBuffer via /api/v1/monitor/logs). */
export default function V1AgentLogs({ domain }: { domain: string }) {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [level, setLevel] = useState<'ALL' | 'info' | 'warn' | 'error'>('ALL');
  const [search, setSearch] = useState('');
  const [follow, setFollow] = useState(true);
  const [connected, setConnected] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const es = new EventSource(`/api/v1/monitor/logs?domain=${encodeURIComponent(domain)}`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (ev) => {
      try {
        const entry = JSON.parse(ev.data) as LogEntry;
        setEntries((prev) => [...prev.slice(-499), entry]);
      } catch {
        // Ignore malformed SSE lines.
      }
    };
    return () => {
      es.close();
      setConnected(false);
    };
  }, [domain]);

  useEffect(() => {
    if (follow) endRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [entries, follow]);

  const filtered = entries.filter((e) => {
    if (level !== 'ALL' && e.level.toLowerCase() !== level) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      if (!(`${e.context ?? ''} ${e.message}`.toLowerCase().includes(q))) return false;
    }
    return true;
  });

  return (
    <div data-testid="v1-agent-logs" className="v1-col">
      <V1Card
        title="Technical logs"
        badge={<V1Badge tone={connected ? 'ok' : 'neutral'}>{connected ? 'connected' : 'disconnected'}</V1Badge>}
        subtitle={domain}
        actions={
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <V1Segmented
              ariaLabel="Log level filter"
              value={level}
              onChange={setLevel}
              options={[
                { value: 'ALL', label: 'All' },
                { value: 'info', label: 'Info' },
                { value: 'warn', label: 'Warn' },
                { value: 'error', label: 'Error' },
              ]}
            />
            <input
              type="text"
              className="v1-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter log text..."
              style={{ width: 200 }}
            />
            <label className="v1-small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow
            </label>
            <V1Button size="sm" onClick={() => setEntries([])}>Clear</V1Button>
          </div>
        }
      >
        <div
          data-testid="v1-agent-logs-output"
          className="v1-log-box"
          style={{ height: 420 }}
        >
          {filtered.length === 0 ? (
            <div style={{ color: '#9ca3af' }}>
              No log entries matching &ldquo;{domain}&rdquo; yet. New entries stream in real time.
            </div>
          ) : (
            filtered.map((e, i) => (
              <div
                key={`${e.id ?? i}-${i}`}
                style={{
                  color: e.level === 'error' ? '#fca5a5' : e.level === 'warn' ? '#fde68a' : '#e5e7eb',
                }}
              >
                [{e.ts ?? e.timestamp ?? ''}] [{e.level.toUpperCase()}]{e.context ? ` [${e.context}]` : ''} {e.message}
              </div>
            ))
          )}
          <div ref={endRef} />
        </div>
      </V1Card>
    </div>
  );
}
