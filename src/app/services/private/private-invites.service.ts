import crypto from 'crypto';
import type { PoolClient } from 'pg';
import pool from '@/app/clients/db';
import { AuthService, hashSessionToken, type User } from '@/app/services/auth/auth.service';
import { isPrehashedPassword } from '@/app/lib/password-prehash';

const authService = new AuthService();

export const PRIVATE_INVITE_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours
export const PRIVATE_RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
const SESSION_EXPIRY_DAYS = 7;

export const EXPIRED_OR_USED_INVITE_MESSAGE =
  'This invite link has expired or was already used. Ask your workspace admin for a new one.';

export type PrivateInviteKind = 'invite' | 'password_reset';

export type MemberAuditAction =
  | 'invite_created'
  | 'invite_revoked'
  | 'invite_accepted'
  | 'role_changed'
  | 'deactivated'
  | 'reactivated'
  | 'reset_link_created'
  | 'sessions_revoked'
  | 'backup_created'
  | 'backup_download_blocked'
  | 'knowledge_uploaded'
  | 'knowledge_deleted';

export function normalizeInviteEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Generate a 32-byte base64url token (never stored in plaintext). */
export function generatePrivateInviteToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** SHA-256 hex digest stored in unit_invites.token_hash. */
export function hashPrivateInviteToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function recordMemberAudit(
  queryable: Pick<PoolClient, 'query'>,
  input: {
    actorId: string | null;
    targetId: string | null;
    action: MemberAuditAction;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await queryable.query(
    `INSERT INTO unit_member_audit (actor_id, target_id, action, detail)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [input.actorId, input.targetId, input.action, JSON.stringify(input.detail ?? {})],
  );
}

export function buildPrivateJoinLink(baseUrl: string, token: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return `${cleanBase}/join/private#token=${encodeURIComponent(token)}`;
}

/**
 * Create a one-time member invite (always role = 'member', 72 h TTL).
 * Re-inviting an email revokes any previous open invite for that email.
 */
export async function createPrivateMemberInvite(input: {
  email: string;
  createdBy: string;
}): Promise<
  | { success: true; inviteId: string; email: string; token: string; expiresAt: Date }
  | { success: false; error: string }
> {
  const email = normalizeInviteEmail(input.email);
  if (!email || !email.includes('@')) {
    return { success: false, error: 'Invalid email address' };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [email],
    );
    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'A user with this email already exists' };
    }

    await client.query(
      `UPDATE unit_invites
       SET revoked_at = NOW()
       WHERE email = $1 AND kind = 'invite' AND accepted_at IS NULL AND revoked_at IS NULL`,
      [email],
    );

    const token = generatePrivateInviteToken();
    const tokenHash = hashPrivateInviteToken(token);
    const expiresAt = new Date(Date.now() + PRIVATE_INVITE_TTL_MS);

    const inserted = await client.query(
      `INSERT INTO unit_invites (token_hash, email, role, kind, expires_at, created_by)
       VALUES ($1, $2, 'member', 'invite', $3, $4)
       RETURNING id`,
      [tokenHash, email, expiresAt, input.createdBy],
    );

    await recordMemberAudit(client, {
      actorId: input.createdBy,
      targetId: null,
      action: 'invite_created',
      detail: { email, role: 'member', inviteId: inserted.rows[0].id },
    });

    await client.query('COMMIT');
    return {
      success: true,
      inviteId: inserted.rows[0].id,
      email,
      token,
      expiresAt,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[private-invites] createPrivateMemberInvite failed:', error);
    return { success: false, error: 'Failed to create invite' };
  } finally {
    client.release();
  }
}

/**
 * Create a one-time password reset link (1 h TTL, at most 1 open reset per user).
 */
export async function createPrivatePasswordResetLink(input: {
  userId: string;
  createdBy: string;
}): Promise<
  | { success: true; resetId: string; email: string; token: string; expiresAt: Date }
  | { success: false; error: string }
> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const userRes = await client.query(
      'SELECT id, email, is_active, is_service_account FROM users WHERE id = $1 LIMIT 1',
      [input.userId],
    );
    const user = userRes.rows[0];
    if (!user || !user.is_active || user.is_service_account) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Active user not found' };
    }

    await client.query(
      `UPDATE unit_invites
       SET revoked_at = NOW()
       WHERE user_id = $1 AND kind = 'password_reset' AND accepted_at IS NULL AND revoked_at IS NULL`,
      [user.id],
    );

    const token = generatePrivateInviteToken();
    const tokenHash = hashPrivateInviteToken(token);
    const expiresAt = new Date(Date.now() + PRIVATE_RESET_TTL_MS);
    const email = normalizeInviteEmail(user.email);

    const inserted = await client.query(
      `INSERT INTO unit_invites (token_hash, email, role, kind, user_id, expires_at, created_by)
       VALUES ($1, $2, 'member', 'password_reset', $3, $4, $5)
       RETURNING id`,
      [tokenHash, email, user.id, expiresAt, input.createdBy],
    );

    await recordMemberAudit(client, {
      actorId: input.createdBy,
      targetId: user.id,
      action: 'reset_link_created',
      detail: { resetId: inserted.rows[0].id },
    });

    await client.query('COMMIT');
    return {
      success: true,
      resetId: inserted.rows[0].id,
      email,
      token,
      expiresAt,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[private-invites] createPrivatePasswordResetLink failed:', error);
    return { success: false, error: 'Failed to create reset link' };
  } finally {
    client.release();
  }
}

