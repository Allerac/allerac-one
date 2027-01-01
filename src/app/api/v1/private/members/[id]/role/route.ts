import { z } from 'zod';
import { isValidUuid } from '@/app/services/private/private-chat-access';
import { setPrivateMemberRole } from '@/app/services/private/private-invites.service';
import { runPrivateMembersMutation } from '../../_helpers';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };

const roleSchema = z.object({
  role: z.enum(['admin', 'member']),
});

export async function POST(request: Request, context: Context): Promise<Response> {
  return runPrivateMembersMutation(
    request,
    async (admin) => {
      const { id } = await context.params;
      if (!isValidUuid(id)) {
        return Response.json({ error: 'Invalid member id' }, { status: 400 });
      }
      const body = await request.json().catch(() => null);
      const parsed = roleSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json({ error: 'Role must be "admin" or "member".' }, { status: 400 });
      }

      const result = await setPrivateMemberRole({
        targetUserId: id,
        role: parsed.data.role,
        actorId: admin.id,
      });
      if (!result.success) {
        const status = result.error.toLowerCase().includes('not found') ? 404 : 409;
        return Response.json({ error: result.error }, { status });
      }
      return Response.json({ role: parsed.data.role });
    },
    'POST role',
  );
}
