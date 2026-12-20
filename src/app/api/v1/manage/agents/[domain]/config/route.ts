import { z } from 'zod';
import { apiAuthError, apiData, apiError, apiInternalError } from '@/app/api/v1/_lib/responses';
import { requireReleaseAdmin } from '../_lib';
import { loadAgentConfigData, saveAgentConfigData } from '@/app/lib/v1-agent-page';

export const dynamic = 'force-dynamic';

const putSchema = z.object({
  tools: z.record(z.string(), z.boolean()).optional(),
  rules: z.object({
    forbiddenTopics: z.string().max(4000).optional(),
    language: z.string().max(100).optional(),
    piinoProtection: z.boolean().optional(),
    dontKnowMessage: z.string().max(2000).optional(),
    ragOnly: z.boolean().optional(),
  }).optional(),
  model: z.object({
    primaryModelId: z.string().min(1).max(200).nullable().optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    maxTokens: z.number().int().min(64).max(128000).nullable().optional(),
  }).optional(),
});

export async function GET(_request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  try {
    const { domain } = await ctx.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    return apiData({ config: await loadAgentConfigData(domain, admin.id) });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('GET agent config failed', e);
  }
}

export async function PUT(request: Request, ctx: { params: Promise<{ domain: string }> }): Promise<Response> {
  try {
    const { domain } = await ctx.params;
    const admin = await requireReleaseAdmin(domain);
    if (admin instanceof Response) return admin;
    const parsed = putSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError('validation_error', 'Invalid config payload', 400, parsed.error.flatten());
    const config = await saveAgentConfigData(domain, admin.id, parsed.data);
    return apiData({ config });
  } catch (e) {
    return apiAuthError(e) ?? apiInternalError('PUT agent config failed', e);
  }
}
