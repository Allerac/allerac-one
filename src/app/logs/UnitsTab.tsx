'use client';

/**
 * UNITS tab of the Monitor: the Units on this server, read-only.
 * Data: GET /api/admin/units (admin session, hidden with a 404 unless the
 * feature is enabled). Nothing here changes anything on the host.
 */
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { UnitsApiData, UnitsApiUnit } from '@/app/api/admin/units/route';

const MONO: React.CSSProperties = { fontFamily: '"JetBrains Mono", "Courier New", monospace' };

export const REFRESH_MS = 30_000;
export const STALE_AFTER_MS = 15 * 60 * 1000;

const COLORS = {
  running: '#50fa7b',
  degraded: '#ffb86c',
  stopped: '#6272a4',
  unknown: '#6272a4',
  bad: '#ff5555',
  dim: '#666',
  text: '#b0bec5',
  accent: '#8be9fd',
  spend: '#f1fa8c',
};

const NOT_AVAILABLE: Record<string, string> = {
  not_found: 'No units inventory found on this server. Run scripts/units/units-inventory.sh on the host to create it.',
  unreadable: 'The units inventory exists but cannot be read by the app. Check its permissions (directory 755, file 644).',
  too_large: 'The units inventory file is larger than the app accepts.',
  invalid_json: 'The units inventory is not valid JSON. Run scripts/units/units-inventory.sh again.',
  invalid_schema: 'The units inventory has an unsupported format. Update scripts/units/units-inventory.sh and run it again.',
};

type LoadState =
  | { kind: 'loading' }
  | { kind: 'disabled' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: UnitsApiData; fetchedAt: number };

// ── Formatting helpers ────────────────────────────────────────────────────────

export function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/** null, empty and the collector's literal "unknown" all mean "not known". */
function known(value: string | null | undefined): string | null {
  return value && value !== 'unknown' ? value : null;
}

function shortCommit(value: string | null | undefined): string | null {
  const v = known(value);
  return v && /^[0-9a-f]{12,40}$/i.test(v) ? v.slice(0, 7) : v;
}

export function formatVersion(unit: Pick<UnitsApiUnit, 'version'>): string {
  const release = known(unit.version.release);
  const commit = shortCommit(unit.version.commit);
  if (release && commit) return `${release} · ${commit}`;
  return release ?? commit ?? '—';
}

