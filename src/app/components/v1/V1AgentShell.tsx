import Link from 'next/link';
import type { ReactNode } from 'react';
import type { AgentHeaderData } from '@/app/lib/v1-agent-page';
import { formatUsd } from './v1-format';
import { V1Badge, V1Notice, type V1BadgeTone } from './v1-ui';
import './v1-ui.css';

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

  const statusTone: V1BadgeTone =
    header.paused ? 'warn' :
    header.status === 'running' && header.reachable ? 'ok' :
    header.status === 'local' ? 'neutral' : 'bad';

  const budgetLabel = header.budgetUsd != null
    ? `${formatUsd(header.monthUsd)} / ${formatUsd(header.budgetUsd)}`
    : `${formatUsd(header.monthUsd)} / no cap`;

  return (
    <div data-testid="v1-agent-shell" className="v1-page">
      <header data-testid="v1-agent-header" className="v1-agent-header">
        <div className="v1-agent-header-row">
          <div className="v1-agent-header-left">
            <Link href="/hub" className="v1-back-link">&larr; Desktop</Link>
            <span aria-hidden="true" className="v1-mono">
              {header.unit.slice(0, 2).toUpperCase()}
            </span>
            <h1 className="v1-page-title v1-long-text">{header.unit}</h1>
            <V1Badge tone={statusTone} data-testid="v1-agent-status">
              {header.paused ? 'paused' : header.status}
            </V1Badge>
            {header.bridge?.mode === 'private' && (
              <V1Badge tone="neutral" data-testid="v1-agent-private-badge">Private</V1Badge>
            )}
            {header.bridge?.isRemoteUnit && header.bridge.status === 'connected' && (
              <V1Badge tone="ok" data-testid="v1-agent-bridge-live">Bridge: Live</V1Badge>
            )}
            {header.publicUrl && (
              <a href={header.publicUrl} target="_blank" rel="noreferrer" className="v1-link v1-small v1-long-text">
                {header.publicUrl}
              </a>
            )}
          </div>
          <div className="v1-header-meta">
            <span className="v1-long-text">
              <strong>Model:</strong> {header.currentModel ?? 'not configured'}
            </span>
            <span>
              <strong>Month spend:</strong> {budgetLabel}{' '}
              <Link href={header.spendHref} className="v1-link">Spend</Link>
            </span>
          </div>
        </div>

        <nav aria-label="Agent sections" data-testid="v1-agent-tabs" className="v1-tabs">
          {tabs.map((t) => {
            const active = t.id === activeTab;
            if (!t.enabled) {
              return (
                <span key={t.id} title="Feature flag disabled" className="v1-tab v1-tab-disabled">
                  {t.label}
                </span>
              );
            }
            return (
              <Link
                key={t.id}
                href={t.href}
                aria-current={active ? 'page' : undefined}
                className={`v1-tab ${active ? 'v1-tab-active' : ''}`.trim()}
              >
                {t.label}
              </Link>
            );
          })}
        </nav>
      </header>

      <main className="v1-main">
        {header.bridge?.isRemoteUnit && header.bridge.status !== 'connected' && (
          <div data-testid="v1-bridge-unenrolled-banner" style={{ marginBottom: 14 }}>
            <V1Notice tone="warn" role="alert">
              <strong>Control Plane Bridge not connected:</strong>{' '}
              {header.bridge.message ??
                'This remote Unit is not enrolled in the Control Plane Bridge. Write actions are disabled to prevent editing this installation\'s local database.'}
            </V1Notice>
          </div>
        )}
        {children}
      </main>
    </div>
  );
}
