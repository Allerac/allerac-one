import Link from 'next/link';
import type { ReactNode } from 'react';
import type { AgentHeaderData } from '@/app/lib/v1-agent-page';
import { formatUsd } from './v1-format';

export type V1AgentTab = 'overview' | 'test' | 'configure' | 'knowledge' | 'publish' | 'monitor';

interface Props {
  header: AgentHeaderData;
  activeTab: V1AgentTab;
  children: ReactNode;
}

export default function V1AgentShell({ header, activeTab, children }: Props) {
  const base = `/agents/${encodeURIComponent(header.unit)}`;
  const tabs: Array<{ id: V1AgentTab; label: string; href: string; enabled: boolean }> = [
    { id: 'overview', label: 'Overview', href: base, enabled: true },
    { id: 'test', label: 'Test', href: `${base}/test`, enabled: header.flags.releases },
    { id: 'configure', label: 'Configure', href: `${base}/configure`, enabled: header.flags.releases },
    { id: 'knowledge', label: 'Knowledge', href: `${base}/knowledge`, enabled: header.flags.knowledge },
    { id: 'publish', label: 'Publish', href: `${base}/publish`, enabled: true },
    { id: 'monitor', label: 'Monitor', href: `${base}/monitor`, enabled: header.flags.traces },
  ];

  const statusColor =
    header.paused ? '#8a5a00' :
    header.status === 'running' && header.reachable ? '#1a6b1a' :
    header.status === 'local' ? '#333' : '#a00';

  const budgetLabel = header.budgetUsd != null
    ? `${formatUsd(header.monthUsd)} / ${formatUsd(header.budgetUsd)}`
    : `${formatUsd(header.monthUsd)} / no cap`;

  return (
    <div data-testid="v1-agent-shell" style={{ fontFamily: 'Arial, sans-serif', minHeight: '100vh', background: '#fff', color: '#111' }}>
      <header
        data-testid="v1-agent-header"
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 10,
          background: '#f5f5f5',
          borderBottom: '1px solid #ccc',
          padding: '10px 16px 0 16px',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <Link href="/" style={{ fontSize: 12, color: '#333', textDecoration: 'none' }}>&larr; Desktop</Link>
            <span aria-hidden="true" style={{ fontSize: 16, fontWeight: 'bold', padding: '2px 6px', border: '1px solid #999', background: '#fff' }}>
              {header.unit.slice(0, 2).toUpperCase()}
            </span>
            <h1 style={{ fontSize: 18, margin: 0 }}>{header.unit}</h1>
            <span
              data-testid="v1-agent-status"
              style={{ fontSize: 12, padding: '2px 8px', border: `1px solid ${statusColor}`, color: statusColor, background: '#fff' }}
            >
              {header.paused ? 'paused' : header.status}
            </span>
            {header.publicUrl && (
              <a href={header.publicUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: '#0366d6' }}>
                {header.publicUrl}
              </a>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 12, flexWrap: 'wrap' }}>
            <span>
              <strong>Model:</strong> {header.currentModel ?? 'not configured'}
            </span>
            <span>
              <strong>Month spend:</strong> {budgetLabel}{' '}
              <Link href={header.spendHref} style={{ color: '#0366d6' }}>(Spend)</Link>
            </span>
          </div>
        </div>

        <nav aria-label="Agent sections" data-testid="v1-agent-tabs" style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {tabs.map((t) => {
            const active = t.id === activeTab;
            if (!t.enabled) {
              return (
                <span
                  key={t.id}
                  title="Feature flag disabled"
                  style={{
                    fontSize: 13,
                    padding: '6px 12px',
                    color: '#999',
                    border: '1px solid transparent',
                  }}
                >
                  {t.label}
                </span>
              );
            }
            return (
              <Link
                key={t.id}
                href={t.href}
                aria-current={active ? 'page' : undefined}
                style={{
                  fontSize: 13,
                  padding: '6px 12px',
                  textDecoration: 'none',
                  color: active ? '#000' : '#333',
                  fontWeight: active ? 'bold' : 'normal',
                  background: active ? '#fff' : 'transparent',
                  border: active ? '1px solid #ccc' : '1px solid transparent',
                  borderBottom: active ? '1px solid #fff' : '1px solid transparent',
                  marginBottom: -1,
                }}
              >
                {t.label}
              </Link>
            );
          })}
        </nav>
      </header>

      <main style={{ padding: 16, maxWidth: 1280 }}>
        {children}
      </main>
    </div>
  );
}
