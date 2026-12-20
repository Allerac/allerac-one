'use client';

import { useEffect, useRef, useState } from 'react';

interface LogEntry {
  id?: number;
  ts?: string;
  timestamp?: string;
  level: string;
  context?: string;
  message: string;
}

const button: React.CSSProperties = { fontSize: 12, padding: '2px 8px' };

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
    <section data-testid="v1-agent-logs" style={{ border: '1px solid #888', padding: 10 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 8, fontSize: 12 }}>
        <strong>Technical logs: {domain}</strong>
        <span style={{ color: connected ? '#1a6b1a' : '#888' }}>{connected ? '● connected' : '○ disconnected'}</span>
        <label>
          Level:{' '}
          <select value={level} onChange={(e) => setLevel(e.target.value as typeof level)} style={{ fontSize: 12 }}>
            <option value="ALL">All</option>
            <option value="info">Info</option>
            <option value="warn">Warn</option>
            <option value="error">Error</option>
          </select>
        </label>
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter log text..."
          style={{ fontSize: 12, padding: '2px 6px', width: 200 }}
        />
        <label>
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow
        </label>
        <button type="button" style={button} onClick={() => setEntries([])}>Clear</button>
      </div>

      <div
        data-testid="v1-agent-logs-output"
        style={{
          fontFamily: 'monospace',
          fontSize: 11,
          background: '#111',
          color: '#e5e7eb',
          padding: 8,
          height: 360,
          overflowY: 'auto',
          whiteSpace: 'pre-wrap',
        }}
      >
        {filtered.length === 0 ? (
          <div style={{ color: '#9ca3af' }}>No log entries matching &ldquo;{domain}&rdquo; yet. New entries stream in real time.</div>
        ) : (
          filtered.map((e, i) => (
            <div key={`${e.id ?? i}-${i}`} style={{ color: e.level === 'error' ? '#fca5a5' : e.level === 'warn' ? '#fde68a' : '#e5e7eb' }}>
              [{e.ts ?? e.timestamp ?? ''}] [{e.level.toUpperCase()}]{e.context ? ` [${e.context}]` : ''} {e.message}
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>
    </section>
  );
}
