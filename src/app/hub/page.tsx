import HubClient from './HubClient';
import { requireAdmin } from '@/app/lib/domain-access';
import { getUserAccessibleDomains } from '@/app/actions/domains';
import pool from '@/app/clients/db';
import { isGrampeadorEnabled } from '@/app/actions/clippy';
import { isLegacyDomainsEnabled } from '@/lib/legacy-domains';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { isV1ClippyEnabled } from '@/app/lib/v1-clippy';
import { loadV1DesktopData } from '@/app/lib/v1-desktop';
import V1Desktop from '@/app/components/v1/V1Desktop';

/** The domain tile hub (former home page), admins only. */
export default async function HubPage() {
  const user = await requireAdmin();

  // V1 admin desktop: agents from the Units inventory plus system apps.
  if (isV1UiEnabled()) {
    return <V1Desktop data={await loadV1DesktopData()} clippyEnabled={isV1ClippyEnabled()} />;
  }

  let completedHubTour = false;
  let allowedDomains: string[] = [];
  try {
    const [tourRes, domains] = await Promise.all([
      pool.query('SELECT completed_onboarding_tour FROM users WHERE id = $1', [user.id]),
      getUserAccessibleDomains(),
    ]);
    completedHubTour = tourRes.rows[0]?.completed_onboarding_tour ?? false;
    allowedDomains = domains;
  } catch (error) {
    console.error('[HubPage] Error fetching data:', error);
  }

  return (
    <HubClient
      userName={user.email.split('@')[0]}
      userEmail={user.email}
      userId={String(user.id)}
      completedHubTour={completedHubTour}
      allowedDomains={allowedDomains}
      grampeadorBubblesEnabled={await isGrampeadorEnabled()}
      legacyDomains={isLegacyDomainsEnabled()}
    />
  );
}
