import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { loadAgentHeaderData, loadAgentOverviewData } from '@/app/lib/v1-agent-page';
import V1AgentShell from '@/app/components/v1/V1AgentShell';
import V1AgentOverview from '@/app/components/v1/V1AgentOverview';
import { isControlPlaneBridgeEnabled } from '@/app/lib/control-plane-bridge-config';
import { isPrivateOrMisconfigured } from '@/app/lib/v2-private-units';

export const dynamic = 'force-dynamic';

const UNIT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** V1 Agent Overview tab (/agents/<unit>). Admins only; 404 unless ALLERAC_V1_UI_ENABLED === "true". */
export default async function V1AgentOverviewPage({ params }: { params: Promise<{ unit: string }> }) {
  if (!isV1UiEnabled()) notFound();
  const user = await requireAdmin();
  const { unit } = await params;
  if (!UNIT_NAME.test(unit)) notFound();

  const adminRef = user.email || user.id;
  const [header, overview] = await Promise.all([
    loadAgentHeaderData(unit, user.id, adminRef),
    loadAgentOverviewData(unit, adminRef),
  ]);

  return (
    <V1AgentShell header={header} activeTab="overview">
      <V1AgentOverview
        unit={unit}
        initial={overview}
        spendHref={header.spendHref}
        tracesEnabled={header.flags.traces}
        localPrivateMode={isControlPlaneBridgeEnabled() && isPrivateOrMisconfigured() && !overview.bridge?.isRemoteUnit}
      />
    </V1AgentShell>
  );
}
