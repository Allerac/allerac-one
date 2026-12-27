import { isValidUuid } from '@/app/services/private/private-chat-access';
import { reactivatePrivateMember } from '@/app/services/private/private-invites.service';
import { runPrivateMembersMutation } from '../../_helpers';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return runPrivateMembersMutation(
    request,
    async (admin) => {
      const { id } = await context.params;
      if (!isValidUuid(id)) {
        return Response.json({ error: 'Invalid member id' }, { status: 400 });
      }
      const result = await reactivatePrivateMember({
        targetUserId: id,
        actorId: admin.id,
      });
      if (!result.success) {
        const status = result.error.toLowerCase().includes('not found') ? 404 : 400;
        return Response.json({ error: result.error }, { status });
      }
      return Response.json({ reactivated: true });
    },
    'POST reactivate',
  );
}
