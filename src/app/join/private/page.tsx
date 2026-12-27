import { notFound } from 'next/navigation';
import { isPrivateUnit } from '@/app/lib/v2-private-units';
import PrivateJoinClient from './PrivateJoinClient';

export const dynamic = 'force-dynamic';

export default function PrivateJoinPage() {
  if (!isPrivateUnit()) {
    notFound();
  }
  return <PrivateJoinClient />;
}
