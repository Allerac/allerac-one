import { notFound } from 'next/navigation';
import { isPrivateUnit } from '@/app/lib/v2-private-units';
import { requireAdmin } from '@/app/lib/domain-access';
import MembersManagerClient from '@/app/components/v2/MembersManagerClient';

export const dynamic = 'force-dynamic';

export default async function MembersPage() {
  if (!isPrivateUnit()) {
    notFound();
  }
  const admin = await requireAdmin();
  return <MembersManagerClient currentUserId={String(admin.id)} />;
}
