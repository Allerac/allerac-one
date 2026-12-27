import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { acquireOperationLimitAsync, extractClientIp } from '@/app/lib/operation-limiter';
import { isPrivateUnit, rejectCrossOriginRequest } from '@/app/lib/v2-private-units';
import {
  consumePrivateInviteOrReset,
  EXPIRED_OR_USED_INVITE_MESSAGE,
  hashPrivateInviteToken,
} from '@/app/services/private/private-invites.service';

export const dynamic = 'force-dynamic';

const PRIVATE_INVITE_HEADERS = {
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

export async function POST(request: Request): Promise<Response> {
  if (!isPrivateUnit()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE_INVITE_HEADERS });
  }

  const csrfBlocked = rejectCrossOriginRequest(request);
  if (csrfBlocked) return csrfBlocked;

  const ip = extractClientIp(request.headers) ?? 'unknown';
  const ipLimit = await acquireOperationLimitAsync('private-invite-ip', ip);
  if (!ipLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait and try again.' },
      { status: 429, headers: { ...PRIVATE_INVITE_HEADERS, ...ipLimit.headers } },
    );
  }

  try {
    let body: { token?: unknown; password?: unknown; name?: unknown };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid request body' },
        { status: 400, headers: PRIVATE_INVITE_HEADERS },
      );
    }

    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const name = typeof body.name === 'string' ? body.name : undefined;

    if (!token) {
      return NextResponse.json(
        { success: false, error: EXPIRED_OR_USED_INVITE_MESSAGE },
        { status: 400, headers: PRIVATE_INVITE_HEADERS },
      );
    }

    const tokenHash = hashPrivateInviteToken(token);
    const tokenLimit = await acquireOperationLimitAsync('private-invite', tokenHash);
    if (!tokenLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many requests. Please wait and try again.' },
        { status: 429, headers: { ...PRIVATE_INVITE_HEADERS, ...tokenLimit.headers } },
      );
    }

    try {
      const result = await consumePrivateInviteOrReset({
        token,
        passwordPrehash: password,
        name,
      });

      if (!result.success) {
        return NextResponse.json(
          { success: false, error: result.error },
          { status: 400, headers: PRIVATE_INVITE_HEADERS },
        );
      }

      const cookieStore = await cookies();
      cookieStore.set('session_token', result.session.token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        expires: result.session.expiresAt,
        path: '/',
      });

      return NextResponse.json(
        {
          success: true,
          redirectTo: result.user.is_admin ? '/hub' : '/team',
        },
        { status: 200, headers: PRIVATE_INVITE_HEADERS },
      );
    } finally {
      tokenLimit.lease.release();
    }
  } finally {
    ipLimit.lease.release();
  }
}
