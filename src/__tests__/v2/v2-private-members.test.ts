/** @jest-environment node */
jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: {
    query: jest.fn(),
    connect: jest.fn(),
  },
}));

jest.mock('@/app/lib/auth-session', () => {
  class UnauthorizedError extends Error {}
  class ForbiddenError extends Error {}
  return {
    UnauthorizedError,
    ForbiddenError,
    requireCurrentAdmin: jest.fn(),
    authenticationErrorResponse: jest.fn((err: unknown) => {
      if (err instanceof UnauthorizedError) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (err instanceof ForbiddenError) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      return null;
    }),
  };
});

jest.mock('@/app/services/auth/auth.service', () => ({
  hashSessionToken: jest.fn((t: string) => `hashed_${t}`),
  AuthService: jest.fn().mockImplementation(() => ({
    revokeAllUserSessions: jest.fn(async () => 2),
  })),
}));

import pool from '@/app/clients/db';
import { ForbiddenError, requireCurrentAdmin } from '@/app/lib/auth-session';
import { GET as listMembersRoute } from '@/app/api/v1/private/members/route';
import { POST as inviteMemberRoute } from '@/app/api/v1/private/members/invite/route';
import { POST as resetLinkRoute } from '@/app/api/v1/private/members/[id]/reset-link/route';
import { POST as deactivateRoute } from '@/app/api/v1/private/members/[id]/deactivate/route';
import { POST as reactivateRoute } from '@/app/api/v1/private/members/[id]/reactivate/route';
import { POST as roleRoute } from '@/app/api/v1/private/members/[id]/role/route';
import { POST as revokeSessionsRoute } from '@/app/api/v1/private/members/[id]/revoke-sessions/route';
import { DELETE as revokeInviteRoute } from '@/app/api/v1/private/members/invites/[id]/route';

const mockPool = pool as unknown as { query: jest.Mock; connect: jest.Mock };
const mockRequireCurrentAdmin = requireCurrentAdmin as jest.Mock;

const ADMIN = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'admin@team.local', is_admin: true };
const TARGET_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INVITE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function sameOriginRequest(url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set('Origin', 'http://localhost');
  return new Request(url, { ...init, headers });
}

function makeMockClient(queryImpl: jest.Mock) {
  return {
    query: queryImpl,
    release: jest.fn(),
  };
}

const savedEnv = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...savedEnv };
  process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = 'true';
  process.env.ALLERAC_UNIT_MODE = 'private';
  process.env.APP_URL = 'https://team.allerac.ai';
  mockRequireCurrentAdmin.mockResolvedValue(ADMIN);
});

afterAll(() => {
  process.env = savedEnv;
});

