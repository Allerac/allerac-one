/** @jest-environment node */
import { GET, POST, DELETE } from '@/app/api/terminal/connection/route';
import { requireCurrentUser, UnauthorizedError } from '@/app/lib/auth-session';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { terminalApiPolicy } from '@/app/services/terminal/terminal-api-policy';
import { ensureTerminalServiceAccount, findTerminalServiceAccount, managedTerminalKeys, syncTerminalServiceAccountDomains, type ManagedTerminalKey } from '@/app/services/terminal/terminal-service-account';
import { requireTerminalUnlock, TerminalReauthRequiredError } from '@/app/lib/terminal-unlock';
import { countOtherTerminalUsers } from '@/app/lib/unit-terminal';

jest.mock('@/app/lib/auth-session', () => {
  const errors = jest.requireActual('@/app/lib/auth-errors');
  return { ...errors, requireCurrentUser: jest.fn(), authenticationErrorResponse: (error: unknown) => error instanceof errors.UnauthorizedError ? Response.json({}, { status: 401 }) : error instanceof errors.ForbiddenError ? Response.json({}, { status: 403 }) : null };
});
jest.mock('@/app/services/api-keys/api-key.service', () => ({ apiKeyService: { list: jest.fn(), create: jest.fn(), revoke: jest.fn() } }));
jest.mock('@/app/services/terminal/terminal-api-policy', () => ({ terminalApiKeyName: (provider: string) => `Terminal API · ${provider}`, terminalApiPolicy: jest.fn() }));
jest.mock('@/app/services/terminal/terminal-service-account', () => ({ ensureTerminalServiceAccount: jest.fn(), findTerminalServiceAccount: jest.fn(), managedTerminalKeys: jest.fn(), syncTerminalServiceAccountDomains: jest.fn() }));
jest.mock('@/app/lib/unit-terminal', () => ({ ...jest.requireActual('@/app/lib/unit-terminal'), countOtherTerminalUsers: jest.fn() }));

jest.mock('@/app/lib/terminal-unlock', () => {
  const actual = jest.requireActual('@/app/lib/terminal-unlock');
  return { ...actual, requireTerminalUnlock: jest.fn() };
});

