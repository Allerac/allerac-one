'use client';

import { useRouter } from 'next/navigation';
import type { V1DesktopData } from '@/app/lib/v1-desktop';
import { logout } from '@/app/actions/auth';
import V1Taskbar from './V1Taskbar';

/** Wraps every page with the V1 taskbar when the V1 UI flag is on and the user is an admin. */
export default function V1AdminFrame({ data, children }: { data: V1DesktopData; children: React.ReactNode }) {
  const router = useRouter();
  const onLogout = () => {
    logout().catch(() => {}).finally(() => router.push('/login'));
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, height: '100%' }}>
      <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>{children}</div>
      <V1Taskbar data={data} onLogout={onLogout} />
    </div>
  );
}