/** USD with cents, or four decimals below a dollar so small test spend still shows. */
export function formatUsd(usd: number): string {
  if (usd === 0) return '$0.00';
  if (usd < 0.001) return '<$0.001';
  return usd < 1 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

export interface SpendTotals {
  last24hUsd: number;
  monthUsd: number;
  /** Units whose snapshot has spend. */
  reporting: number;
  total: number;
}

/** Sum of the spend of every unit that has it in the snapshot. */
export function spendTotals(units: Pick<UnitsApiUnit, 'spend'>[]): SpendTotals {
  let last24hUsd = 0;
  let monthUsd = 0;
  let reporting = 0;
  for (const unit of units) {
    if (!unit.spend) continue;
    last24hUsd += unit.spend.last24hUsd;
    monthUsd += unit.spend.monthUsd;
    reporting += 1;
  }
  return { last24hUsd, monthUsd, reporting, total: units.length };
}

function formatBackup(backup: UnitsApiUnit['lastBackup']): string {
  if (!backup) return 'none found';
  const date = new Date(backup.at);
  const when = Number.isNaN(date.getTime())
    ? backup.at
    : date.toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${when} (${backup.source})`;
}

const dotStyle = (color: string, hollow: boolean): React.CSSProperties => ({
  display: 'inline-block',
  width: 8,
  height: 8,
  borderRadius: '50%',
  flexShrink: 0,
  background: hollow ? 'transparent' : color,
  border: `1px solid ${color}`,
});

// ── Component ─────────────────────────────────────────────────────────────────

export default function UnitsTab() {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setRefreshing(true);
    try {
      const res = await fetch('/api/admin/units', { cache: 'no-store', credentials: 'same-origin' });
      if (res.status === 404) {
        setState({ kind: 'disabled' });
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!body?.data || !Array.isArray(body.data.units)) throw new Error('unexpected response');
      setState({ kind: 'ready', data: body.data as UnitsApiData, fetchedAt: Date.now() });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'request failed';
      // Keep showing the last good data; only a first load failure is an error state.
      setState(prev => (prev.kind === 'ready' ? prev : { kind: 'error', message }));
    } finally {
      inFlight.current = false;
      setRefreshing(false);
      setNow(Date.now());
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Auto-refresh every 30 s, only while this tab is mounted and the window is visible.
  useEffect(() => {
    const id = setInterval(() => {
      setNow(Date.now());
      if (document.visibilityState !== 'hidden') void load();
    }, REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);

  const toggle = (name: string) => setExpanded(prev => {
    const next = new Set(prev);
    if (next.has(name)) next.delete(name); else next.add(name);
    return next;
  });

  if (state.kind === 'loading') {
    return <Panel><p style={{ color: COLORS.dim }}>Loading units…</p></Panel>;
  }
  if (state.kind === 'disabled') {
    return (
      <Panel>
        <p role="status" style={{ color: COLORS.dim }}>
          Units view is disabled on this server.
        </p>
      </Panel>
    );
  }
  if (state.kind === 'error') {
    return (
      <Panel>
        <p role="alert" style={{ color: COLORS.bad }}>
          Could not load the units ({state.message}).
        </p>
        <button type="button" onClick={() => void load()} style={buttonStyle}>↻ RETRY</button>
      </Panel>
    );
  }

  const { data, fetchedAt } = state;
  const ageMs = data.snapshotAgeMs === null ? null : data.snapshotAgeMs + Math.max(0, now - fetchedAt);
  const stale = ageMs !== null && ageMs > STALE_AFTER_MS;
  const totals = spendTotals(data.units);

  return (
    <Panel>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        <span style={{ color: COLORS.accent, fontWeight: 600, fontSize: 12, letterSpacing: '0.04em' }}>
          UNITS ON THIS SERVER{data.server ? ` · ${data.server}` : ''}
        </span>
        <span
          data-testid="units-snapshot-age"
          data-stale={stale ? 'true' : 'false'}
          style={{ fontSize: 11, color: stale ? COLORS.degraded : COLORS.dim }}
        >
          {ageMs === null ? 'no snapshot' : `${stale ? '⚠ ' : ''}snapshot ${formatAge(ageMs)}`}
        </span>
        <div style={{ flex: 1 }} />
        <button type="button" onClick={() => void load()} disabled={refreshing} style={buttonStyle}>
          {refreshing ? '↻ …' : '↻ REFRESH'}
        </button>
      </div>

      {!data.inventory.available && (
        <p role="status" style={noticeStyle}>
          {NOT_AVAILABLE[data.inventory.reason] ?? 'The units inventory is not available.'}
        </p>
      )}
      {data.inventory.available && data.inventory.droppedUnits > 0 && (
        <p role="status" style={noticeStyle}>
          {data.inventory.droppedUnits} entr{data.inventory.droppedUnits === 1 ? 'y' : 'ies'} in the inventory could not be read and {data.inventory.droppedUnits === 1 ? 'was' : 'were'} skipped.
        </p>
      )}
      {stale && (
        <p role="status" style={noticeStyle}>
          The snapshot is old. Run scripts/units/units-inventory.sh on the host to refresh it.
        </p>
      )}

      {totals.reporting > 0 && (
        <div
          data-testid="units-spend-total"
          style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 18px', alignItems: 'baseline', marginBottom: 12, fontSize: 11 }}
        >
          <span style={{ color: COLORS.dim, letterSpacing: '0.04em' }}>LLM SPEND, ALL UNITS</span>
          <span><span style={{ color: COLORS.spend }}>{formatUsd(totals.monthUsd)}</span> this month</span>
          <span><span style={{ color: COLORS.spend }}>{formatUsd(totals.last24hUsd)}</span> last 24 h</span>
          {totals.reporting < totals.total && (
            <span style={{ color: COLORS.dim }}>({totals.reporting} of {totals.total} units reporting)</span>
          )}
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="block md:table w-full" style={{ borderCollapse: 'collapse', fontSize: 11, textAlign: 'left' }}>
          <thead className="hidden md:table-header-group">
            <tr style={{ color: COLORS.dim, borderBottom: '1px solid #222' }}>
              {['UNIT', 'ROLE', 'PROFILE', 'PORT', 'HOSTNAME', 'STATUS', 'HEALTH', 'LLM SPEND', 'VERSION', 'BRANCH', 'LAST BACKUP'].map(h => (
                <th key={h} className="md:whitespace-nowrap" style={{ padding: '4px 6px', fontWeight: 500 }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="block md:table-row-group space-y-3 md:space-y-0">
            {data.units.map(unit => (
              <UnitRow key={unit.name} unit={unit} open={expanded.has(unit.name)} onToggle={() => toggle(unit.name)} />
            ))}
          </tbody>
        </table>
      </div>

      <p style={{ color: COLORS.dim, fontSize: 10, marginTop: 14 }}>
        Read-only. Click a unit to see its containers and spend by provider. Spend is in USD as each unit
        priced its calls, as of the snapshot. Refreshes every 30 s.
      </p>
    </Panel>
  );
}

// ── Pieces ────────────────────────────────────────────────────────────────────

const buttonStyle: React.CSSProperties = {
  ...MONO,
  background: 'transparent',
  border: '1px solid #333',
  color: COLORS.accent,
  padding: '3px 10px',
  fontSize: 11,
  borderRadius: 3,
  cursor: 'pointer',
};

const noticeStyle: React.CSSProperties = {
  color: COLORS.degraded,
  fontSize: 11,
  border: '1px solid #3a2f1a',
  background: '#1a160d',
  padding: '6px 10px',
  borderRadius: 3,
  margin: '0 0 12px',
};

function Panel({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ ...MONO, flex: 1, overflowY: 'auto', padding: 16, color: COLORS.text, fontSize: 12 }}>
      {children}
    </div>
  );
}

function Cell({ label, children, nowrap = false, minWidth }: { label: string; children: React.ReactNode; nowrap?: boolean; minWidth?: number }) {
  return (
    <td
      className={`block md:table-cell ${nowrap ? 'md:whitespace-nowrap' : ''}`}
      style={{ padding: '4px 6px', verticalAlign: 'top', minWidth }}
    >
      <span className="md:hidden" style={{ color: COLORS.dim, marginRight: 6 }}>{label}</span>
      {children}
    </td>
  );
}

function statusColor(status: UnitsApiUnit['status']): string {
  return COLORS[status] ?? COLORS.unknown;
}

function UnitRow({ unit, open, onToggle }: { unit: UnitsApiUnit; open: boolean; onToggle: () => void }) {
  const color = statusColor(unit.status);
  const c = unit.containers;
  const commit = shortCommit(unit.commit);
  const items = c?.items ?? [];
  return (
    <Fragment>
      <tr
        data-testid={`unit-row-${unit.name}`}
        className="block md:table-row cursor-pointer border border-[#222] rounded-md md:rounded-none md:border-x-0 md:border-t-0"
        style={{ background: open ? '#111' : undefined }}
        onClick={onToggle}
      >
        <Cell label="UNIT" nowrap>
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${unit.name} containers`}
            onClick={(e) => { e.stopPropagation(); onToggle(); }}
            style={{ ...MONO, background: 'transparent', border: 'none', color: COLORS.accent, cursor: 'pointer', padding: 0, fontSize: 11 }}
          >
            {open ? '▾' : '▸'} {unit.name}
          </button>
        </Cell>
        <Cell label="ROLE" nowrap>{unit.role}</Cell>
        <Cell label="PROFILE" nowrap>{unit.profile ?? '—'}</Cell>
        <Cell label="PORT" nowrap>{unit.appPort ?? '—'}</Cell>
        <Cell label="HOSTNAME" nowrap>{unit.hostname ?? '—'}</Cell>
        <Cell label="STATUS" nowrap>
          <span style={{ display: 'inline-flex', flexDirection: 'column' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span aria-hidden style={dotStyle(color, unit.status === 'unknown')} />
              <span data-testid={`unit-status-${unit.name}`} style={{ color }}>{unit.status}</span>
            </span>
            <span
              data-testid={`unit-reach-${unit.name}`}
              style={{ paddingLeft: 14, fontSize: 10, color: unit.reachability === 'online' ? COLORS.running : unit.reachability === 'offline' ? COLORS.bad : COLORS.dim }}
            >
              {unit.reachability}
            </span>
          </span>
        </Cell>
        <Cell label="HEALTH" nowrap>
          {c ? (
            <span>
              {c.running}/{c.total}
              {c.unhealthy > 0 && <span style={{ display: 'block', fontSize: 10, color: COLORS.bad }}>{c.unhealthy} unhealthy</span>}
            </span>
          ) : '—'}
        </Cell>
        <Cell label="LLM SPEND" nowrap>
          {unit.spend ? (
            <span data-testid={`unit-spend-${unit.name}`} style={{ display: 'inline-flex', flexDirection: 'column' }}>
              <span><span style={{ color: COLORS.spend }}>{formatUsd(unit.spend.monthUsd)}</span> month</span>
              <span style={{ fontSize: 10, color: COLORS.dim }}>{formatUsd(unit.spend.last24hUsd)} last 24 h</span>
            </span>
          ) : <span style={{ color: COLORS.dim }}>—</span>}
        </Cell>
        <Cell label="VERSION" minWidth={110}>{formatVersion(unit)}</Cell>
        <Cell label="BRANCH" minWidth={120}>
          {unit.branch ?? '—'}
          {commit && <span style={{ color: COLORS.dim }}> @ {commit}</span>}
        </Cell>
        <Cell label="LAST BACKUP" minWidth={110}>
          <span style={{ color: unit.lastBackup ? COLORS.text : COLORS.dim }}>{formatBackup(unit.lastBackup)}</span>
        </Cell>
      </tr>
      {open && (
        <tr data-testid={`unit-containers-${unit.name}`} className="block md:table-row" style={{ background: '#0b0b0b' }}>
          <td className="block md:table-cell" colSpan={11} style={{ padding: '6px 8px 10px 24px' }}>
            {items.length === 0 ? (
              <span style={{ color: COLORS.dim }}>{c ? 'No containers found.' : 'No container data in the snapshot.'}</span>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexWrap: 'wrap', gap: '4px 18px' }}>
                {items.map(item => (
                  <li key={item.service} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span
                      aria-hidden
                      style={dotStyle(
                        item.state === 'running' && item.health !== 'unhealthy' ? COLORS.running
                          : item.state === 'running' || item.state === 'restarting' ? COLORS.degraded
                          : COLORS.stopped,
                        false,
                      )}
                    />
                    <span>{item.service}</span>
                    <span style={{ color: item.health === 'unhealthy' ? COLORS.bad : COLORS.dim }}>
                      {item.state}{item.health ? ` · ${item.health}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {unit.spend && (
              <div data-testid={`unit-spend-providers-${unit.name}`} style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: '4px 18px' }}>
                <span style={{ color: COLORS.dim }}>LLM spend this month ({unit.spend.monthRequests} calls):</span>
                {unit.spend.providers.length === 0 ? (
                  <span style={{ color: COLORS.dim }}>none</span>
                ) : unit.spend.providers.map(p => (
                  <span key={p.provider}>
                    {p.provider} <span style={{ color: p.monthUsd > 0 ? COLORS.spend : COLORS.dim }}>{formatUsd(p.monthUsd)}</span>
                    <span style={{ color: COLORS.dim }}> · {p.monthRequests}</span>
                  </span>
                ))}
              </div>
            )}
          </td>
        </tr>
      )}
    </Fragment>
  );
}