export async function previewPrivateInvite(token: string): Promise<
  | { valid: true; kind: PrivateInviteKind; email: string; expiresAt: string }
  | { valid: false; error: string }
> {
  if (!token || token.length < 16 || token.length > 256) {
    return { valid: false, error: EXPIRED_OR_USED_INVITE_MESSAGE };
  }

  const tokenHash = hashPrivateInviteToken(token);
  const res = await pool.query(
    `SELECT kind, email, expires_at, accepted_at, revoked_at
     FROM unit_invites
     WHERE token_hash = $1
     LIMIT 1`,
    [tokenHash],
  );
  const row = res.rows[0];
  if (!row || row.accepted_at || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) {
    return { valid: false, error: EXPIRED_OR_USED_INVITE_MESSAGE };
  }

  return {
    valid: true,
    kind: row.kind as PrivateInviteKind,
    email: row.email,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/**
 * Atomically consume an invite or password_reset token inside a transaction.
 * Invites always create a 'member' account (is_admin = false).
 * Password resets update the password, remove other resets, and revoke all prior sessions.
 */
export async function consumePrivateInviteOrReset(input: {
  token: string;
  passwordPrehash: string;
  name?: string;
}): Promise<
  | { success: true; kind: PrivateInviteKind; user: User; session: { token: string; expiresAt: Date } }
  | { success: false; error: string }
> {
  if (!input.token || input.token.length < 16 || input.token.length > 256) {
    return { success: false, error: EXPIRED_OR_USED_INVITE_MESSAGE };
  }
  if (!isPrehashedPassword(input.passwordPrehash)) {
    return { success: false, error: 'Unsupported password format. Please reload the page and try again.' };
  }

  const tokenHash = hashPrivateInviteToken(input.token);
  const bcryptHash = await authService.hashPassword(input.passwordPrehash);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Atomic single-use consume
    const consumed = await client.query(
      `UPDATE unit_invites
       SET accepted_at = NOW()
       WHERE token_hash = $1
         AND accepted_at IS NULL
         AND revoked_at IS NULL
         AND expires_at > NOW()
       RETURNING id, email, role, kind, user_id, created_by`,
      [tokenHash],
    );

    if (consumed.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: EXPIRED_OR_USED_INVITE_MESSAGE };
    }

    const invite = consumed.rows[0];
    const kind = invite.kind as PrivateInviteKind;
    let user: User;

    if (kind === 'invite') {
      const existing = await client.query(
        'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1',
        [normalizeInviteEmail(invite.email)],
      );
      if (existing.rows.length > 0) {
        await client.query('ROLLBACK');
        return { success: false, error: 'An account with this email already exists.' };
      }

      const cleanName = input.name?.trim().slice(0, 120) || null;
      // Nobody is invited directly as admin: always is_admin = false.
      const created = await client.query(
        `INSERT INTO users (email, password_hash, password_hash_version, name, is_admin, is_active, is_service_account)
         VALUES ($1, $2, 2, $3, false, true, false)
         RETURNING id, email, name, is_admin, created_at`,
        [normalizeInviteEmail(invite.email), bcryptHash, cleanName],
      );
      user = created.rows[0] as User;

      await recordMemberAudit(client, {
        actorId: user.id,
        targetId: user.id,
        action: 'invite_accepted',
        detail: { inviteId: invite.id, email: user.email },
      });
    } else {
      if (!invite.user_id) {
        await client.query('ROLLBACK');
        return { success: false, error: EXPIRED_OR_USED_INVITE_MESSAGE };
      }

      const updated = await client.query(
        `UPDATE users
         SET password_hash = $1, password_hash_version = 2
         WHERE id = $2 AND is_active = true AND is_service_account = false
         RETURNING id, email, name, is_admin, created_at`,
        [bcryptHash, invite.user_id],
      );
      if (updated.rows.length === 0) {
        await client.query('ROLLBACK');
        return { success: false, error: EXPIRED_OR_USED_INVITE_MESSAGE };
      }
      user = updated.rows[0] as User;

      // Clear any remaining password_reset rows and revoke all existing sessions.
      await client.query(
        `DELETE FROM unit_invites WHERE user_id = $1 AND kind = 'password_reset' AND id <> $2`,
        [user.id, invite.id],
      );
      await client.query('DELETE FROM user_sessions WHERE user_id = $1', [user.id]);

      await recordMemberAudit(client, {
        actorId: user.id,
        targetId: user.id,
        action: 'sessions_revoked',
        detail: { reason: 'password_reset' },
      });
    }

    // Create fresh session inside the same transaction
    const sessionToken = authService.generateSessionToken();
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + SESSION_EXPIRY_DAYS);

    await client.query(
      `INSERT INTO user_sessions (user_id, token, expires_at, last_seen_at)
       VALUES ($1, $2, $3, NOW())`,
      [user.id, hashSessionToken(sessionToken), expiresAt],
    );

    await client.query('COMMIT');
    return {
      success: true,
      kind,
      user,
      session: { token: sessionToken, expiresAt },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[private-invites] consumePrivateInviteOrReset failed:', error);
    return { success: false, error: 'Could not complete setup. Please try again.' };
  } finally {
    client.release();
  }
}

