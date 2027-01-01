/** Client-safe V1 desktop constants (no Node.js imports). */

export interface V1SystemApp {
  id: string;
  label: string;
  icon: string;
  /** Closest existing page until the system apps flag is enabled (S8). */
  href: string;
  /** Dedicated S8 page when ALLERAC_V1_SYSTEM_APPS_ENABLED=true. */
  v1Href: string;
}

export const V1_SYSTEM_APPS: V1SystemApp[] = [
  { id: 'spend', label: 'Spend', icon: '💵', href: '/logs', v1Href: '/spend' },
  { id: 'models', label: 'Models', icon: '🧠', href: '/config', v1Href: '/models' },
  { id: 'integrations', label: 'Integrations', icon: '🔌', href: '/config', v1Href: '/integrations' },
  { id: 'allerac-api', label: 'Allerac API', icon: '🔑', href: '/config', v1Href: '/allerac-api' },
  { id: 'server-monitor', label: 'Server monitor', icon: '📟', href: '/logs', v1Href: '/logs' },
  { id: 'system', label: 'System', icon: '⚙️', href: '/config', v1Href: '/system' },
];

export function systemAppHref(app: V1SystemApp, systemAppsEnabled?: boolean): string {
  return systemAppsEnabled ? app.v1Href : app.href;
}

export function agentHref(name: string): string {
  return `/agents/${encodeURIComponent(name)}`;
}
