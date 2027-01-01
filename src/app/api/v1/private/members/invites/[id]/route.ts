import { isValidUuid } from '@/app/services/private/private-chat-access';
import { revokePrivateInvite } from '@/app/services/private/private-invites.service';
import { runPrivateMembersMutation } from '../../_helpers';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return runPrivateMembersMutation(
    request,
    async (admin) => {
      const { id } = await context.params;
      if (!isValidUuid(id)) {
        return Response.json({ error: 'Invalid invite id' }, { status: 400 });
      }
      const result = await revokePrivateInvite({
        inviteId: id,
        actorId: admin.id,
      });
      if (!result.success) {
        return Response.json({ error: result.error }, { status: 404 });
      }
      return Response.json({ revoked: true });
    },
    'DELETE invite',
  );
}
