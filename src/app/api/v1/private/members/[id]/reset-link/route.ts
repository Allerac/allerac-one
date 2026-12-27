import { isValidUuid } from '@/app/services/private/private-chat-access';
import {
  buildPrivateJoinLink,
  createPrivatePasswordResetLink,
} from '@/app/services/private/private-invites.service';
import {
  resolvePrivateBaseUrl,
  runPrivateMembersMutation,
  SENSITIVE_LINK_HEADERS,
} from '../../_helpers';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return runPrivateMembersMutation(
    request,
    async (admin) => {
      const { id } = await context.params;
      if (!isValidUuid(id)) {
        return Response.json({ error: 'Invalid member id' }, { status: 400, headers: SENSITIVE_LINK_HEADERS });
      }

      const result = await createPrivatePasswordResetLink({
        userId: id,
        createdBy: admin.id,
      });
      if (!result.success) {
        const status = result.error.toLowerCase().includes('not found') ? 404 : 400;
        return Response.json({ error: result.error }, { status, headers: SENSITIVE_LINK_HEADERS });
      }

      const baseUrl = resolvePrivateBaseUrl(request);
      const resetLink = buildPrivateJoinLink(baseUrl, result.token);

      return Response.json(
        {
          inviteId: result.resetId,
          email: result.email,
          expiresAt: result.expiresAt.toISOString(),
          resetLink,
        },
        { status: 201, headers: SENSITIVE_LINK_HEADERS },
      );
    },
    'POST reset-link',
  );
}
