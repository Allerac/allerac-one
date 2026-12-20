/** Client-safe V1 desktop constants (no Node.js imports). */

export interface V1SystemApp {
  id: string;
  label: string;
  icon: string;
  /** Closest existing page until the system apps get their own pages (S8). */
  href: string;
}

export const V1_SYSTEM_APPS: V1SystemApp[] = [
  { id: 'spend', label: 'Spend', icon: '💵', href: '/logs' },
  { id: 'models', label: 'Models', icon: '🧠', href: '/config' },
  { id: 'integrations', label: 'Integrations', icon: '🔌', href: '/config' },
  { id: 'allerac-api', label: 'Allerac API', icon: '🔑', href: '/config' },
  { id: 'server-monitor', label: 'Server monitor', icon: '📟', href: '/logs' },
  { id: 'system', label: 'System', icon: '⚙️', href: '/config' },
];

export function agentHref(name: string): string {
  return `/agents/${encodeURIComponent(name)}`;
}
