import { requireDomainAccess } from '@/app/lib/domain-access';
import CareerAgentClient from './CareerAgentClient';

export default async function CareerPage() {
  const user = await requireDomainAccess('career');

  return (
    <CareerAgentClient userId={user.id} userName={user.name} userEmail={user.email} />
  );
}
