import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { isSystemAppsEnabled } from '@/app/lib/v1-system-apps';
import V1SystemApp from '@/app/components/v1/V1SystemApp';

export const dynamic = 'force-dynamic';

export default async function SystemPage() {
  if (!isV1UiEnabled() || !isSystemAppsEnabled()) notFound();
  const user = await requireAdmin();
  return <V1SystemApp userId={String(user.id)} />;
}