/**
 * Promote or demote a member's role (admin <-> member), protecting the last active admin.
 */
export async function setPrivateMemberRole(input: {
  targetUserId: string;
  role: 'admin' | 'member';
  actorId: string;
}): Promise<{ success: true } | { success: false; error: string }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const targetRes = await client.query(
      'SELECT id, is_admin, is_active, is_service_account FROM users WHERE id = $1 FOR UPDATE',
      [input.targetUserId],
    );
    const target = targetRes.rows[0];
    if (!target || target.is_service_account) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Member not found' };
    }

    const nextIsAdmin = input.role === 'admin';
    if (target.is_admin && !nextIsAdmin && target.is_active) {
      const adminCount = await client.query(
        'SELECT COUNT(*)::int AS cnt FROM users WHERE is_admin = true AND is_active = true AND is_service_account = false',
      );
      if (Number(adminCount.rows[0]?.cnt ?? 0) <= 1) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Cannot demote the last active admin' };
      }
    }

    await client.query('UPDATE users SET is_admin = $1 WHERE id = $2', [nextIsAdmin, target.id]);
    await recordMemberAudit(client, {
      actorId: input.actorId,
      targetId: target.id,
      action: 'role_changed',
      detail: { from: target.is_admin ? 'admin' : 'member', to: input.role },
    });

    await client.query('COMMIT');
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[private-invites] setPrivateMemberRole failed:', error);
    return { success: false, error: 'Failed to update role' };
  } finally {
    client.release();
  }
}

/**
 * Deactivate a member, protect the last active admin, and immediately revoke all sessions.
 */
export async function deactivatePrivateMember(input: {
  targetUserId: string;
  actorId: string;
}): Promise<{ success: true } | { success: false; error: string }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const targetRes = await client.query(
      'SELECT id, is_admin, is_active, is_service_account FROM users WHERE id = $1 FOR UPDATE',
      [input.targetUserId],
    );
    const target = targetRes.rows[0];
    if (!target || target.is_service_account) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Member not found' };
    }

    if (target.is_admin && target.is_active) {
      const adminCount = await client.query(
        'SELECT COUNT(*)::int AS cnt FROM users WHERE is_admin = true AND is_active = true AND is_service_account = false',
      );
      if (Number(adminCount.rows[0]?.cnt ?? 0) <= 1) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Cannot deactivate the last active admin' };
      }
    }

    await client.query('UPDATE users SET is_active = false WHERE id = $1', [target.id]);
    await client.query('DELETE FROM user_sessions WHERE user_id = $1', [target.id]);

    await recordMemberAudit(client, {
      actorId: input.actorId,
      targetId: target.id,
      action: 'deactivated',
    });

    await client.query('COMMIT');
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[private-invites] deactivatePrivateMember failed:', error);
    return { success: false, error: 'Failed to deactivate member' };
  } finally {
    client.release();
  }
}

export async function revokePrivateMemberSessions(input: {
  targetUserId: string;
  actorId: string;
}): Promise<{ success: true; revoked: number }> {
  const revoked = await authService.revokeAllUserSessions(input.targetUserId);
  await recordMemberAudit(pool, {
    actorId: input.actorId,
    targetId: input.targetUserId,
    action: 'sessions_revoked',
    detail: { revoked },
  }).catch(() => undefined);
  return { success: true, revoked };
}

/**
 * Reactivate a previously deactivated member (audited).
 */
