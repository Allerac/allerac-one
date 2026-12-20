import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { isReleasesEnabled } from '@/app/lib/v1-releases';
import { loadAgentHeaderData } from '@/app/lib/v1-agent-page';
import V1AgentShell from '@/app/components/v1/V1AgentShell';
import V1AgentTest from '@/app/components/v1/V1AgentTest';

export const dynamic = 'force-dynamic';

const UNIT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** V1 Test tab for one agent. Admins only; 404 unless UI and releases flags are on. */
export default async function V1AgentTestPage({ params }: { params: Promise<{ unit: string }> }) {
  if (!isV1UiEnabled() || !isReleasesEnabled()) notFound();
  const user = await requireAdmin();
  const { unit } = await params;
  if (!UNIT_NAME.test(unit)) notFound();
  const header = await loadAgentHeaderData(unit, user.id);
  return (
    <V1AgentShell header={header} activeTab="test">
      <V1AgentTest domain={unit} tracesEnabled={header.flags.traces} />
    </V1AgentShell>
  );
}
