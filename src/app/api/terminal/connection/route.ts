import { z } from 'zod';
import { requireCurrentUser, authenticationErrorResponse, ForbiddenError } from '@/app/lib/auth-session';
import { isPrivateOrMisconfigured } from '@/app/lib/v2-private-units';
import { countOtherTerminalUsers, isTerminalConfigured, terminalConfiguration } from '@/app/lib/unit-terminal';
import { requireTerminalUnlock, terminalReauthResponse } from '@/app/lib/terminal-unlock';
import { isTerminalProvider } from '@/app/terminal/providers';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { terminalApiKeyName, terminalApiPolicy } from '@/app/services/terminal/terminal-api-policy';
import { ensureTerminalServiceAccount, findTerminalServiceAccount, managedTerminalKeys, syncTerminalServiceAccountDomains, type ManagedTerminalKey } from '@/app/services/terminal/terminal-service-account';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const metadata = z.object({ connected: z.boolean(), keyId: z.string().uuid().nullable(), scopes: z.array(z.string()), expiresAt: z.string().nullable() });
const connectSchema = z.object({ scopes: z.array(z.string()).max(40).optional(), identity: z.enum(['service', 'self']).optional() }).strict();
const failure = (code: string, error: string, status: number) => Response.json({ error, code }, { status, headers: { 'Cache-Control': 'no-store' } });
const disconnected = { connected: false, keyId: null, scopes: [], expiresAt: null, actingAs: null };
// The CLI can read its own token, so treat it as exposed to the model: keep it short-lived.
const KEY_TTL_DAYS = 7;

/** Who the installed key acts as, for the admin card. Never the token. */
function actingAs(key: ManagedTerminalKey, userId: string) {
  if (key.serviceAccount) return { kind: 'service' as const };
  return { kind: 'user' as const, you: key.userId === userId, name: key.ownerName, email: key.ownerEmail };
}

/**
 * The allerac_unit MCP tools of a shared terminal act as the Unit's terminal
 * service account by default. An admin may instead connect them as
 * themselves (identity "self"): then everyone with terminal access acts as
 * that admin within the chosen scopes. Only admins choose; the token goes to
 * the terminal service and never to the browser.
 */
async function handle(request: Request) {
  try {
    const user = await requireCurrentUser();
    if (isPrivateOrMisconfigured() && !user.is_admin) throw new ForbiddenError('Terminal is not available for members in private mode');
    const provider = new URL(request.url).searchParams.get('provider');
    if (!isTerminalProvider(provider)) return failure('unknown_provider', 'Unknown terminal provider', 400);
    if (!user.is_admin) throw new ForbiddenError('Only admins configure the terminal API connection');
    if (!isTerminalConfigured(provider)) return failure('not_configured', 'Terminal is not configured on this unit', 404);
    if (request.method !== 'GET') {
      const origin = request.headers.get('origin');
      if (!origin || new URL(origin).host !== request.headers.get('host')) throw new ForbiddenError('Invalid origin');
    }
    // Granting API access needs a recent re-authentication; revoking it never does.
    if (request.method === 'POST') await requireTerminalUnlock(user);
    const config = terminalConfiguration(provider);
    const bridge = async (method: string, body?: object) => {
      const response = await fetch(new URL('/api-connection', config.url!), { method, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${config.secret}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!response.ok) throw new Error('Terminal connection unavailable');
      return metadata.parse(await response.json());
    };
    const name = terminalApiKeyName(provider);
    const noStore = { 'Cache-Control': 'no-store' };
    // Each key is revoked as its own owner: the service account or an admin.
    const revoke = (keys: ManagedTerminalKey[]) => Promise.all(keys.map(key => apiKeyService.revoke({ userId: key.userId, keyId: key.id })));
    // Only the service account's domain access follows its keys; an admin's own access is never changed.
    const syncServiceAccount = async () => {
      const serviceUserId = await findTerminalServiceAccount();
      if (serviceUserId) await syncTerminalServiceAccountDomains(serviceUserId);
    };

    if (request.method === 'DELETE') {
      // Revoke first: access stops even if the terminal service is unavailable.
      await revoke(await managedTerminalKeys(provider));
      await syncServiceAccount();
      let bridgeCleared = true;
      try { await bridge('DELETE'); } catch { bridgeCleared = false; }
      return Response.json({ connection: disconnected, bridgeCleared }, { headers: noStore });
    }

    const policy = await terminalApiPolicy(user);
    if (request.method === 'GET') {
      const keys = await managedTerminalKeys(provider);
      const connection = await bridge('GET');
      const key = keys.find(key => key.id === connection.keyId);
      const live = Boolean(key && (!key.expiresAt || key.expiresAt.getTime() > Date.now()));
      return Response.json({
        connection: { ...connection, connected: connection.connected && live, actingAs: live && key ? actingAs(key, user.id) : null },
        options: policy.options,
        baseScopes: policy.baseScopes,
        otherTerminalUsers: await countOtherTerminalUsers(user.id),
      }, { headers: noStore });
    }

    const reader = request.body?.getReader();
    const chunks: Uint8Array[] = []; let size = 0;
    if (reader) while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > 8192) { await reader.cancel(); return failure('request_too_large', 'Request too large', 413); }
      chunks.push(part.value);
    }
    let body;
    try { body = connectSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
    catch { return failure('invalid_request', 'Invalid request', 400); }
    if (!body.success) return failure('invalid_request', 'Invalid request', 400);
    const scopes = [...new Set([...policy.baseScopes, ...(body.data.scopes || [])])];
    if (scopes.some(scope => !policy.allowedScopes.includes(scope))) return failure('scope_not_allowed', 'Access not allowed on this unit', 403);

    const self = body.data.identity === 'self';
    const ownerId = self ? user.id : await ensureTerminalServiceAccount();
    const previous = await managedTerminalKeys(provider);
    const created = await apiKeyService.create({ userId: ownerId, name, scopes, expiresAt: new Date(Date.now() + KEY_TTL_DAYS * 86400_000) });
    let connection;
    try { connection = await bridge('POST', { keyId: created.apiKey.id, token: created.secret, scopes, expiresAt: created.apiKey.expiresAt!.toISOString() }); }
    catch {
      await apiKeyService.revoke({ userId: ownerId, keyId: created.apiKey.id });
      return failure('install_failed', 'Unable to install the connection on the terminal. The new key was revoked.', 503);
    }
    // Rotate only this provider's managed keys, whoever owned them, then match
    // the service account's domain access to its remaining active keys.
    await revoke(previous);
    await syncServiceAccount();
    const owner = self ? { kind: 'user' as const, you: true, name: user.name ?? null, email: user.email } : { kind: 'service' as const };
    return Response.json({ connection: { ...connection, actingAs: owner } }, { status: 201, headers: noStore });
  } catch (error) {
    return terminalReauthResponse(error) || authenticationErrorResponse(error) || failure('connection_unavailable', 'Unable to reach the API connection. Check the terminal service.', 503);
  }
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
