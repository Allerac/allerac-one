import { NextResponse } from 'next/server';
import { acquireOperationLimitAsync, extractClientIp } from '@/app/lib/operation-limiter';
import { isPrivateUnit, rejectCrossOriginRequest } from '@/app/lib/v2-private-units';
import {
  EXPIRED_OR_USED_INVITE_MESSAGE,
  hashPrivateInviteToken,
  previewPrivateInvite,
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
    let body: { token?: unknown };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { valid: false, error: EXPIRED_OR_USED_INVITE_MESSAGE },
        { status: 400, headers: PRIVATE_INVITE_HEADERS },
      );
    }

    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!token) {
      return NextResponse.json(
        { valid: false, error: EXPIRED_OR_USED_INVITE_MESSAGE },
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
      const preview = await previewPrivateInvite(token);
      return NextResponse.json(preview, {
        status: preview.valid ? 200 : 400,
        headers: PRIVATE_INVITE_HEADERS,
      });
    } finally {
      tokenLimit.lease.release();
    }
  } finally {
    ipLimit.lease.release();
  }
}
