/** @jest-environment node */
import pool from '@/app/clients/db';
import { GET as getMonitorConversations } from '@/app/api/v1/monitor/conversations/route';
import { GET as getMonitorConversationById } from '@/app/api/v1/monitor/conversations/[id]/route';
import { POST as postMonitorFlag } from '@/app/api/v1/monitor/flags/route';
import { POST as postFlagImprovement } from '@/app/api/v1/monitor/flags/[id]/improvement/route';
import {
  flagMessage,
  getMonitorConversation,
  listMonitorConversations,
  sendFlagToImprovementChat,
} from '@/app/lib/v1-traces';
import { downloadBackup, isBackupDownloadAllowed } from '@/app/actions/backup';
import { requireApiPrincipal } from '@/app/api/v1/_lib/auth';
import { UnauthorizedError } from '@/app/lib/auth-errors';

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: {
    query: jest.fn(),
  },
}));

jest.mock('@/app/lib/auth-session', () => ({
  requireCurrentAdmin: jest.fn().mockResolvedValue({
    id: 'admin-1',
    email: 'admin@example.com',
    name: 'Admin',
    is_admin: true,
    created_at: new Date(),
  }),
  requireCurrentUser: jest.fn().mockResolvedValue({
    id: 'member-1',
    email: 'member@example.com',
    name: 'Member',
    is_admin: false,
    created_at: new Date(),
  }),
  assertDomainAccess: jest.fn(),
  UnauthorizedError: jest.requireActual('@/app/lib/auth-errors').UnauthorizedError,
  ForbiddenError: jest.requireActual('@/app/lib/auth-errors').ForbiddenError,
  authenticationErrorResponse: jest.fn(() => null),
}));

jest.mock('@/app/api/v1/monitor/_lib', () => ({
  requireMonitorAdmin: jest.fn().mockResolvedValue({
    id: 'admin-1',
    email: 'admin@example.com',
    name: 'Admin',
    is_admin: true,
  }),
  UUID: /^[0-9a-f-]{36}$/i,
}));

const mockQuery = pool.query as jest.Mock;

describe('V2 Private Units — strict privacy lockdown (Monitor, flags, backups, Bearer keys)', () => {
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

  it('drops per-conversation Monitor rows and returns 404 on conversation detail in private mode', async () => {
    expect(await listMonitorConversations({ domain: 'chat' })).toEqual([]);
    expect(await getMonitorConversation('00000000-0000-4000-8000-000000000001')).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();

    const listRes = await getMonitorConversations(
      new Request('https://team.allerac.ai/api/v1/monitor/conversations'),
    );
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.data.conversations).toEqual([]);
    expect(listBody.data.privateMode).toBe(true);

    const detailRes = await getMonitorConversationById(
      new Request('https://team.allerac.ai/api/v1/monitor/conversations/00000000-0000-4000-8000-000000000001'),
      { params: Promise.resolve({ id: '00000000-0000-4000-8000-000000000001' }) },
    );
    expect(detailRes.status).toBe(404);
  });

  it('disables flags and sendFlagToImprovementChat in private mode', async () => {
    expect(await flagMessage('00000000-0000-4000-8000-000000000001', 'note', 'admin-1')).toBeNull();
    expect(await sendFlagToImprovementChat('00000000-0000-4000-8000-000000000001', 'admin-1')).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();

    const flagRes = await postMonitorFlag(
      new Request('https://team.allerac.ai/api/v1/monitor/flags', { method: 'POST' }),
    );
    expect(flagRes.status).toBe(403);

    const impRes = await postFlagImprovement(
      new Request('https://team.allerac.ai/api/v1/monitor/flags/00000000-0000-4000-8000-000000000001/improvement', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: '00000000-0000-4000-8000-000000000001' }) },
    );
    expect(impRes.status).toBe(403);
  });

  it('disables downloadBackup in private mode and audits the blocked attempt', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await isBackupDownloadAllowed()).toBe(false);

    const res = await downloadBackup('allerac-backup-2026-12-27.sql');
    expect(res).toEqual({
      success: false,
      message: 'Backup downloads are disabled in private mode',
    });
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO unit_member_audit'),
      expect.arrayContaining(['admin-1', null, 'backup_download_blocked']),
    );
  });

  it('enforces no-referrer, no-store, CSRF, and 404-when-public on /api/v1/private/invites/* routes', async () => {
    const { POST: previewPost } = await import('@/app/api/v1/private/invites/preview/route');
    const { POST: acceptPost } = await import('@/app/api/v1/private/invites/accept/route');

    // Cross-origin rejected with 403
    const crossRes = await previewPost(
      new Request('https://team.allerac.ai/api/v1/private/invites/preview', {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'a'.repeat(43) }),
      }),
    );
    expect(crossRes.status).toBe(403);

    // Same-origin invalid token -> 400 + Referrer-Policy: no-referrer + Cache-Control: no-store
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const invalidRes = await previewPost(
      new Request('https://team.allerac.ai/api/v1/private/invites/preview', {
        method: 'POST',
        headers: { origin: 'https://team.allerac.ai', 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'a'.repeat(43) }),
      }),
    );
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(invalidRes.headers.get('cache-control')).toBe('no-store');

    // Public mode -> 404
    process.env.ALLERAC_UNIT_MODE = 'public';
    const pubRes = await acceptPost(
      new Request('https://team.allerac.ai/api/v1/private/invites/accept', {
        method: 'POST',
        headers: { origin: 'https://team.allerac.ai', 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'a'.repeat(43), password: 'b'.repeat(64) }),
      }),
    );
    expect(pubRes.status).toBe(404);
  });

  it('rejects Bearer API keys with 401 UnauthorizedError in private and misconfigured modes', async () => {
    const req = new Request('https://team.allerac.ai/api/v1/conversations', {
      headers: { Authorization: 'Bearer ak_live_secret_token' },
    });
    await expect(requireApiPrincipal('conversations:read', req)).rejects.toThrow(UnauthorizedError);

    // Misconfigured: private mode with flag off -> still fails closed!
    process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = 'false';
    await expect(requireApiPrincipal('conversations:read', req)).rejects.toThrow(UnauthorizedError);
  });
});
