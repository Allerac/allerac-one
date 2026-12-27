import crypto from 'crypto';
import pool from '@/app/clients/db';
import type { User } from '@/app/services/auth/auth.service';

export type PrivateConversationVisibility = 'private' | 'team';

export const PRIVATE_AI_LEASE_SECONDS = 90;
export const PRIVATE_CONVERSATION_DEFAULT_TITLE = 'New Chat';
export const PRIVATE_CONVERSATION_MAX_TITLE_LENGTH = 120;
export const PRIVATE_DEFAULT_MESSAGE_LIMIT = 200;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export interface PrivateConversation {
  id: string;
  userId: string;
  title: string;
  domainSlug: string;
  visibility: PrivateConversationVisibility;
  aiLeaseUntil: string | null;
  aiBusy: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PrivateMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  authorUserId: string | null;
  authorName: string | null;
  aiInvoked: boolean;
  modelId: string | null;
  modelFallback: boolean;
  createdAt: string;
}

export type PrivateConversationMutationResult =
  | { status: 'ok'; conversation: PrivateConversation }
  | { status: 'not_found' }
  | { status: 'forbidden' };

export type PrivateConversationDeleteResult =
  | { status: 'ok' }
  | { status: 'not_found' }
  | { status: 'forbidden' };

export function isAiLeaseActive(aiLeaseUntil: string | Date | null | undefined, now: Date = new Date()): boolean {
  if (!aiLeaseUntil) return false;
  const leaseMs = aiLeaseUntil instanceof Date ? aiLeaseUntil.getTime() : new Date(aiLeaseUntil).getTime();
  return Number.isFinite(leaseMs) && leaseMs > now.getTime();
}

