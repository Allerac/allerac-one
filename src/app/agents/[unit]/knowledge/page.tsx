import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { isKnowledgeEnabled } from '@/app/lib/v1-knowledge';
import { loadAgentHeaderData } from '@/app/lib/v1-agent-page';
import V1AgentShell from '@/app/components/v1/V1AgentShell';
import V1Knowledge from '@/app/components/v1/V1Knowledge';

export const dynamic = 'force-dynamic';

const UNIT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** V1 Knowledge tab for one agent. Admins only; 404 unless the UI and knowledge flags are on. */
export default async function V1KnowledgePage({ params }: { params: Promise<{ unit: string }> }) {
  if (!isV1UiEnabled() || !isKnowledgeEnabled()) notFound();
  const user = await requireAdmin();
  const { unit } = await params;
  if (!UNIT_NAME.test(unit)) notFound();
  const header = await loadAgentHeaderData(unit, user.id);
  return (
    <V1AgentShell header={header} activeTab="knowledge">
      <V1Knowledge domain={unit} />
    </V1AgentShell>
  );
}