const keyId = '11111111-1111-4111-8111-111111111111';
const token = `alr_live_${'a'.repeat(64)}`;
const service = 'service-account';
const baseScopes = ['profile:read', 'capabilities:read', 'domains:read'];
const metadata = { connected: true, keyId, scopes: baseScopes, expiresAt: new Date(Date.now() + 86400_000).toISOString() };
const originalEnv = { ...process.env };
const originalFetch = global.fetch;
const asUser = (value: object) => jest.mocked(requireCurrentUser).mockResolvedValue(value as Awaited<ReturnType<typeof requireCurrentUser>>);
const managed = (id: string, userId: string, extra: Partial<ManagedTerminalKey> = {}): ManagedTerminalKey => ({ id, userId, expiresAt: null, serviceAccount: userId === service, ownerName: null, ownerEmail: `${userId}@example.test`, ...extra });
const request = (method: string, body?: unknown, origin = 'http://localhost:8080') => new Request('http://localhost:8080/api/terminal/connection?provider=codex', { method, headers: { host: 'localhost:8080', origin }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

beforeEach(() => {
  process.env.CODEX_TERMINAL_SECRET = 's'.repeat(40); delete process.env.CODEX_TERMINAL_URL;
  asUser({ id: 'admin', is_admin: true, name: 'Ana Admin', email: 'ana@example.test' });
  jest.mocked(terminalApiPolicy).mockResolvedValue({ options: [], baseScopes, allowedScopes: [...baseScopes, 'notes:read'] });
  jest.mocked(ensureTerminalServiceAccount).mockResolvedValue(service);
  jest.mocked(findTerminalServiceAccount).mockResolvedValue(service);
  jest.mocked(managedTerminalKeys).mockResolvedValue([]);
  jest.mocked(countOtherTerminalUsers).mockResolvedValue(0);
  jest.mocked(apiKeyService.revoke).mockResolvedValue(true);
  jest.mocked(apiKeyService.create).mockResolvedValue({ apiKey: { id: keyId, expiresAt: new Date(metadata.expiresAt) }, secret: token } as Awaited<ReturnType<typeof apiKeyService.create>>);
  jest.mocked(requireTerminalUnlock).mockResolvedValue(undefined);
  global.fetch = jest.fn().mockImplementation(async () => Response.json({ ...metadata, token }));
});
afterEach(() => { jest.resetAllMocks(); global.fetch = originalFetch; process.env = { ...originalEnv }; });

test('an admin installs a short-lived key of the Unit service account, never exposed to the browser', async () => {
  const response = await POST(request('POST', { scopes: ['notes:read'] }));
  expect(response.status).toBe(201);
  expect(apiKeyService.create).toHaveBeenCalledWith(expect.objectContaining({ userId: service, name: 'Terminal API · codex', scopes: [...baseScopes, 'notes:read'] }));
  expect(global.fetch).toHaveBeenCalledWith(new URL('http://terminal-codex:3016/api-connection'), expect.objectContaining({ body: expect.stringContaining(token) }));
  expect(syncTerminalServiceAccountDomains).toHaveBeenCalledWith(service);
  expect(await response.text()).not.toContain(token);
});
test('rotation revokes only the previous keys of this provider', async () => {
  jest.mocked(managedTerminalKeys).mockResolvedValue([managed('old', service)]);
  await POST(request('POST', {}));
  expect(managedTerminalKeys).toHaveBeenCalledWith('codex');
  expect(apiKeyService.revoke).toHaveBeenCalledTimes(1);
  expect(apiKeyService.revoke).toHaveBeenCalledWith({ userId: service, keyId: 'old' });
});
test('an admin can connect the terminal as themselves; their own domain access is never changed', async () => {
  const response = await POST(request('POST', { scopes: ['notes:read'], identity: 'self' }));
  expect(response.status).toBe(201);
  expect(apiKeyService.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'admin', name: 'Terminal API · codex', scopes: [...baseScopes, 'notes:read'] }));
  expect(ensureTerminalServiceAccount).not.toHaveBeenCalled();
  expect(syncTerminalServiceAccountDomains).toHaveBeenCalledWith(service);
  expect(syncTerminalServiceAccountDomains).not.toHaveBeenCalledWith('admin');
  const body = await response.text();
  expect(body).not.toContain(token);
  expect(JSON.parse(body)).toMatchObject({ connection: { actingAs: { kind: 'user', you: true, email: 'ana@example.test' } } });
});
test('switching who the API acts as revokes the previous key as its own owner', async () => {
  jest.mocked(managedTerminalKeys).mockResolvedValue([managed('svc-old', service)]);
  await POST(request('POST', { identity: 'self' }));
  expect(apiKeyService.revoke).toHaveBeenCalledWith({ userId: service, keyId: 'svc-old' });
  jest.mocked(apiKeyService.revoke).mockClear();
  jest.mocked(managedTerminalKeys).mockResolvedValue([managed('admin-old', 'admin')]);
  await POST(request('POST', { identity: 'service' }));
  expect(apiKeyService.create).toHaveBeenLastCalledWith(expect.objectContaining({ userId: service }));
  expect(apiKeyService.revoke).toHaveBeenCalledWith({ userId: 'admin', keyId: 'admin-old' });
});
test('a personal key that fails to install is revoked from its owner', async () => {
  jest.mocked(global.fetch).mockRejectedValue(new Error('terminal offline'));
  expect((await POST(request('POST', { identity: 'self' }))).status).toBe(503);
  expect(apiKeyService.revoke).toHaveBeenCalledWith({ userId: 'admin', keyId });
});
test('rejects an unknown identity', async () => {
  expect((await POST(request('POST', { identity: 'root' }))).status).toBe(400);
  expect(apiKeyService.create).not.toHaveBeenCalled();
});
test('the card learns who the key acts as and how many other people use the terminal', async () => {
  jest.mocked(managedTerminalKeys).mockResolvedValue([managed(keyId, 'other-admin', { ownerName: 'Bea' })]);
  jest.mocked(countOtherTerminalUsers).mockResolvedValue(2);
  const response = await GET(request('GET'));
  const body = await response.text();
  expect(body).not.toContain(token);
  expect(JSON.parse(body)).toMatchObject({ connection: { connected: true, actingAs: { kind: 'user', you: false, name: 'Bea' } }, otherTerminalUsers: 2 });
  expect(countOtherTerminalUsers).toHaveBeenCalledWith('admin');
  jest.mocked(managedTerminalKeys).mockResolvedValue([managed(keyId, service)]);
  expect(await (await GET(request('GET'))).json()).toMatchObject({ connection: { actingAs: { kind: 'service' } } });
});
test('does not grant scopes outside the policy', async () => {
  expect((await POST(request('POST', { scopes: ['email:write'] }))).status).toBe(403);
  expect(apiKeyService.create).not.toHaveBeenCalled();
});
test('only admins configure it, with same-origin consent', async () => {
  expect((await POST(request('POST', {}, 'http://evil.test'))).status).toBe(403);
  asUser({ id: 'member', is_admin: false });
  expect((await GET(request('GET'))).status).toBe(403);
  expect((await POST(request('POST', {}))).status).toBe(403);
  jest.mocked(requireCurrentUser).mockRejectedValue(new UnauthorizedError());
  expect((await DELETE(request('DELETE'))).status).toBe(401);
  expect(apiKeyService.create).not.toHaveBeenCalled();
  expect(ensureTerminalServiceAccount).not.toHaveBeenCalled();
});
test('revokes a newly created key if installing it fails', async () => {
  jest.mocked(global.fetch).mockRejectedValue(new Error('terminal offline'));
  expect((await POST(request('POST', {}))).status).toBe(503);
  expect(apiKeyService.revoke).toHaveBeenCalledWith({ userId: service, keyId });
});
test('disconnect revokes every managed key of the provider, whoever owns it, even when the terminal is offline', async () => {
  jest.mocked(managedTerminalKeys).mockResolvedValue([managed(keyId, service), managed('personal', 'admin')]);
  jest.mocked(global.fetch).mockRejectedValue(new Error('offline'));
  const response = await DELETE(request('DELETE'));
  expect(response.status).toBe(200); expect(apiKeyService.revoke).toHaveBeenCalledTimes(2);
  expect(apiKeyService.revoke).toHaveBeenCalledWith({ userId: service, keyId });
  expect(apiKeyService.revoke).toHaveBeenCalledWith({ userId: 'admin', keyId: 'personal' });
  expect(syncTerminalServiceAccountDomains).toHaveBeenCalledWith(service);
  expect(await response.json()).toMatchObject({ connection: { connected: false }, bridgeCleared: false });
});
test('reports a revoked or missing key as disconnected and does not create the account on read', async () => {
  jest.mocked(findTerminalServiceAccount).mockResolvedValue(null);
  const response = await GET(request('GET'));
  expect(await response.json()).toMatchObject({ connection: { connected: false, actingAs: null } });
  expect(ensureTerminalServiceAccount).not.toHaveBeenCalled();
});
test('an unconfigured provider is not available', async () => {
  delete process.env.CODEX_TERMINAL_SECRET;
  expect((await GET(request('GET'))).status).toBe(404);
});

test('granting API access requires a recent re-authentication, revoking does not', async () => {
  jest.mocked(requireTerminalUnlock).mockRejectedValue(new TerminalReauthRequiredError());
  const response = await POST(request('POST', {}));
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ code: 'reauth_required' });
  expect(apiKeyService.create).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
  expect((await DELETE(request('DELETE'))).status).toBe(200);
  expect((await GET(request('GET'))).status).toBe(200);
});
