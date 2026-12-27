import {
  authenticationErrorResponse,
  requireCurrentAdmin,
} from '@/app/lib/auth-session';
import {
  isPrivateUnit,
  rejectCrossOriginRequest,
} from '@/app/lib/v2-private-units';
import {
  acquireOperationLimitAsync,
  type OperationLimitResult,
} from '@/app/lib/operation-limiter';
import type { User } from '@/app/services/auth/auth.service';

export const SENSITIVE_LINK_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

export function resolvePrivateBaseUrl(request: Request): string {
  const configured = process.env.APP_URL?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      // Fall through to request origin
    }
  }
  const originHeader = request.headers.get('origin')?.trim();
  if (originHeader) {
    try {
      const parsed = new URL(originHeader);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      // Fall through to request.url
    }
  }
  try {
    return new URL(request.url).origin;
  } catch {
    return '';
  }
}

export async function runPrivateMembersMutation(
  request: Request,
  handler: (admin: User) => Promise<Response>,
  label: string,
): Promise<Response> {
  if (!isPrivateUnit()) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  const csrf = rejectCrossOriginRequest(request);
  if (csrf) return csrf;

  let limitResult: OperationLimitResult | null = null;
  try {
    const admin = await requireCurrentAdmin();
    limitResult = await acquireOperationLimitAsync('private-member-admin', admin.id);
    if (!limitResult.allowed) {
      return Response.json(
        { error: 'Too many requests. Please try again shortly.' },
        { status: 429, headers: limitResult.headers },
      );
    }
    return await handler(admin);
  } catch (error) {
    const authErr = authenticationErrorResponse(error);
    if (authErr) return authErr;
    console.error(`[PrivateMembers] ${label} failed:`, error instanceof Error ? error.message : 'Unknown error');
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  } finally {
    if (limitResult?.allowed) {
      limitResult.lease.release();
    }
  }
}
