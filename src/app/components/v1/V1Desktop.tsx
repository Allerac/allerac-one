'use client';

import type { V1Agent, V1DesktopData } from '@/app/lib/v1-desktop';
import { V1_SYSTEM_APPS, agentHref, systemAppHref } from '@/app/lib/v1-apps';
import { BADGE_COLORS, agentBadge, formatAge, formatUsd } from './v1-format';
import V1Clippy from './V1Clippy';

const UNAVAILABLE: Record<string, string> = {
  not_found: 'No Units inventory found on this server.',
  unreadable: 'The Units inventory cannot be read by the app.',
  too_large: 'The Units inventory file is too large.',
  invalid_json: 'The Units inventory is not valid JSON.',
  invalid_schema: 'The Units inventory has an unsupported format.',
};

/** Opens a page in its own browser tab, as Monitor does today. No window manager. */
function openPage(href: string) {
  window.open(href, '_blank', 'noopener');
}

const iconButton: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: 4,
  backgroundColor: 'transparent',
  borderWidth: 0,
  cursor: 'pointer',
  padding: 6,
  width: 96,
  color: '#fff',
};

const labelStyle: React.CSSProperties = {
  fontSize: 11,
  textAlign: 'center',
  lineHeight: 1.3,
  color: '#fff',
  textShadow: '1px 1px 1px #000, -1px -1px 1px #000, 1px -1px 1px #000, -1px 1px 1px #000',
  wordBreak: 'break-word',
  fontFamily: 'Arial, sans-serif',
};

/** Discreet lock shown at the top-right of a private Unit icon. */
function PrivateLock() {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      style={{
        position: 'absolute', top: -4, right: -6,
        background: '#fff', borderRadius: 3, padding: 1, boxSizing: 'content-box',
        border: '1px solid #1e1b4b',
      }}
    >
      <path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="#4c1d95" strokeWidth="1.8" />
      <rect x="3" y="7" width="10" height="7" rx="1.5" fill="#4c1d95" />
    </svg>
  );
}

const privatePillStyle: React.CSSProperties = {
  display: 'inline-block',
  maxWidth: 84,
  padding: '0 6px',
  borderRadius: 8,
  background: '#4c1d95',
  color: '#fff',
  fontSize: 10,
  lineHeight: '14px',
  fontFamily: 'Arial, sans-serif',
  border: '1px solid #fff',
};

