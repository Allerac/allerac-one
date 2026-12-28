import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { loadAgentHeaderData, loadAgentPublishData } from '@/app/lib/v1-agent-page';
import { probeRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import V1AgentShell from '@/app/components/v1/V1AgentShell';
import V1AgentPublish, { type RemotePublishBridge } from '@/app/components/v1/V1AgentPublish';

export const dynamic = 'force-dynamic';

const UNIT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** V1 Publish tab for one agent. Admins only; 404 unless ALLERAC_V1_UI_ENABLED === "true". */
export default async function V1AgentPublishPage({ params }: { params: Promise<{ unit: string }> }) {
  if (!isV1UiEnabled()) notFound();
  const user = await requireAdmin();
  const { unit } = await params;
  if (!UNIT_NAME.test(unit)) notFound();

  const adminRef = user.email || user.id;
  const [header, publishData, access] = await Promise.all([
    loadAgentHeaderData(unit, user.id, adminRef),
    loadAgentPublishData(unit, adminRef),
    probeRemoteBridgeAccess(unit, adminRef),
  ]);
  const remoteBridge: RemotePublishBridge | null = access.kind === 'remote'
    ? { state: access.state, message: access.message }
    : null;

  return (
    <V1AgentShell header={header} activeTab="publish">
      <V1AgentPublish initial={publishData} remoteBridge={remoteBridge} />
    </V1AgentShell>
  );
}