export function resolvePrivateUnitDomain(
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env.ALLERAC_UNIT_DOMAIN?.trim();
  return configured && /^[a-z0-9][a-z0-9_-]{0,49}$/.test(configured) ? configured : 'chat';
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

function mapConversationRow(row: Record<string, unknown>): PrivateConversation {
  const aiLeaseUntil = row.ai_lease_until ? toIsoString(row.ai_lease_until) : null;
  const visibility: PrivateConversationVisibility = row.visibility === 'team' ? 'team' : 'private';
  return {
    id: String(row.id),
    userId: String(row.user_id),
    title: typeof row.title === 'string' && row.title.trim() ? row.title : PRIVATE_CONVERSATION_DEFAULT_TITLE,
    domainSlug: typeof row.domain_slug === 'string' && row.domain_slug ? row.domain_slug : 'chat',
    visibility,
    aiLeaseUntil,
    aiBusy: isAiLeaseActive(aiLeaseUntil),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function formatAuthorDisplayName(name: unknown, email: unknown): string | null {
  if (typeof name === 'string' && name.trim()) return name.trim();
  if (typeof email === 'string' && email.trim()) {
    const localPart = email.trim().split('@')[0];
    return localPart || null;
  }
  return null;
}

function mapMessageRow(row: Record<string, unknown>): PrivateMessage {
  const rawRole = String(row.role ?? 'user');
  const role: PrivateMessage['role'] =
    rawRole === 'assistant' || rawRole === 'system' ? rawRole : 'user';
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    role,
    content: String(row.content ?? ''),
    authorUserId: row.author_user_id ? String(row.author_user_id) : null,
    authorName:
      role === 'user'
        ? formatAuthorDisplayName(row.author_name, row.author_email)
        : null,
    aiInvoked: row.ai_invoked === true,
    modelId: row.model_id ? String(row.model_id) : null,
    modelFallback: row.model_fallback === true,
    createdAt: toIsoString(row.created_at),
  };
}

/**
 * Checks whether a user may read or post to a conversation.
 * Private conversations are strictly owner-only — even admins receive false (404).
 * Team conversations are accessible to any active authenticated member or admin.
 */
export function canAccessPrivateConversation(
  conversation: Pick<PrivateConversation, 'userId' | 'visibility'>,
  user: Pick<User, 'id' | 'is_admin'>,
): boolean {
  if (conversation.visibility === 'team') return true;
  return conversation.userId === user.id;
}

/**
 * Checks whether a user may rename or delete a conversation.
 * - private: strictly owner only (admins never access another user's private chat).
 * - team: creator or admin.
 */
export function canModifyPrivateConversation(
  conversation: Pick<PrivateConversation, 'userId' | 'visibility'>,
  user: Pick<User, 'id' | 'is_admin'>,
): boolean {
  if (conversation.visibility === 'private') {
    return conversation.userId === user.id;
  }
  return conversation.userId === user.id || user.is_admin === true;
}

/**
 * Lists conversations accessible to the user: their own private chats plus all team chats.
 */
export async function listPrivateConversations(
  user: Pick<User, 'id' | 'is_admin'>,
  options: { visibility?: PrivateConversationVisibility } = {},
): Promise<PrivateConversation[]> {
  if (options.visibility === 'private') {
    const res = await pool.query(
      `SELECT id, user_id, title, domain_slug, visibility, ai_lease_until, created_at, updated_at
       FROM chat_conversations
       WHERE visibility = 'private' AND user_id = $1
       ORDER BY updated_at DESC`,
      [user.id],
    );
    return res.rows.map(mapConversationRow);
  }

  if (options.visibility === 'team') {
    const res = await pool.query(
      `SELECT id, user_id, title, domain_slug, visibility, ai_lease_until, created_at, updated_at
       FROM chat_conversations
       WHERE visibility = 'team'
       ORDER BY updated_at DESC`,
    );
    return res.rows.map(mapConversationRow);
  }

  const res = await pool.query(
    `SELECT id, user_id, title, domain_slug, visibility, ai_lease_until, created_at, updated_at
     FROM chat_conversations
     WHERE (visibility = 'private' AND user_id = $1)
        OR visibility = 'team'
     ORDER BY updated_at DESC`,
    [user.id],
  );
  return res.rows.map(mapConversationRow);
}

/**
 * Loads a conversation if and only if the caller has access to it.
 * Returns null (404) when the conversation does not exist OR when it is another
 * user's private conversation (including for admins).
 */
export async function getAccessiblePrivateConversation(
  conversationId: string,
  user: Pick<User, 'id' | 'is_admin'>,
): Promise<PrivateConversation | null> {
  if (!isValidUuid(conversationId)) return null;
  const res = await pool.query(
    `SELECT id, user_id, title, domain_slug, visibility, ai_lease_until, created_at, updated_at
     FROM chat_conversations
     WHERE id = $1`,
    [conversationId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const conversation = mapConversationRow(row);
  if (!canAccessPrivateConversation(conversation, user)) {
    return null;
  }
  return conversation;
}

export async function createPrivateConversation(
  user: Pick<User, 'id'>,
  input: {
    visibility: PrivateConversationVisibility;
    title?: string;
    domainSlug?: string;
  },
): Promise<PrivateConversation> {
  const title = (input.title ?? '').trim().slice(0, PRIVATE_CONVERSATION_MAX_TITLE_LENGTH)
    || PRIVATE_CONVERSATION_DEFAULT_TITLE;
  const domainSlug = input.domainSlug ?? resolvePrivateUnitDomain();
  const res = await pool.query(
    `INSERT INTO chat_conversations (user_id, title, domain_slug, visibility)
     VALUES ($1, $2, $3, $4)
     RETURNING id, user_id, title, domain_slug, visibility, ai_lease_until, created_at, updated_at`,
    [user.id, title, domainSlug, input.visibility],
  );
  return mapConversationRow(res.rows[0]);
}

export async function renamePrivateConversation(
  conversationId: string,
  user: Pick<User, 'id' | 'is_admin'>,
  title: string,
): Promise<PrivateConversationMutationResult> {
  const conversation = await getAccessiblePrivateConversation(conversationId, user);
  if (!conversation) return { status: 'not_found' };
  if (!canModifyPrivateConversation(conversation, user)) {
    return { status: 'forbidden' };
  }

  const trimmed = title.trim().slice(0, PRIVATE_CONVERSATION_MAX_TITLE_LENGTH);
  const res = await pool.query(
    `UPDATE chat_conversations
     SET title = $2, updated_at = NOW()
     WHERE id = $1
     RETURNING id, user_id, title, domain_slug, visibility, ai_lease_until, created_at, updated_at`,
    [conversationId, trimmed || PRIVATE_CONVERSATION_DEFAULT_TITLE],
  );
  if (!res.rows[0]) return { status: 'not_found' };
  return { status: 'ok', conversation: mapConversationRow(res.rows[0]) };
}

export async function deletePrivateConversation(
  conversationId: string,
  user: Pick<User, 'id' | 'is_admin'>,
): Promise<PrivateConversationDeleteResult> {
  const conversation = await getAccessiblePrivateConversation(conversationId, user);
  if (!conversation) return { status: 'not_found' };
  if (!canModifyPrivateConversation(conversation, user)) {
    return { status: 'forbidden' };
  }

  await pool.query(
    'UPDATE tokens_usage SET conversation_id = NULL WHERE conversation_id = $1',
    [conversationId],
  );
  await pool.query('DELETE FROM chat_conversations WHERE id = $1', [conversationId]);
  return { status: 'ok' };
}

/**
 * Loads messages for an accessible private or team conversation, optionally
 * after a cursor (message UUID or ISO timestamp) for short polling.
 */
export async function loadPrivateMessages(
  conversationId: string,
  user: Pick<User, 'id' | 'is_admin'>,
  options: { after?: string | null; limit?: number } = {},
): Promise<{ conversation: PrivateConversation; messages: PrivateMessage[]; aiBusy: boolean } | null> {
  const conversation = await getAccessiblePrivateConversation(conversationId, user);
  if (!conversation) return null;

  const limit = Math.max(1, Math.min(500, options.limit ?? PRIVATE_DEFAULT_MESSAGE_LIMIT));
  const after = options.after?.trim() || null;

  let res;
  if (after && isValidUuid(after)) {
    res = await pool.query(
      `SELECT cm.id, cm.conversation_id, cm.role, cm.content,
              cm.author_user_id, cm.ai_invoked, cm.model_id, cm.model_fallback, cm.created_at,
              u.name AS author_name, u.email AS author_email
       FROM chat_messages cm
       LEFT JOIN users u ON u.id = cm.author_user_id
       WHERE cm.conversation_id = $1
         AND (
           NOT EXISTS (SELECT 1 FROM chat_messages ref WHERE ref.id = $2 AND ref.conversation_id = $1)
           OR (cm.created_at, cm.id) > (
             SELECT ref.created_at, ref.id FROM chat_messages ref WHERE ref.id = $2 AND ref.conversation_id = $1
           )
         )
       ORDER BY cm.created_at ASC, cm.id ASC
       LIMIT $3`,
      [conversationId, after, limit],
    );
  } else if (after && !Number.isNaN(Date.parse(after))) {
    res = await pool.query(
      `SELECT cm.id, cm.conversation_id, cm.role, cm.content,
              cm.author_user_id, cm.ai_invoked, cm.model_id, cm.model_fallback, cm.created_at,
              u.name AS author_name, u.email AS author_email
       FROM chat_messages cm
       LEFT JOIN users u ON u.id = cm.author_user_id
       WHERE cm.conversation_id = $1
         AND cm.created_at > $2::timestamptz
       ORDER BY cm.created_at ASC, cm.id ASC
       LIMIT $3`,
      [conversationId, after, limit],
    );
  } else {
    res = await pool.query(
      `SELECT cm.id, cm.conversation_id, cm.role, cm.content,
              cm.author_user_id, cm.ai_invoked, cm.model_id, cm.model_fallback, cm.created_at,
              u.name AS author_name, u.email AS author_email
       FROM chat_messages cm
       LEFT JOIN users u ON u.id = cm.author_user_id
       WHERE cm.conversation_id = $1
       ORDER BY cm.created_at ASC, cm.id ASC
       LIMIT $2`,
      [conversationId, limit],
    );
  }

  return {
    conversation,
    messages: res.rows.map(mapMessageRow),
    aiBusy: conversation.aiBusy,
  };
}

/**
 * Persists a message in an accessible conversation and refreshes updated_at.
 * Auto-titles untitled conversations from the first user message (up to 50 chars).
 */
export async function savePrivateMessage(
  conversationId: string,
  user: Pick<User, 'id' | 'is_admin' | 'name' | 'email'>,
  input: {
    role: 'user' | 'assistant';
    content: string;
    authorUserId?: string | null;
    aiInvoked?: boolean;
    model?: { id: string; fallback?: boolean } | null;
  },
): Promise<PrivateMessage | null> {
  const conversation = await getAccessiblePrivateConversation(conversationId, user);
  if (!conversation) return null;

  const authorUserId = input.role === 'user' ? (input.authorUserId ?? user.id) : null;
  const res = await pool.query(
    `INSERT INTO chat_messages
       (conversation_id, role, content, author_user_id, ai_invoked, model_id, model_fallback)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, conversation_id, role, content, author_user_id, ai_invoked, model_id, model_fallback, created_at`,
    [
      conversationId,
      input.role,
      input.content,
      authorUserId,
      input.aiInvoked === true,
      input.model?.id ?? null,
      input.model?.fallback === true,
    ],
  );

  const row = res.rows[0];
  if (!row) return null;

  const shouldAutoTitle =
    input.role === 'user'
    && (conversation.title === PRIVATE_CONVERSATION_DEFAULT_TITLE || !conversation.title.trim());

  if (shouldAutoTitle) {
    const autoTitle = input.content.trim().slice(0, 50) || PRIVATE_CONVERSATION_DEFAULT_TITLE;
    await pool.query(
      'UPDATE chat_conversations SET title = $2, updated_at = NOW() WHERE id = $1',
      [conversationId, autoTitle],
    );
  } else {
    await pool.query(
      'UPDATE chat_conversations SET updated_at = NOW() WHERE id = $1',
      [conversationId],
    );
  }

  return mapMessageRow({
    ...row,
    author_name: input.role === 'user' ? user.name : null,
    author_email: input.role === 'user' ? user.email : null,
  });
}

/**
 * Atomically acquires the per-conversation AI generation lease for team chats.
 * Returns { token } on success, or null when another AI reply is already in flight
 * (callers must return 409 ai_busy). Expired leases are taken over automatically.
 */
export async function acquireTeamAiLease(
  conversationId: string,
  leaseSeconds: number = PRIVATE_AI_LEASE_SECONDS,
): Promise<{ token: string } | null> {
  if (!isValidUuid(conversationId)) return null;
  const token = crypto.randomUUID();
  const safeSeconds = Math.max(10, Math.min(300, Math.trunc(leaseSeconds)));
  const res = await pool.query(
    `UPDATE chat_conversations
     SET ai_lease_until = NOW() + ($3::int * interval '1 second'),
         ai_lease_token = $2::uuid
     WHERE id = $1
       AND (ai_lease_until IS NULL OR ai_lease_until < NOW())
     RETURNING id`,
    [conversationId, token, safeSeconds],
  );
  if ((res.rowCount ?? 0) === 0) return null;
  return { token };
}

/**
 * Releases the AI generation lease if and only if the caller still owns the token.
 * Must always be called in a finally block.
 */
export async function releaseTeamAiLease(
  conversationId: string,
  token: string,
): Promise<void> {
  if (!isValidUuid(conversationId) || !isValidUuid(token)) return;
  await pool.query(
    `UPDATE chat_conversations
     SET ai_lease_until = NULL,
         ai_lease_token = NULL
     WHERE id = $1 AND ai_lease_token = $2::uuid`,
    [conversationId, token],
  );
}