function AgentIcon({ agent, maxMonthUsd }: { agent: V1Agent; maxMonthUsd: number }) {
  const badge = agentBadge(agent);
  const isPrivate = agent.unitMode === 'private';
  const ratio = agent.monthUsd !== null && maxMonthUsd > 0 ? Math.min(1, agent.monthUsd / maxMonthUsd) : 0;
  return (
    <button
      type="button"
      data-testid={`v1-agent-${agent.name}`}
      onClick={() => openPage(agentHref(agent.name))}
      title={isPrivate ? `${agent.name} (Private) — click to open` : `${agent.name} — click to open`}
      style={iconButton}
    >
      <div style={{ position: 'relative', width: 48, height: 48, fontSize: 30, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        🤖
        <span
          data-testid={`v1-agent-badge-${agent.name}`}
          data-badge={badge}
          title={badge}
          style={{
            position: 'absolute', right: 0, bottom: 0, width: 12, height: 12, borderRadius: '50%',
            background: BADGE_COLORS[badge], border: '2px solid #1e1b4b',
          }}
        />
        {isPrivate && (
          <span data-testid={`v1-agent-private-lock-${agent.name}`} title="Private Unit">
            <PrivateLock />
          </span>
        )}
      </div>
      <span style={labelStyle}>{agent.name}</span>
      {isPrivate && (
        <span data-testid={`v1-agent-private-pill-${agent.name}`} style={privatePillStyle}>Private</span>
      )}
      <div
        data-testid={`v1-agent-spend-${agent.name}`}
        title={`Month spend: ${formatUsd(agent.monthUsd)}`}
        style={{ width: 64, height: 6, background: '#808080', border: '1px solid', borderColor: '#404040 #ffffff #ffffff #404040' }}
      >
        <div style={{ width: `${Math.round(ratio * 100)}%`, height: '100%', background: '#000080' }} />
      </div>
      <span style={{ ...labelStyle, fontSize: 10 }}>{formatUsd(agent.monthUsd)}</span>
    </button>
  );
}

export default function V1Desktop({ data, clippyEnabled = false }: { data: V1DesktopData; clippyEnabled?: boolean }) {
  const maxMonthUsd = Math.max(0, ...data.agents.map((a) => a.monthUsd ?? 0));
  return (
    <div
      data-testid="v1-desktop"
      style={{
        backgroundColor: '#4c1d95',
        backgroundImage: 'linear-gradient(135deg, #6366f1 0%, #4c1d95 60%, #1e1b4b 100%)',
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        userSelect: 'none',
        fontFamily: 'Arial, sans-serif',
        overflow: 'hidden',
        position: 'relative',
      }}
    >
      <div style={{ padding: '8px 12px 0', color: '#fff', fontSize: 11, textShadow: '1px 1px 1px #000' }}>
        {data.inventory.available
          ? `Inventory snapshot: ${formatAge(data.snapshotAgeMs)}`
          : UNAVAILABLE[data.inventory.reason] ?? 'The Units inventory is not available.'}
        {data.inventory.available && data.inventory.droppedUnits > 0
          ? ` (${data.inventory.droppedUnits} entries skipped)`
          : ''}
      </div>
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          flexWrap: 'wrap',
          alignContent: 'flex-start',
          gap: 4,
          padding: '8px',
          overflowY: 'auto',
        }}
      >
        {data.agents.map((agent) => <AgentIcon key={agent.name} agent={agent} maxMonthUsd={maxMonthUsd} />)}
        {data.inventory.available && data.agents.length === 0 && (
          <div style={{ color: '#fff', fontSize: 12, padding: 8 }}>No agent Units in the inventory.</div>
        )}
        <div style={{ height: 1, alignSelf: 'stretch', background: 'rgba(255,255,255,0.35)', margin: '6px 8px' }} />
        {V1_SYSTEM_APPS.map((app) => (
          <button
            key={app.id}
            type="button"
            data-testid={`v1-app-${app.id}`}
            onClick={() => openPage(systemAppHref(app, data.systemAppsEnabled))}
            title={`${app.label} — click to open`}
            style={iconButton}
          >
            <div style={{ width: 48, height: 48, fontSize: 30, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{app.icon}</div>
            <span style={labelStyle}>{app.label}</span>
          </button>
        ))}
        {data.privateMode && (
          <>
            <button
              type="button"
              data-testid="v1-app-team"
              onClick={() => openPage('/team')}
              title="Team workspace — click to open"
              style={iconButton}
            >
              <div style={{ width: 48, height: 48, fontSize: 30, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>💬</div>
              <span style={labelStyle}>Team</span>
            </button>
            <button
              type="button"
              data-testid="v1-app-members"
              onClick={() => openPage('/members')}
              title="Members — click to open"
              style={iconButton}
            >
              <div style={{ width: 48, height: 48, fontSize: 30, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>👥</div>
              <span style={labelStyle}>Members</span>
            </button>
          </>
        )}
        {data.newUnitEnabled && (
          <button
            type="button"
            data-testid="v1-app-new-unit"
            onClick={() => openPage('/new-unit')}
            title="New unit — click to open"
            style={iconButton}
          >
            <div style={{ width: 48, height: 48, fontSize: 30, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>➕</div>
            <span style={labelStyle}>New unit</span>
          </button>
        )}
      </div>
      {clippyEnabled ? <V1Clippy /> : null}
    </div>
  );
}
