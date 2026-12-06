'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { sidebarHeaderClass } from '@/app/components/layout/SidebarRow';
import AgentList, { ArchivedThreads, archivedThreadCount } from './AgentList';
import { UnreadBadge } from './AgentRow';
import { flattenAgents, selfAgent } from './agents-format';
import { inboxApi, type InboxListing, type InboxUpdates } from './inbox-api';

/** Unread/pending refresh (visible tab / hidden tab). */
export const UPDATES_VISIBLE_MS = 20_000;
export const UPDATES_HIDDEN_MS = 60_000;
/** Agent list (names, status) refresh. */
export const LISTING_REFRESH_MS = 60_000;

interface Props {
  isDark: boolean;
  domainId: string;
  /** Desktop icon rail: avatars only. */
  collapsed?: boolean;
  /** `<unit>/<agent>` of the open agent chat, highlighted. */
  activeKey?: string | null;
  /** Called after navigating (mobile closes its drawer). */
  onNavigate?: () => void;
  /** Receives each fresh listing (the agents shell derives the Pages menu from it). */
  onListing?: (listing: InboxListing) => void;
}

/** A sidebar group with a header that folds it. */
function SidebarGroup({ title, isDark, testId, badge, defaultOpen = true, children }: {
  title: string;
  isDark: boolean;
  testId: string;
  badge?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section aria-label={title} data-testid={testId}>
      <button type="button" onClick={() => setOpen(value => !value)} className="group mb-2 flex w-full items-center justify-between px-2" aria-expanded={open}>
        <span className="flex items-center gap-2">
          <span className={sidebarHeaderClass(isDark)}>{title}</span>
          {badge}
        </span>
        <svg className={`h-3.5 w-3.5 transition-all duration-200 ${open ? '' : '-rotate-90'} ${isDark ? 'text-gray-500' : 'text-gray-400'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      {open && children}
    </section>
  );
}

/**
 * Sidebar agents, in three groups: "Agents" (this Unit's own), "Remote
 * agents" (exposed by paired Units, one row each, unread first) and
 * "Archived" (threads of Units no longer paired, folded). Local domains are
 * not listed (the domain switcher has them). Admin only; the parent decides
 * visibility with canUseInbox().
 */
export default function AgentsInboxSection({ isDark: d, domainId, collapsed = false, activeKey = null, onNavigate, onListing }: Props) {
  const router = useRouter();
  const [listing, setListing] = useState<InboxListing | null>(null);
  const [updates, setUpdates] = useState<InboxUpdates | null>(null);
  const [error, setError] = useState<string | null>(null);
  const onListingRef = useRef(onListing);
  useEffect(() => { onListingRef.current = onListing; }, [onListing]);

  useEffect(() => {
    let cancelled = false;
    const load = () => inboxApi.list(domainId)
      .then(data => { if (!cancelled) { setListing(data); setError(null); onListingRef.current?.(data); } })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load agents'); });
    void load();
    const timer = setInterval(() => { void load(); }, LISTING_REFRESH_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [domainId]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const next = await inboxApi.updates(domainId);
        if (!cancelled) setUpdates(next);
      } catch {
        // Badges are best effort; the listing keeps the last known counts.
      }
      if (cancelled) return;
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      timer = setTimeout(() => void tick(), hidden ? UPDATES_HIDDEN_MS : UPDATES_VISIBLE_MS);
    };
    void tick();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [domainId]);

  const agents = useMemo(() => flattenAgents(listing, updates), [listing, updates]);
  const archived = listing?.archived ?? [];
  const self = useMemo(() => selfAgent(listing), [listing]);
  const totalUnread = updates?.totalUnread ?? agents.reduce((sum, agent) => sum + agent.unread, 0);

  // The local agent row always shows, so the section only hides before the first load.
  if (!listing || (!self && agents.length === 0 && archived.length === 0)) {
    return error && !collapsed ? <p className="px-4 text-xs text-red-500">{error}</p> : null;
  }

  const navigate = (href: string) => {
    router.push(href);
    onNavigate?.();
  };

  if (collapsed) {
    return (
      <div className="mb-2 px-2" data-testid="agents-inbox">
        <AgentList agents={agents} self={self} isDark={d} activeKey={activeKey} collapsed onNavigate={navigate} />
      </div>
    );
  }

  return (
    <div className="space-y-3 px-4 pt-4" data-testid="agents-inbox">
      {self && (
        <SidebarGroup title="Agents" isDark={d} testId="agents-local">
          <AgentList agents={[]} self={self} isDark={d} activeKey={activeKey} onNavigate={navigate} />
        </SidebarGroup>
      )}
      {agents.length > 0 && (
        <SidebarGroup title="Remote agents" isDark={d} testId="agents-remote" badge={<UnreadBadge count={totalUnread} testId="total-unread" />}>
          <div className="max-h-[45vh] overflow-y-auto">
            <AgentList agents={agents} isDark={d} activeKey={activeKey} onNavigate={navigate} />
          </div>
        </SidebarGroup>
      )}
      {archived.length > 0 && (
        <SidebarGroup title={`Archived (${archivedThreadCount(archived)})`} isDark={d} testId="agents-archived" defaultOpen={false}>
          <ArchivedThreads archived={archived} isDark={d} onNavigate={navigate} />
        </SidebarGroup>
      )}
      {error && <p className="px-2 text-xs text-red-500">{error}</p>}
    </div>
  );
}
