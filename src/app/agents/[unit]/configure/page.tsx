import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { isReleasesEnabled } from '@/app/lib/v1-releases';
import { loadAgentHeaderData } from '@/app/lib/v1-agent-page';
import { probeRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import V1AgentShell from '@/app/components/v1/V1AgentShell';
import V1Configure, { type RemoteConfigureBridge } from '@/app/components/v1/V1Configure';

export const dynamic = 'force-dynamic';

const UNIT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** V1 Configure tab for one agent. Admins only; 404 unless UI and releases flags are on. */
export default async function V1AgentConfigurePage({ params }: { params: Promise<{ unit: string }> }) {
  if (!isV1UiEnabled() || !isReleasesEnabled()) notFound();
  const user = await requireAdmin();
  const { unit } = await params;
  if (!UNIT_NAME.test(unit)) notFound();
  const adminRef = user.email || user.id;
  const [header, access] = await Promise.all([
    loadAgentHeaderData(unit, user.id, adminRef),
    probeRemoteBridgeAccess(unit, adminRef),
  ]);
  const remoteBridge: RemoteConfigureBridge | null = access.kind === 'remote'
    ? { state: access.state, message: access.message }
    : null;
  return (
    <V1AgentShell header={header} activeTab="configure">
      <V1Configure domain={unit} spendHref={header.spendHref} remoteBridge={remoteBridge} />
    </V1AgentShell>
  );
}
