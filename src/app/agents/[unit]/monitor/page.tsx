import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { isTracesEnabled } from '@/app/lib/v1-traces';
import { loadAgentHeaderData } from '@/app/lib/v1-agent-page';
import V1AgentShell from '@/app/components/v1/V1AgentShell';
import V1MonitorConversations from '@/app/components/v1/V1MonitorConversations';

export const dynamic = 'force-dynamic';

const UNIT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** V1 Monitor conversations for one agent. Admins only; 404 unless the UI and traces flags are on. */
export default async function V1MonitorPage({ params }: { params: Promise<{ unit: string }> }) {
  if (!isV1UiEnabled() || !isTracesEnabled()) notFound();
  const user = await requireAdmin();
  const { unit } = await params;
  if (!UNIT_NAME.test(unit)) notFound();
  const header = await loadAgentHeaderData(unit, user.id);
  return (
    <V1AgentShell header={header} activeTab="monitor">
      <V1MonitorConversations domain={unit} />
    </V1AgentShell>
  );
}
