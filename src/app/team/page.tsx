import { notFound } from 'next/navigation';
import { isPrivateUnit } from '@/app/lib/v2-private-units';
import { requireAuthenticatedUser } from '@/app/lib/domain-access';
import { loadUnitProfile } from '@/federation/unit-profile.repository';
import TeamWorkspaceClient from '@/app/components/v2/TeamWorkspaceClient';

export const dynamic = 'force-dynamic';

export default async function TeamPage() {
  if (!isPrivateUnit()) {
    notFound();
  }

  const user = await requireAuthenticatedUser();

  let unitName = 'Private Workspace';
  try {
    const profile = await loadUnitProfile();
    if (profile?.displayName?.trim()) {
      unitName = profile.displayName.trim();
    }
  } catch {
    // Fallback to default name if profile is unavailable
  }

  return (
    <TeamWorkspaceClient
      unitName={unitName}
      currentUser={{
        id: user.id,
        name: user.name,
        email: user.email,
        isAdmin: user.is_admin === true,
      }}
    />
  );
}
