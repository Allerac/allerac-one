import type { V1Agent } from '@/app/lib/v1-desktop';

export function formatUsd(value: number | null): string {
  if (value === null) return 'n/a';
  return `$${value.toFixed(2)}`;
}

export function formatAge(ageMs: number | null): string {
  if (ageMs === null) return 'unknown';
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

export type AgentBadge = 'running' | 'degraded' | 'stopped' | 'offline' | 'unknown';

export function agentBadge(agent: Pick<V1Agent, 'status' | 'reachable'>): AgentBadge {
  if (agent.status === 'running' && !agent.reachable) return 'offline';
  return agent.status;
}

export const BADGE_COLORS: Record<AgentBadge, string> = {
  running: '#27c93f',
  degraded: '#ffbd2e',
  stopped: '#ff5f56',
  offline: '#ff5f56',
  unknown: '#9e9e9e',
};
