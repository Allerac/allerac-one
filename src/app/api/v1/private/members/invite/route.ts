import { z } from 'zod';
import {
  buildPrivateJoinLink,
  createPrivateMemberInvite,
} from '@/app/services/private/private-invites.service';
import {
  resolvePrivateBaseUrl,
  runPrivateMembersMutation,
  SENSITIVE_LINK_HEADERS,
} from '../_helpers';

export const dynamic = 'force-dynamic';

const inviteSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.').max(255),
});

export async function POST(request: Request): Promise<Response> {
  return runPrivateMembersMutation(
    request,
    async (admin) => {
      const body = await request.json().catch(() => null);
      const parsed = inviteSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { error: parsed.error.issues[0]?.message ?? 'Invalid email address.' },
          { status: 400, headers: SENSITIVE_LINK_HEADERS },
        );
      }

      const result = await createPrivateMemberInvite({
        email: parsed.data.email,
        createdBy: admin.id,
      });
      if (!result.success) {
        return Response.json({ error: result.error }, { status: 400, headers: SENSITIVE_LINK_HEADERS });
      }

      const baseUrl = resolvePrivateBaseUrl(request);
      const inviteLink = buildPrivateJoinLink(baseUrl, result.token);

      return Response.json(
        {
          inviteId: result.inviteId,
          email: result.email,
          role: 'member',
          expiresAt: result.expiresAt.toISOString(),
          inviteLink,
        },
        { status: 201, headers: SENSITIVE_LINK_HEADERS },
      );
    },
    'POST invite',
  );
}