export async function reactivatePrivateMember(input: {
  targetUserId: string;
  actorId: string;
}): Promise<{ success: true } | { success: false; error: string }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const targetRes = await client.query(
      'SELECT id, is_service_account FROM users WHERE id = $1 FOR UPDATE',
      [input.targetUserId],
    );
    const target = targetRes.rows[0];
    if (!target || target.is_service_account) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Member not found' };
    }
    await client.query('UPDATE users SET is_active = true WHERE id = $1', [target.id]);
    await recordMemberAudit(client, {
      actorId: input.actorId,
      targetId: target.id,
      action: 'reactivated',
    });
    await client.query('COMMIT');
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[private-invites] reactivatePrivateMember failed:', error);
    return { success: false, error: 'Failed to reactivate member' };
  } finally {
    client.release();
  }
}

/**
 * Revoke an open invite or password reset link by id (audited).
 */
export async function revokePrivateInvite(input: {
  inviteId: string;
  actorId: string;
}): Promise<{ success: true } | { success: false; error: string }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `UPDATE unit_invites
       SET revoked_at = NOW()
       WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL
       RETURNING id, email, kind, user_id`,
      [input.inviteId],
    );
    const row = res.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Invite not found or already closed' };
    }
    await recordMemberAudit(client, {
      actorId: input.actorId,
      targetId: row.user_id ? String(row.user_id) : null,
      action: 'invite_revoked',
      detail: { inviteId: String(row.id), email: String(row.email), kind: String(row.kind) },
    });
    await client.query('COMMIT');
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[private-invites] revokePrivateInvite failed:', error);
    return { success: false, error: 'Failed to revoke invite' };
  } finally {
    client.release();
  }
}

export interface PrivateMemberSummary {
  id: string;
  email: string;
  name: string | null;
  isAdmin: boolean;
  isActive: boolean;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface PrivateOpenInviteSummary {
  id: string;
  email: string;
  kind: PrivateInviteKind;
  userId: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface PrivateMemberAuditEntry {
  id: string;
  action: string;
  actorId: string | null;
  actorName: string | null;
  targetId: string | null;
  targetName: string | null;
  detail: Record<string, unknown>;
  at: string;
}

function toIsoOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

/**
 * Lists all human members, currently open invites/resets (never exposing tokens
 * or hashes), and recent member audit entries for the /members admin app.
 */
export async function listPrivateMembersOverview(): Promise<{
  members: PrivateMemberSummary[];
  openInvites: PrivateOpenInviteSummary[];
  audit: PrivateMemberAuditEntry[];
}> {
  const [membersRes, invitesRes, auditRes] = await Promise.all([
    pool.query(
      `SELECT u.id, u.email, u.name, u.is_admin, u.is_active, u.created_at,
              MAX(s.last_seen_at) AS last_seen_at
       FROM users u
       LEFT JOIN user_sessions s ON s.user_id = u.id AND s.expires_at > NOW()
       WHERE u.is_service_account = false
       GROUP BY u.id
       ORDER BY u.is_active DESC, u.is_admin DESC, u.created_at ASC`,
    ),
    pool.query(
      `SELECT id, email, kind, user_id, expires_at, created_at
       FROM unit_invites
       WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()
       ORDER BY created_at DESC`,
    ),
    pool.query(
      `SELECT a.id, a.action, a.actor_id, a.target_id, a.detail, a.at,
              COALESCE(NULLIF(TRIM(actor.name), ''), actor.email) AS actor_name,
              COALESCE(NULLIF(TRIM(target.name), ''), target.email) AS target_name
       FROM unit_member_audit a
       LEFT JOIN users actor ON actor.id = a.actor_id
       LEFT JOIN users target ON target.id = a.target_id
       ORDER BY a.at DESC
       LIMIT 30`,
    ),
  ]);

  return {
    members: membersRes.rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      email: String(row.email),
      name: row.name ? String(row.name) : null,
      isAdmin: row.is_admin === true,
      isActive: row.is_active !== false,
      createdAt: toIsoOrNull(row.created_at) ?? new Date().toISOString(),
      lastSeenAt: toIsoOrNull(row.last_seen_at),
    })),
    openInvites: invitesRes.rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      email: String(row.email),
      kind: row.kind === 'password_reset' ? 'password_reset' : 'invite',
      userId: row.user_id ? String(row.user_id) : null,
      expiresAt: toIsoOrNull(row.expires_at) ?? new Date().toISOString(),
      createdAt: toIsoOrNull(row.created_at) ?? new Date().toISOString(),
    })),
    audit: auditRes.rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      action: String(row.action),
      actorId: row.actor_id ? String(row.actor_id) : null,
      actorName: row.actor_name ? String(row.actor_name) : null,
      targetId: row.target_id ? String(row.target_id) : null,
      targetName: row.target_name ? String(row.target_name) : null,
      detail: (row.detail && typeof row.detail === 'object' ? row.detail : {}) as Record<string, unknown>,
      at: toIsoOrNull(row.at) ?? new Date().toISOString(),
    })),
  };
}
