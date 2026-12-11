import { requireDomainAccess } from '@/app/lib/domain-access';
import AcademyAgentClient from './AcademyAgentClient';

export default async function AcademyPage() {
  const user = await requireDomainAccess('academy');

  return (
    <AcademyAgentClient userId={user.id} userName={user.name} userEmail={user.email} />
  );
}
