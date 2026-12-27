import { cookies } from 'next/headers';
import {
  authenticationErrorResponse,
  requireCurrentUser,
} from '@/app/lib/auth-session';
import {
  isPrivateUnit,
  rejectCrossOriginRequest,
} from '@/app/lib/v2-private-units';
import { AuthService } from '@/app/services/auth/auth.service';

const authService = new AuthService();

export async function POST(request: Request): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  const csrf = rejectCrossOriginRequest(request);
  if (csrf) return csrf;

  try {
    const user = await requireCurrentUser();
    await authService.revokeAllUserSessions(user.id);
    const cookieStore = await cookies();
    cookieStore.delete('session_token');
    return Response.json({ revoked: true });
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error('[PrivateSessions] revoke-all failed:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}
