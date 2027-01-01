import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { isSystemAppsEnabled } from '@/app/lib/v1-system-apps';
import V1IntegrationsApp from '@/app/components/v1/V1IntegrationsApp';

export const dynamic = 'force-dynamic';

export default async function IntegrationsPage() {
  if (!isV1UiEnabled() || !isSystemAppsEnabled()) notFound();
  await requireAdmin();
  return <V1IntegrationsApp />;
}
