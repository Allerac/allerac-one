'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import type { V1DesktopData } from '@/app/lib/v1-desktop';
import { V1_SYSTEM_APPS, agentHref, systemAppHref } from '@/app/lib/v1-apps';
import { formatUsd } from './v1-format';

const RAISED = '#ffffff #808080 #808080 #ffffff';
const TRAY_BG = '#c0c0c0';

interface Props {
  data: V1DesktopData;
  onLogout: () => void;
}

function openPage(href: string) {
  window.open(href, '_blank', 'noopener');
}

const trayItem: React.CSSProperties = {
  border: '1px solid', borderColor: '#808080 #ffffff #ffffff #808080',
  padding: '2px 6px', fontSize: 11, color: '#000', fontFamily: 'Arial, sans-serif', whiteSpace: 'nowrap',
};

/** V1 taskbar: Start lists agents and system apps; the tray shows server, spend, alerts and clock. */
export default function V1Taskbar({ data, onLogout }: Props) {
  const [startOpen, setStartOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [time, setTime] = useState('');
  const startRef = useRef<HTMLDivElement>(null);
  const router = useRouter();

  useEffect(() => {
    const tick = () => setTime(new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }));
    tick();
    const id = setInterval(tick, 10_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (startRef.current && !startRef.current.contains(event.target as Node)) setStartOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const menuItem = (key: string, icon: string, label: string, onClick: () => void) => (
    <StartMenuItem key={key} icon={icon} label={label} onClick={() => { setStartOpen(false); onClick(); }} />
  );

  return (
    <div
      data-testid="v1-taskbar"
      style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', background: TRAY_BG,
        borderTop: '2px solid #ffffff', padding: '2px 4px', gap: 6,
        height: 'calc(36px + env(safe-area-inset-bottom, 0px))',
        paddingBottom: 'calc(2px + env(safe-area-inset-bottom, 0px))',
        position: 'relative', zIndex: 10000,
      }}
    >
      <div ref={startRef} style={{ position: 'relative', flexShrink: 0 }}>
        <button
          type="button"
          onClick={() => setStartOpen((v) => !v)}
          style={{
            display: 'flex', alignItems: 'center', gap: 4, fontWeight: 'bold', padding: '2px 8px',
            background: TRAY_BG, border: '2px solid', borderColor: startOpen ? '#808080 #ffffff #ffffff #808080' : RAISED,
            cursor: 'pointer', fontSize: 12, color: '#000', fontFamily: 'Arial, sans-serif',
          }}
        >
          <Image src="/icon-nobg-purple.svg" alt="Allerac" width={16} height={16} unoptimized />
          <span>Start</span>
        </button>
        {startOpen && (
          <div
            data-testid="v1-start-menu"
            style={{
              position: 'absolute', bottom: 34, left: 0, width: 220, background: TRAY_BG,
              border: '2px solid', borderColor: RAISED, boxShadow: '2px 2px 0 #000', padding: '4px 0', zIndex: 200,
            }}
          >
            {menuItem('desktop', '🖥️', 'Desktop', () => router.push('/hub'))}
            <div style={{ height: 1, background: '#808080', margin: '4px 8px', borderBottom: '1px solid #fff' }} />
            {data.agents.map((agent) => menuItem(`agent-${agent.name}`, '🤖', agent.name, () => openPage(agentHref(agent.name))))}
            <div style={{ height: 1, background: '#808080', margin: '4px 8px', borderBottom: '1px solid #fff' }} />
            {V1_SYSTEM_APPS.map((app) => menuItem(`app-${app.id}`, app.icon, app.label, () => openPage(systemAppHref(app, data.systemAppsEnabled))))}
            {data.privateMode && menuItem('app-team', '💬', 'Team', () => openPage('/team'))}
            {data.privateMode && menuItem('app-members', '👥', 'Members', () => openPage('/members'))}
            {data.newUnitEnabled && menuItem('app-new-unit', '➕', 'New unit', () => openPage('/new-unit'))}
            <div style={{ height: 1, background: '#808080', margin: '4px 8px', borderBottom: '1px solid #fff' }} />
            {menuItem('logout', '🔌', 'Shut Down...', onLogout)}
          </div>
        )}
      </div>

      <div style={{ flex: 1 }} />

      <div style={{ display: 'flex', alignItems: 'center', gap: 4, position: 'relative' }}>
        <span data-testid="v1-tray-server" style={trayItem} title="Server">{data.server ?? 'server n/a'}</span>
        {data.todayUsd !== null && data.todayUsd !== undefined ? (
          <span data-testid="v1-tray-spend" style={trayItem} title="Spend today (calendar day in the server time zone), from the inventory snapshot">
            {formatUsd(data.todayUsd)} today
          </span>
        ) : (
          <span data-testid="v1-tray-spend" style={trayItem} title="Spend over the last 24 hours, from the inventory snapshot">
            {formatUsd(data.last24hUsd)} / 24h
          </span>
        )}
        <button
          type="button"
          data-testid="v1-tray-alerts"
          onClick={() => setAlertsOpen((v) => !v)}
          style={{ ...trayItem, background: TRAY_BG, cursor: 'pointer' }}
          title="Alerts"
        >
          🔔 {data.alerts.length}
        </button>
        {alertsOpen && (
          <div
            data-testid="v1-alerts-panel"
            style={{
              position: 'absolute', bottom: 30, right: 0, width: 240, background: TRAY_BG,
              border: '2px solid', borderColor: RAISED, padding: 8, fontSize: 11, color: '#000', zIndex: 200,
            }}
          >
            {data.alerts.length === 0
              ? 'No alerts.'
              : data.alerts.map((alert) => <div key={`${alert.unit}-${alert.reason}`}>{alert.unit}: {alert.reason}</div>)}
          </div>
        )}
        <span data-testid="v1-tray-clock" style={trayItem}>{time}</span>
      </div>
    </div>
  );
}

/** Classic Win95 Start menu row, same style as the hub Start menu (AlleracTaskbar). */
function StartMenuItem({ icon, label, onClick }: { icon: string; label: string; onClick: () => void }) {
  const [hovered, setHovered] = useState(false);
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 10,
        width: '100%', padding: '5px 12px',
        backgroundColor: hovered ? '#4c1d95' : 'transparent',
        borderWidth: 0, borderStyle: 'none', cursor: 'pointer',
        fontSize: 11, fontFamily: 'Arial, sans-serif',
        color: hovered ? '#fff' : '#000', textAlign: 'left',
      }}
    >
      <span style={{ fontSize: 14, lineHeight: 1, width: 18, textAlign: 'center' }}>{icon}</span>
      <span>{label}</span>
    </button>
  );
}