describe('V2 Private Units — /api/v1/private/members* admin APIs (Batch 3)', () => {
  it('returns 404 in public mode on all /api/v1/private/members* endpoints', async () => {
    process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = 'false';
    process.env.ALLERAC_UNIT_MODE = 'public';

    expect((await listMembersRoute()).status).toBe(404);
    expect((await inviteMemberRoute(sameOriginRequest('http://localhost/api/v1/private/members/invite', { method: 'POST' }))).status).toBe(404);
    expect((await resetLinkRoute(sameOriginRequest(`http://localhost/api/v1/private/members/${TARGET_ID}/reset-link`, { method: 'POST' }), { params: Promise.resolve({ id: TARGET_ID }) })).status).toBe(404);
    expect((await deactivateRoute(sameOriginRequest(`http://localhost/api/v1/private/members/${TARGET_ID}/deactivate`, { method: 'POST' }), { params: Promise.resolve({ id: TARGET_ID }) })).status).toBe(404);
    expect((await reactivateRoute(sameOriginRequest(`http://localhost/api/v1/private/members/${TARGET_ID}/reactivate`, { method: 'POST' }), { params: Promise.resolve({ id: TARGET_ID }) })).status).toBe(404);
    expect((await roleRoute(sameOriginRequest(`http://localhost/api/v1/private/members/${TARGET_ID}/role`, { method: 'POST' }), { params: Promise.resolve({ id: TARGET_ID }) })).status).toBe(404);
    expect((await revokeSessionsRoute(sameOriginRequest(`http://localhost/api/v1/private/members/${TARGET_ID}/revoke-sessions`, { method: 'POST' }), { params: Promise.resolve({ id: TARGET_ID }) })).status).toBe(404);
    expect((await revokeInviteRoute(sameOriginRequest(`http://localhost/api/v1/private/members/invites/${INVITE_ID}`, { method: 'DELETE' }), { params: Promise.resolve({ id: INVITE_ID }) })).status).toBe(404);
  });

  it('rejects non-admin members with 403 and cross-origin mutations with 403', async () => {
    mockRequireCurrentAdmin.mockRejectedValue(new ForbiddenError('Admin required'));

    expect((await listMembersRoute()).status).toBe(403);
    expect(
      (
        await inviteMemberRoute(
          sameOriginRequest('http://localhost/api/v1/private/members/invite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'new@team.local' }),
          }),
        )
      ).status,
    ).toBe(403);

    // Cross-origin rejection happens before auth
    mockRequireCurrentAdmin.mockResolvedValue(ADMIN);
    const csrfRes = await inviteMemberRoute(
      new Request('http://localhost/api/v1/private/members/invite', {
        method: 'POST',
        headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'new@team.local' }),
      }),
    );
    expect(csrfRes.status).toBe(403);
  });

  it('GET /api/v1/private/members lists members, open invites (never token_hash), and recent audit', async () => {
    const now = new Date().toISOString();
    mockPool.query
      .mockResolvedValueOnce({
        rows: [
          { id: ADMIN.id, email: ADMIN.email, name: 'Admin', is_admin: true, is_active: true, created_at: now, last_seen_at: now },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: INVITE_ID, email: 'pending@team.local', kind: 'invite', user_id: null, expires_at: now, created_at: now },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: 'audit-1', action: 'invite_created', actor_id: ADMIN.id, target_id: null, detail: {}, at: now, actor_name: 'Admin', target_name: null },
        ],
      });

    const res = await listMembersRoute();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');

    const body = await res.json();
    expect(body.members).toHaveLength(1);
    expect(body.openInvites).toHaveLength(1);
    expect(body.openInvites[0].token_hash).toBeUndefined();
    expect(body.openInvites[0].token).toBeUndefined();
    expect(body.audit).toHaveLength(1);
  });

  it('POST /api/v1/private/members/invite creates a 72h member invite with #fragment link and no-store/no-referrer headers', async () => {
    const clientQuery = jest.fn()
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [] }) // existing user check
      .mockResolvedValueOnce({ rows: [] }) // revoke prior open invite
      .mockResolvedValueOnce({ rows: [{ id: INVITE_ID }] }) // insert invite
      .mockResolvedValueOnce({ rows: [] }) // audit insert
      .mockResolvedValueOnce({}); // COMMIT
    mockPool.connect.mockResolvedValue(makeMockClient(clientQuery));

    const res = await inviteMemberRoute(
      sameOriginRequest('http://localhost/api/v1/private/members/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'NewMember@Team.Local' }),
      }),
    );

    expect(res.status).toBe(201);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');

    const body = await res.json();
    expect(body.role).toBe('member');
    expect(body.email).toBe('newmember@team.local');
    expect(body.inviteLink.startsWith('https://team.allerac.ai/join/private#token=')).toBe(true);
    expect(body.inviteLink).not.toContain('?token=');
  });

  it('POST /api/v1/private/members/[id]/reset-link creates a 1h #fragment password reset link with no-store/no-referrer headers', async () => {
    const clientQuery = jest.fn()
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: TARGET_ID, email: 'member@team.local', is_active: true, is_service_account: false }] }) // user check
      .mockResolvedValueOnce({ rows: [] }) // revoke prior open reset
      .mockResolvedValueOnce({ rows: [{ id: INVITE_ID }] }) // insert reset
      .mockResolvedValueOnce({ rows: [] }) // audit
      .mockResolvedValueOnce({}); // COMMIT
    mockPool.connect.mockResolvedValue(makeMockClient(clientQuery));

    const res = await resetLinkRoute(
      sameOriginRequest(`http://localhost/api/v1/private/members/${TARGET_ID}/reset-link`, { method: 'POST' }),
      { params: Promise.resolve({ id: TARGET_ID }) },
    );

    expect(res.status).toBe(201);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    const body = await res.json();
    expect(body.resetLink.startsWith('https://team.allerac.ai/join/private#token=')).toBe(true);
  });

  it('protects the last active admin on deactivate and demote (409)', async () => {
    // Deactivate last active admin -> 409
    const deactivateQuery = jest.fn()
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: ADMIN.id, is_admin: true, is_active: true, is_service_account: false }] })
      .mockResolvedValueOnce({ rows: [{ cnt: 1 }] })
      .mockResolvedValueOnce({}); // ROLLBACK
    mockPool.connect.mockResolvedValueOnce(makeMockClient(deactivateQuery));

    const deactRes = await deactivateRoute(
      sameOriginRequest(`http://localhost/api/v1/private/members/${ADMIN.id}/deactivate`, { method: 'POST' }),
      { params: Promise.resolve({ id: ADMIN.id }) },
    );
    expect(deactRes.status).toBe(409);

    // Demote last active admin -> 409
    const demoteQuery = jest.fn()
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: ADMIN.id, is_admin: true, is_active: true, is_service_account: false }] })
      .mockResolvedValueOnce({ rows: [{ cnt: 1 }] })
      .mockResolvedValueOnce({}); // ROLLBACK
    mockPool.connect.mockResolvedValueOnce(makeMockClient(demoteQuery));

    const roleRes = await roleRoute(
      sameOriginRequest(`http://localhost/api/v1/private/members/${ADMIN.id}/role`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'member' }),
      }),
      { params: Promise.resolve({ id: ADMIN.id }) },
    );
    expect(roleRes.status).toBe(409);
  });

  it('reactivates member, revokes sessions, and revokes open invites with audit logging', async () => {
    // Reactivate
    const reactQuery = jest.fn()
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: TARGET_ID, is_service_account: false }] })
      .mockResolvedValueOnce({ rows: [] }) // UPDATE users
      .mockResolvedValueOnce({ rows: [] }) // audit
      .mockResolvedValueOnce({}); // COMMIT
    mockPool.connect.mockResolvedValueOnce(makeMockClient(reactQuery));

    const reactRes = await reactivateRoute(
      sameOriginRequest(`http://localhost/api/v1/private/members/${TARGET_ID}/reactivate`, { method: 'POST' }),
      { params: Promise.resolve({ id: TARGET_ID }) },
    );
    expect(reactRes.status).toBe(200);

    // Revoke sessions
    mockPool.query.mockResolvedValueOnce({ rows: [] }); // audit
    const revSessRes = await revokeSessionsRoute(
      sameOriginRequest(`http://localhost/api/v1/private/members/${TARGET_ID}/revoke-sessions`, { method: 'POST' }),
      { params: Promise.resolve({ id: TARGET_ID }) },
    );
    expect(revSessRes.status).toBe(200);
    expect((await revSessRes.json()).revoked).toBe(2);

    // Revoke invite
    const revInvQuery = jest.fn()
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: INVITE_ID, email: 'x@team.local', kind: 'invite', user_id: null }] })
      .mockResolvedValueOnce({ rows: [] }) // audit
      .mockResolvedValueOnce({}); // COMMIT
    mockPool.connect.mockResolvedValueOnce(makeMockClient(revInvQuery));

    const revInvRes = await revokeInviteRoute(
      sameOriginRequest(`http://localhost/api/v1/private/members/invites/${INVITE_ID}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: INVITE_ID }) },
    );
    expect(revInvRes.status).toBe(200);
  });
});
