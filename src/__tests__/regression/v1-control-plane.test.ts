/** @jest-environment node */
/**
 * V1 S4: control-plane principal kind and management scopes (decision D2),
 * behind ALLERAC_V1_CONTROL_PLANE_ENABLED.
 */
import '../../__tests__/__mocks__/db';
import pool from '@/app/clients/db';
import { ApiKeyInvalidScopesError, ApiKeyMissingScopeError, ApiKeyService } from '@/app/services/api-keys/api-key.service';
import { isKnownScope } from '@/app/services/api-keys/api-key-scopes';
import { MANAGE_SCOPES, isControlPlaneEnabled } from '@/app/lib/v1-control-plane';
import { GET as manageStatus } from '@/app/api/v1/manage/status/route';

jest.mock('@/app/lib/build-info', () => ({ readBuildInfo: jest.fn(async () => ({ release: 'r', commit: 'c', date: 'd' })) }));

const mockQuery = pool.query as unknown as jest.Mock;
const TOKEN = 'alr_live_' + 'a'.repeat(64);
const original = process.env.ALLERAC_V1_CONTROL_PLANE_ENABLED;

const row = (kind: string | null, scopes: string[]) => ({
  key_id: 'key-id',
  id: 'user-id',
  email: 'admin@example.com',
  name: 'Admin',
  is_admin: true,
  created_at: new Date(),
  scopes,
  principal_id: kind ? 'principal-id' : null,
  principal_name: kind ? 'p' : null,
  principal_kind: kind,
});

function setFlag(on: boolean) {
  if (on) process.env.ALLERAC_V1_CONTROL_PLANE_ENABLED = 'true';
  else delete process.env.ALLERAC_V1_CONTROL_PLANE_ENABLED;
}

let service: ApiKeyService;
beforeEach(() => {
  mockQuery.mockReset();
  service = new ApiKeyService();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  if (original === undefined) delete process.env.ALLERAC_V1_CONTROL_PLANE_ENABLED;
  else process.env.ALLERAC_V1_CONTROL_PLANE_ENABLED = original;
  jest.restoreAllMocks();
});

function authAs(r: ReturnType<typeof row>) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (typeof sql === 'string' && sql.includes('FROM control_api_keys k')) return { rows: [r] };
    return { rows: [], rowCount: 1 };
  });
}

describe('flag and scopes', () => {
  it('is off unless exactly "true"', () => {
    expect(isControlPlaneEnabled({})).toBe(false);
    expect(isControlPlaneEnabled({ ALLERAC_V1_CONTROL_PLANE_ENABLED: '1' })).toBe(false);
    expect(isControlPlaneEnabled({ ALLERAC_V1_CONTROL_PLANE_ENABLED: 'true' })).toBe(true);
  });

  it('treats manage scopes as unknown while off and known while on', () => {
    setFlag(false);
    for (const s of MANAGE_SCOPES) expect(isKnownScope(s)).toBe(false);
    setFlag(true);
    for (const s of MANAGE_SCOPES) expect(isKnownScope(s)).toBe(true);
    expect(isKnownScope('manage:everything')).toBe(false);
  });
});

