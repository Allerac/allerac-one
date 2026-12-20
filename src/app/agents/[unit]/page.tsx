import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { loadV1DesktopData } from '@/app/lib/v1-desktop';
import V1Configure from '@/app/components/v1/V1Configure';
import { isReleasesEnabled } from '@/app/lib/v1-releases';
import { agentBadge, formatAge, formatUsd } from '@/app/components/v1/v1-format';

export const dynamic = 'force-dynamic';

const UNIT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/**
 * V1 agent page placeholder (`/agents/<unit>`), read-only, admins only and only
 * when ALLERAC_V1_UI_ENABLED is "true". It shows the Unit as the inventory
 * snapshot knows it; the agent tabs arrive in later slices.
 */
export default async function V1AgentPage({ params }: { params: Promise<{ unit: string }> }) {
  if (!isV1UiEnabled()) notFound();
  await requireAdmin();
  const { unit } = await params;
  if (!UNIT_NAME.test(unit)) notFound();

  const data = await loadV1DesktopData();
  const agent = [...data.agents, ...(data.main ? [data.main] : [])].find((a) => a.name === unit);
  if (!agent) notFound();

  const rows: Array<[string, string]> = [
    ['Status', agentBadge(agent)],
    ['Profile', agent.profile ?? 'n/a'],
    ['Hostname', agent.hostname ?? 'n/a'],
    ['Spend this month', formatUsd(agent.monthUsd)],
    ['Spend last 24 h', formatUsd(agent.last24hUsd)],
    ['Inventory snapshot', formatAge(data.snapshotAgeMs)],
  ];

  return (
    <main data-testid="v1-agent-page" style={{ padding: 16, fontFamily: 'Arial, sans-serif', overflowY: 'auto' }}>
      <h1 style={{ fontSize: 18, marginBottom: 12 }}>Agent: {agent.name}</h1>
      <table style={{ fontSize: 13, borderCollapse: 'collapse' }}>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label}>
              <th style={{ textAlign: 'left', padding: '4px 12px 4px 0', fontWeight: 'normal', color: '#555' }}>{label}</th>
              <td style={{ padding: '4px 0' }}>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ fontSize: 12, color: '#555', marginTop: 16 }}>The agent tabs (Overview, Test, Configure, Knowledge, Publish, Monitor) arrive in later slices.</p>
      {isReleasesEnabled() && <V1Configure domain={agent.name} />}
    </main>
  );
}
