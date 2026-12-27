const mockQuery = jest.fn();

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: { query: (...args: unknown[]) => mockQuery(...args) },
}));

import {
  acquireTeamAiLease,
  canAccessPrivateConversation,
  canModifyPrivateConversation,
  deletePrivateConversation,
  getAccessiblePrivateConversation,
  isAiLeaseActive,
  loadPrivateMessages,
  releaseTeamAiLease,
  renamePrivateConversation,
} from '@/app/services/private/private-chat-access';

const OWNER = { id: '11111111-1111-4111-8111-111111111111', is_admin: false };
const OTHER_MEMBER = { id: '22222222-2222-4222-8222-222222222222', is_admin: false };
const ADMIN = { id: '33333333-3333-4333-8333-333333333333', is_admin: true };

const PRIVATE_CONV_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAM_CONV_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeConvRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PRIVATE_CONV_ID,
    user_id: OWNER.id,
    title: 'Secret Private Chat',
    domain_slug: 'chat',
    visibility: 'private',
    ai_lease_until: null,
    created_at: new Date('2026-12-27T12:00:00Z'),
    updated_at: new Date('2026-12-27T12:00:00Z'),
    ...overrides,
  };
}

describe('V2 Private Units — private-chat-access IDOR matrix and lease lock', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  describe('access predicates', () => {
    it('restricts private chats strictly to owner (even admins are denied)', () => {
      const conv = { userId: OWNER.id, visibility: 'private' as const };
      expect(canAccessPrivateConversation(conv, OWNER)).toBe(true);
      expect(canAccessPrivateConversation(conv, OTHER_MEMBER)).toBe(false);
      expect(canAccessPrivateConversation(conv, ADMIN)).toBe(false);

      expect(canModifyPrivateConversation(conv, OWNER)).toBe(true);
      expect(canModifyPrivateConversation(conv, OTHER_MEMBER)).toBe(false);
      expect(canModifyPrivateConversation(conv, ADMIN)).toBe(false);
    });

    it('allows any active user to access team chats, and only creator or admin to modify', () => {
      const conv = { userId: OWNER.id, visibility: 'team' as const };
      expect(canAccessPrivateConversation(conv, OWNER)).toBe(true);
      expect(canAccessPrivateConversation(conv, OTHER_MEMBER)).toBe(true);
      expect(canAccessPrivateConversation(conv, ADMIN)).toBe(true);

      expect(canModifyPrivateConversation(conv, OWNER)).toBe(true);
      expect(canModifyPrivateConversation(conv, OTHER_MEMBER)).toBe(false);
      expect(canModifyPrivateConversation(conv, ADMIN)).toBe(true);
    });
  });

  describe('IDOR enforcement on DB accessors', () => {
    it('returns null (404) for invalid UUID without querying DB', async () => {
      const conv = await getAccessiblePrivateConversation('not-a-uuid', OWNER);
      expect(conv).toBeNull();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('returns null (404) when another member or an admin requests a private conversation', async () => {
      mockQuery.mockResolvedValue({ rows: [makeConvRow()] });

      expect(await getAccessiblePrivateConversation(PRIVATE_CONV_ID, OWNER)).not.toBeNull();
      expect(await getAccessiblePrivateConversation(PRIVATE_CONV_ID, OTHER_MEMBER)).toBeNull();
      expect(await getAccessiblePrivateConversation(PRIVATE_CONV_ID, ADMIN)).toBeNull();
    });

    it('returns null (404) when an admin tries to load messages of another user private chat', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [makeConvRow()] });
      const result = await loadPrivateMessages(PRIVATE_CONV_ID, ADMIN);
      expect(result).toBeNull();
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('returns not_found (404) when an admin tries to rename or delete another user private chat', async () => {
      mockQuery.mockResolvedValue({ rows: [makeConvRow()] });
      expect(await renamePrivateConversation(PRIVATE_CONV_ID, ADMIN, 'Hacked')).toEqual({
        status: 'not_found',
      });
      expect(await deletePrivateConversation(PRIVATE_CONV_ID, ADMIN)).toEqual({
        status: 'not_found',
      });
    });

    it('allows other member to read team chat but returns forbidden (403) on rename/delete', async () => {
      const teamRow = makeConvRow({ id: TEAM_CONV_ID, visibility: 'team', title: 'Sprint Sync' });
      mockQuery.mockResolvedValue({ rows: [teamRow] });

      const accessed = await getAccessiblePrivateConversation(TEAM_CONV_ID, OTHER_MEMBER);
      expect(accessed?.visibility).toBe('team');

      expect(await renamePrivateConversation(TEAM_CONV_ID, OTHER_MEMBER, 'New Title')).toEqual({
        status: 'forbidden',
      });
      expect(await deletePrivateConversation(TEAM_CONV_ID, OTHER_MEMBER)).toEqual({
        status: 'forbidden',
      });
    });

    it('allows admin to rename and delete a team chat', async () => {
      const teamRow = makeConvRow({ id: TEAM_CONV_ID, visibility: 'team', title: 'Sprint Sync' });
      const renamedRow = { ...teamRow, title: 'Renamed Sync' };

      mockQuery
        .mockResolvedValueOnce({ rows: [teamRow] })
        .mockResolvedValueOnce({ rows: [renamedRow] });
      const renamed = await renamePrivateConversation(TEAM_CONV_ID, ADMIN, 'Renamed Sync');
      expect(renamed.status).toBe('ok');
      if (renamed.status === 'ok') {
        expect(renamed.conversation.title).toBe('Renamed Sync');
      }

      mockQuery
        .mockResolvedValueOnce({ rows: [teamRow] })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1 });
      const deleted = await deletePrivateConversation(TEAM_CONV_ID, ADMIN);
      expect(deleted).toEqual({ status: 'ok' });
    });
  });

  describe('team AI concurrency lease lock', () => {
    it('acquires lease atomically when free or expired, and returns null when already held', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: TEAM_CONV_ID }] });
      const acquired = await acquireTeamAiLease(TEAM_CONV_ID, 90);
      expect(acquired).not.toBeNull();
      expect(acquired?.token).toMatch(/^[0-9a-f-]{36}$/i);
      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('ai_lease_until IS NULL OR ai_lease_until < NOW()');
      expect(params[0]).toBe(TEAM_CONV_ID);
      expect(params[2]).toBe(90);

      // Second concurrent call sees 0 rows updated -> returns null (409 ai_busy)
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });
      const busy = await acquireTeamAiLease(TEAM_CONV_ID, 90);
      expect(busy).toBeNull();
    });

    it('releases lease only when ai_lease_token matches', async () => {
      const token = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });
      await releaseTeamAiLease(TEAM_CONV_ID, token);
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('WHERE id = $1 AND ai_lease_token = $2::uuid'),
        [TEAM_CONV_ID, token],
      );
    });

    it('reports aiBusy accurately based on ai_lease_until', () => {
      const now = new Date('2026-12-27T12:00:00Z');
      expect(isAiLeaseActive(null, now)).toBe(false);
      expect(isAiLeaseActive('2026-12-27T11:59:59Z', now)).toBe(false);
      expect(isAiLeaseActive('2026-12-27T12:01:00Z', now)).toBe(true);
    });
  });
});
