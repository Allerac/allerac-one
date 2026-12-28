import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { isTracesEnabled } from '@/app/lib/v1-traces';
import { isPrivateOrMisconfigured } from '@/app/lib/v2-private-units';
import { loadAgentHeaderData } from '@/app/lib/v1-agent-page';
import V1AgentShell from '@/app/components/v1/V1AgentShell';
import V1MonitorConversations, { type MonitorSubView, type RemoteMonitorBridge } from '@/app/components/v1/V1MonitorConversations';
import { probeRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';

export const dynamic = 'force-dynamic';

const UNIT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** V1 Monitor tab (Conversations & Metrics, Logs, Benchmark). Admins only; 404 unless UI and traces flags are on. */
export default async function V1MonitorPage({
  params,
  searchParams,
}: {
  params: Promise<{ unit: string }>;
  searchParams: Promise<{ conversation?: string; view?: string }>;
}) {
  if (!isV1UiEnabled() || !isTracesEnabled()) notFound();
  const user = await requireAdmin();
  const { unit } = await params;
  if (!UNIT_NAME.test(unit)) notFound();
  const sp = await searchParams;
  const initialConversationId = sp.conversation && UUID_RE.test(sp.conversation) ? sp.conversation : null;
  const initialView: MonitorSubView = sp.view === 'logs' || sp.view === 'benchmark' ? sp.view : 'conversations';
  const header = await loadAgentHeaderData(unit, user.id, user.email || user.id);
  // V2.1 Batch 2: remote Units are served through the Control Plane Bridge; null keeps local behavior.
  const access = await probeRemoteBridgeAccess(unit, user.email || user.id);
  const remoteBridge: RemoteMonitorBridge | null = access.kind === 'remote'
    ? { state: access.state, message: access.message }
    : null;
  return (
    <V1AgentShell header={header} activeTab="monitor">
      <V1MonitorConversations domain={unit} initialConversationId={initialConversationId} initialView={initialView} initialPrivateMode={isPrivateOrMisconfigured()} remoteBridge={remoteBridge} />
    </V1AgentShell>
  );
}
