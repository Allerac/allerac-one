import pool from '@/app/clients/db';
import { AuthService } from '@/app/services/auth/auth.service';
import {
  buildPrivateJoinLink,
  consumePrivateInviteOrReset,
  createPrivateMemberInvite,
  deactivatePrivateMember,
  generatePrivateInviteToken,
  hashPrivateInviteToken,
  setPrivateMemberRole,
} from '@/app/services/private/private-invites.service';
import { prehashPassword } from '@/app/lib/password-prehash';

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: {
    query: jest.fn(),
    connect: jest.fn(),
  },
}));

const mockQuery = pool.query as jest.Mock;
const mockConnect = pool.connect as jest.Mock;

describe('V2 Private Units — invites, resets, and session hardening', () => {
  const origMode = process.env.ALLERAC_UNIT_MODE;
  const origFlag = process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ALLERAC_UNIT_MODE = 'private';
    process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = 'true';
  });

  afterAll(() => {
    if (origMode === undefined) delete process.env.ALLERAC_UNIT_MODE;
    else process.env.ALLERAC_UNIT_MODE = origMode;
    if (origFlag === undefined) delete process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED;
    else process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = origFlag;
  });

  it('generates 32-byte base64url tokens, stores only SHA-256 hash, and builds fragment-only join URLs', async () => {
    const token = generatePrivateInviteToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const hash = hashPrivateInviteToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(token);

    const url = buildPrivateJoinLink('https://team.allerac.ai/', token);
    expect(url).toBe(`https://team.allerac.ai/join/private#token=${token}`);
    expect(url).not.toContain('?token=');

    const client = { query: jest.fn(), release: jest.fn() };
    mockConnect.mockResolvedValue(client);
    client.query
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [] }) // existing user check
      .mockResolvedValueOnce({ rows: [] }) // revoke prior open invites
      .mockResolvedValueOnce({ rows: [{ id: 'inv-1' }] }) // INSERT unit_invites
      .mockResolvedValueOnce({ rows: [] }) // audit
      .mockResolvedValueOnce({ rows: [] }); // COMMIT

    const res = await createPrivateMemberInvite({ email: ' Alice@Example.com ', createdBy: 'admin-1' });
    expect(res.success).toBe(true);
    if (!res.success) return;

    expect(res.email).toBe('alice@example.com');
    const insertCall = client.query.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO unit_invites'),
    );
    expect(insertCall).toBeDefined();
    // Plaintext token must NEVER appear in DB parameters; only its SHA-256 hash
    expect(insertCall[1]).not.toContain(res.token);
    expect(insertCall[1][0]).toBe(hashPrivateInviteToken(res.token));
    expect(insertCall[1][1]).toBe('alice@example.com');
  });

  it('atomically consumes an invite once and always creates a non-admin member', async () => {
    const client = { query: jest.fn(), release: jest.fn() };
    mockConnect.mockResolvedValue(client);
    const prehash = await prehashPassword('correct horse battery staple');

    client.query
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({
        rows: [{ id: 'inv-1', email: 'member@example.com', role: 'member', kind: 'invite', user_id: null, created_by: 'admin-1' }],
      }) // atomic UPDATE ... RETURNING
      .mockResolvedValueOnce({ rows: [] }) // existing user check
      .mockResolvedValueOnce({
        rows: [{ id: 'user-2', email: 'member@example.com', name: 'Bob', is_admin: false, created_at: new Date() }],
      }) // INSERT users
      .mockResolvedValueOnce({ rows: [] }) // audit
      .mockResolvedValueOnce({ rows: [] }) // INSERT user_sessions
      .mockResolvedValueOnce({ rows: [] }); // COMMIT

    const first = await consumePrivateInviteOrReset({
      token: generatePrivateInviteToken(),
      passwordPrehash: prehash,
      name: 'Bob',
    });
    expect(first.success).toBe(true);
    if (first.success) {
      expect(first.user.is_admin).toBe(false);
    }

    // Second attempt with already-consumed token: UPDATE returns 0 rows
    const client2 = { query: jest.fn(), release: jest.fn() };
    mockConnect.mockResolvedValue(client2);
    client2.query
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [] }) // UPDATE returns 0 rows
      .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

    const second = await consumePrivateInviteOrReset({
      token: generatePrivateInviteToken(),
      passwordPrehash: prehash,
      name: 'Bob',
    });
    expect(second.success).toBe(false);
  });

  it('protects the last active admin from demotion and deactivation', async () => {
    const client = { query: jest.fn(), release: jest.fn() };
    mockConnect.mockResolvedValue(client);

    client.query
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: 'admin-1', is_admin: true, is_active: true, is_service_account: false }] })
      .mockResolvedValueOnce({ rows: [{ cnt: 1 }] })
      .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

    const demote = await setPrivateMemberRole({ targetUserId: 'admin-1', role: 'member', actorId: 'admin-1' });
    expect(demote).toEqual({ success: false, error: 'Cannot demote the last active admin' });

    const client2 = { query: jest.fn(), release: jest.fn() };
    mockConnect.mockResolvedValue(client2);
    client2.query
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: 'admin-1', is_admin: true, is_active: true, is_service_account: false }] })
      .mockResolvedValueOnce({ rows: [{ cnt: 1 }] })
      .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

    const deact = await deactivatePrivateMember({ targetUserId: 'admin-1', actorId: 'admin-1' });
    expect(deact).toEqual({ success: false, error: 'Cannot deactivate the last active admin' });
  });

  it('enforces 12h idle timeout and 7d max age on private sessions, and touches last_seen_at', async () => {
    const auth = new AuthService();
    const now = Date.now();

    // Idle > 12h -> rejected and deleted
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'u-1',
            email: 'a@b.com',
            name: 'A',
            is_admin: false,
            created_at: new Date(),
            session_id: 's-idle',
            session_created_at: new Date(now - 24 * 3600 * 1000),
            session_last_seen_at: new Date(now - 13 * 3600 * 1000),
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    expect(await auth.validateSession('raw-token')).toBeNull();
    expect(mockQuery).toHaveBeenCalledWith('DELETE FROM user_sessions WHERE id = $1', ['s-idle']);

    // Older than 7d -> rejected and deleted even if recently seen
    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'u-1',
            email: 'a@b.com',
            name: 'A',
            is_admin: false,
            created_at: new Date(),
            session_id: 's-old',
            session_created_at: new Date(now - 8 * 24 * 3600 * 1000),
            session_last_seen_at: new Date(now - 5 * 60 * 1000),
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    expect(await auth.validateSession('raw-token')).toBeNull();
    expect(mockQuery).toHaveBeenCalledWith('DELETE FROM user_sessions WHERE id = $1', ['s-old']);

    // Active within 12h idle and 7d max, last_seen > 1m ago -> accepted and touched
    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'u-1',
            email: 'a@b.com',
            name: 'A',
            is_admin: false,
            created_at: new Date(),
            session_id: 's-ok',
            session_created_at: new Date(now - 2 * 3600 * 1000),
            session_last_seen_at: new Date(now - 5 * 60 * 1000),
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const user = await auth.validateSession('raw-token');
    expect(user?.id).toBe('u-1');
    expect(mockQuery).toHaveBeenCalledWith(
      'UPDATE user_sessions SET last_seen_at = NOW() WHERE id = $1',
      ['s-ok'],
    );
  });

  it('blocks register (non-first-user), loginWithGoogle, and legacy consumeInviteToken in private mode', async () => {
    const auth = new AuthService();

    // register when users already exist
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // no existing email
      .mockResolvedValueOnce({ rows: [{ count: '1' }] }); // not first user
    const reg = await auth.register('new@example.com', 'a'.repeat(64));
    expect(reg.success).toBe(false);

    const gRes = await auth.loginWithGoogle('gid-1', 'new@example.com', 'New');
    expect(gRes.success).toBe(false);

    const invRes = await auth.consumeInviteToken('tok', 'u-1', 'new@example.com');
    expect(invRes.success).toBe(false);
  });
});