describe('key creation', () => {
  it('refuses manage scopes for human keys even with the flag on', async () => {
    setFlag(true);
    await expect(service.create({ userId: 'u', name: 'human', scopes: ['manage:status'] }))
      .rejects.toBeInstanceOf(ApiKeyInvalidScopesError);
  });

  it('refuses manage scopes with the flag off', async () => {
    setFlag(false);
    await expect(service.create({ userId: 'u', name: 'cp', scopes: ['manage:status'], principalId: 'p' }))
      .rejects.toBeInstanceOf(ApiKeyInvalidScopesError);
  });

  it('refuses manage scopes for a peer principal', async () => {
    setFlag(true);
    mockQuery.mockResolvedValueOnce({ rows: [{ kind: 'peer' }] });
    await expect(service.create({ userId: 'u', name: 'peer', scopes: ['manage:status'], principalId: 'p' }))
      .rejects.toBeInstanceOf(ApiKeyInvalidScopesError);
  });

  it('allows manage scopes for a control-plane principal', async () => {
    setFlag(true);
    mockQuery
      .mockResolvedValueOnce({ rows: [{ kind: 'control-plane' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'k', user_id: 'u', name: 'cp', token_prefix: 'x', scopes: ['manage:status'], created_at: new Date() }] });
    await expect(service.create({ userId: 'u', name: 'cp', scopes: ['manage:status'], principalId: 'p' })).resolves.toBeDefined();
  });

  it('refuses peer scopes for a control-plane principal', async () => {
    setFlag(true);
    mockQuery.mockResolvedValueOnce({ rows: [{ kind: 'control-plane' }] });
    await expect(service.create({ userId: 'u', name: 'cp', scopes: ['manage:status', 'federation:agents:list'], principalId: 'p' }))
      .rejects.toBeInstanceOf(ApiKeyInvalidScopesError);
  });
});

describe('request-time checks', () => {
  it('grants manage:status to a control-plane key that lists it', async () => {
    setFlag(true);
    authAs(row('control-plane', ['manage:status']));
    await expect(service.validateBearerToken(TOKEN, 'manage:status')).resolves.toMatchObject({ principal: { kind: 'control-plane' } });
  });

  it.each([
    ['human key', null],
    ['peer key', 'peer'],
  ])('denies manage:status to a %s even if the row lists it', async (_label, kind) => {
    setFlag(true);
    authAs(row(kind, ['manage:status', 'chat:write']));
    await expect(service.validateBearerToken(TOKEN, 'manage:status')).rejects.toBeInstanceOf(ApiKeyMissingScopeError);
  });

  it('denies manage:status with the flag off', async () => {
    setFlag(false);
    authAs(row('control-plane', ['manage:status']));
    await expect(service.validateBearerToken(TOKEN, 'manage:status')).rejects.toBeInstanceOf(ApiKeyMissingScopeError);
  });

  it('denies public scopes to a control-plane key', async () => {
    setFlag(true);
    authAs(row('control-plane', ['chat:write', 'manage:status']));
    await expect(service.validateBearerToken(TOKEN, 'chat:write')).rejects.toBeInstanceOf(ApiKeyMissingScopeError);
  });

  it('keeps existing human and peer behavior', async () => {
    setFlag(false);
    authAs(row(null, ['chat:write']));
    await expect(service.validateBearerToken(TOKEN, 'chat:write')).resolves.toBeTruthy();
    authAs(row('peer', ['federation:agents:list']));
    await expect(service.validateBearerToken(TOKEN, 'federation:agents:list')).resolves.toBeTruthy();
  });
});

describe('GET /api/v1/manage/status', () => {
  const req = (auth = true) => new Request('https://unit.example/api/v1/manage/status', {
    headers: auth ? { Authorization: `Bearer ${TOKEN}`, 'X-Allerac-Admin': 'admin@example.com' } : {},
  });

  it('returns 404 with the flag off', async () => {
    setFlag(false);
    expect((await manageStatus(req())).status).toBe(404);
  });

  it('returns status and writes an audit row for a control-plane key', async () => {
    setFlag(true);
    authAs(row('control-plane', ['manage:status']));
    const res = await manageStatus(req());
    expect(res.status).toBe(200);
    expect((await res.json()).data.status).toBe('ok');
    const audit = mockQuery.mock.calls.find(([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO control_plane_audit_log'));
    expect(audit?.[1]).toEqual(expect.arrayContaining(['admin@example.com', 'manage:status', 'ok', 'key-id']));
  });

  it('rejects a human key with 403', async () => {
    setFlag(true);
    authAs(row(null, ['manage:status']));
    expect((await manageStatus(req())).status).toBe(403);
  });

  it('rejects a missing key with 401', async () => {
    setFlag(true);
    expect((await manageStatus(req(false))).status).toBe(401);
  });
});
