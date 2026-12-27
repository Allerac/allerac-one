'use server';

import crypto from 'crypto';
import pool from '@/app/clients/db';
import { AuthService } from '@/app/services/auth/auth.service';
import {
  SystemSettingsService,
  isSystemSettingKey,
  toPublicSystemSettings,
  SECRET_SYSTEM_SETTING_KEYS,
} from '@/app/services/system/system-settings.service';
import type {
  PublicSystemSettings,
  SystemSettingKey,
} from '@/app/services/system/system-settings.service';
import { validateApiKey, type ApiKeyProvider } from '@/app/actions/api-keys';
import { requireCurrentAdmin } from '@/app/lib/auth-session';
import {
  CreditService,
  type CreditPlan,
  type OperationPricing,
} from '@/app/services/credits/credit.service';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { MODELS } from '@/app/services/llm/models';
import { unknownScopes } from '@/app/services/api-keys/api-key-scopes';
import { filterEnabledDomainSlugs, isModuleEnabled } from '@/modules/registry';

const authService = new AuthService();
const systemSettingsService = new SystemSettingsService();
const creditService = new CreditService();

async function assertAdmin() {
  return requireCurrentAdmin();
}

/** Drops domains owned by modules that are off in this Unit (ALLERAC_PROFILE / ALLERAC_MODULES). */
function onlyEnabledDomains<T extends { slug: string }>(rows: T[]): T[] {
  const enabled = new Set(filterEnabledDomainSlugs(rows.map((r) => r.slug)));
  return rows.filter((r) => enabled.has(r.slug));
}

/** Instagram and TikTok accounts belong to the social module. */
function socialEnabled(): boolean {
  return isModuleEnabled('social');
}

const SOCIAL_DISABLED = { success: false as const, error: 'Social module is not enabled in this Unit' };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_DOMAIN_ASSIGNMENTS = 100;

function isUuid(value: string): boolean {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function validIds(ids: string[]): boolean {
  return (
    Array.isArray(ids)
    && ids.length <= MAX_DOMAIN_ASSIGNMENTS
    && ids.every(isUuid)
    && new Set(ids).size === ids.length
  );
}

export interface AdminUser {
  id: string;
  email: string;
  name: string | null;
  is_admin: boolean;
  is_active: boolean;
  created_at: string;
  domains: string[];
  credit_balance: number;
  credit_reserved: number;
  credit_unlimited: boolean;
  credit_blocked: boolean;
  credit_plan_slug: string | null;
  credit_plan_name: string | null;
  terminal_access: boolean;
}

export interface AdminDomain {
  id: string;
  slug: string;
  display_name: string;
  is_active: boolean;
  sort_order: number;
}

export async function listUsers(): Promise<AdminUser[]> {
  await assertAdmin();
  const result = await pool.query(`
    SELECT u.id, u.email, u.name, u.is_admin, u.is_active, u.created_at,
           (COALESCE(ca.balance_microusd, 0)::numeric / 10000)::float8 AS credit_balance,
           (COALESCE(ca.reserved_microusd, 0)::numeric / 10000)::float8 AS credit_reserved,
           COALESCE(ca.unlimited, false) AS credit_unlimited,
           COALESCE(ca.blocked, false) AS credit_blocked,
           cp.slug AS credit_plan_slug,
           cp.name AS credit_plan_name,
           COALESCE(array_agg(d.slug ORDER BY d.slug) FILTER (WHERE d.slug IS NOT NULL), '{}') AS domains,
           EXISTS (SELECT 1 FROM user_terminal_access ta WHERE ta.user_id = u.id) AS terminal_access
    FROM users u
    LEFT JOIN credit_accounts ca ON ca.user_id = u.id
    LEFT JOIN credit_plans cp ON cp.id = ca.plan_id
    LEFT JOIN user_domain_access uda ON u.id = uda.user_id
    LEFT JOIN domains d ON uda.domain_id = d.id
    WHERE u.is_service_account = false
    GROUP BY u.id, ca.balance_microusd, ca.reserved_microusd, ca.unlimited, ca.blocked, cp.slug, cp.name
    ORDER BY u.created_at ASC
  `);
  return result.rows;
}

export async function listActiveDomains(): Promise<AdminDomain[]> {
  await assertAdmin();
  const result = await pool.query(
    `SELECT id, slug, display_name, is_active, sort_order FROM domains WHERE is_active = true ORDER BY sort_order ASC`
  );
  return onlyEnabledDomains(result.rows);
}

export async function listAllDomains(): Promise<AdminDomain[]> {
  await assertAdmin();
  const result = await pool.query(
    `SELECT id, slug, display_name, is_active, sort_order FROM domains ORDER BY sort_order ASC`
  );
  return onlyEnabledDomains(result.rows);
}

export async function reorderDomains(orderedIds: string[]): Promise<void> {
  await assertAdmin();
  if (!validIds(orderedIds)) throw new Error('Invalid domain IDs');
  await Promise.all(
    orderedIds.map((id, i) =>
      pool.query(`UPDATE domains SET sort_order = $1 WHERE id = $2`, [i + 1, id])
    )
  );
}

export async function toggleDomainActive(
  domainId: string,
  isActive: boolean
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();
  if (!isUuid(domainId)) return { success: false, error: 'Invalid domain ID' };
  await pool.query('UPDATE domains SET is_active = $1 WHERE id = $2', [isActive, domainId]);
  return { success: true };
}

export async function createDomainUser(
  email: string,
  password: string,
  domainIds: string[],
  isAdmin: boolean = false,
  issueApiKeyScopes?: string[],
): Promise<
  | { success: true; apiKeySecret?: string }
  | { success: false; error: string }
> {
  await assertAdmin();

  if (issueApiKeyScopes && issueApiKeyScopes.length > 0 && unknownScopes(issueApiKeyScopes).length > 0) {
    return { success: false, error: 'Unknown API key scope' };
  }
  if (!email || email.length > 254 || !email.includes('@')) return { success: false, error: 'Invalid email' };
  if (!password || password.length < 8) return { success: false, error: 'Password must be at least 8 characters' };
  if (!validIds(domainIds)) return { success: false, error: 'Invalid domain selection' };
  if (!isAdmin && !domainIds.length) return { success: false, error: 'Select at least one domain' };

  // Match client-side login flow: bcrypt(sha256(plaintext))
  const sha256Hash = crypto.createHash('sha256').update(password).digest('hex');
  const bcryptHash = await authService.hashPassword(sha256Hash);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase()]);
    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Email already registered' };
    }

    const userResult = await client.query(
      `INSERT INTO users (email, password_hash, password_hash_version, is_admin)
       VALUES ($1, $2, 2, $3)
       RETURNING id`,
      [email.toLowerCase(), bcryptHash, isAdmin]
    );
    const userId = userResult.rows[0].id;

    await client.query(
      `INSERT INTO credit_accounts (
         user_id, balance_microusd, unlimited, plan_id,
         period_started_at, period_ends_at
       )
       SELECT $1, p.monthly_credits::BIGINT * 10000, false, p.id,
              NOW(), NOW() + INTERVAL '1 month'
       FROM credit_plans p
       WHERE p.slug = $2`,
      [userId, isAdmin ? 'pro' : 'free'],
    );

    for (const domainId of domainIds) {
      await client.query(
        `INSERT INTO user_domain_access (user_id, domain_id) VALUES ($1, $2)`,
        [userId, domainId]
      );
    }

    await client.query('COMMIT');

    if (issueApiKeyScopes && issueApiKeyScopes.length > 0) {
      const { secret } = await apiKeyService.create({
        userId,
        name: 'Issued at signup',
        scopes: issueApiKeyScopes,
      });
      return { success: true, apiKeySecret: secret };
    }

    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[admin] createDomainUser error:', error);
    return { success: false, error: 'Failed to create user' };
  } finally {
    client.release();
  }
}

export async function deleteUser(
  userId: string
): Promise<{ success: true } | { success: false; error: string }> {
  const currentUser = await assertAdmin();
  if (!isUuid(userId)) return { success: false, error: 'Invalid user ID' };
  if (currentUser.id === userId) return { success: false, error: 'Cannot delete your own account' };

  const result = await pool.query('DELETE FROM users WHERE id = $1 AND is_admin = false', [userId]);
  if (result.rowCount === 0) return { success: false, error: 'User not found or is an admin' };
  await authService.revokeAllUserSessions(userId);
  return { success: true };
}

export async function updateUserDomains(
  userId: string,
  domainIds: string[]
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();
  if (!isUuid(userId) || !validIds(domainIds)) {
    return { success: false, error: 'Invalid user or domain IDs' };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM user_domain_access WHERE user_id = $1', [userId]);
    for (const domainId of domainIds) {
      await client.query(
        `INSERT INTO user_domain_access (user_id, domain_id) VALUES ($1, $2)`,
        [userId, domainId]
      );
    }
    await client.query('COMMIT');
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[admin] updateUserDomains error:', error);
    return { success: false, error: 'Failed to update domains' };
  } finally {
    client.release();
  }
}

/** Grants or revokes the shared Unit terminal. Admins need an explicit grant too. */
export async function updateUserTerminalAccess(
  userId: string,
  enabled: boolean
): Promise<{ success: true } | { success: false; error: string }> {
  const currentUser = await assertAdmin();
  if (!isUuid(userId) || typeof enabled !== 'boolean') return { success: false, error: 'Invalid user ID' };
  if (enabled) {
    const user = await pool.query('SELECT 1 FROM users WHERE id = $1 AND is_service_account = false', [userId]);
    if (user.rowCount === 0) return { success: false, error: 'User not found' };
    await pool.query(
      `INSERT INTO user_terminal_access (user_id, granted_by) VALUES ($1, $2)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, currentUser.id]
    );
  } else {
    await pool.query('DELETE FROM user_terminal_access WHERE user_id = $1', [userId]);
  }
  return { success: true };
}

export async function toggleUserActive(
  userId: string,
  isActive: boolean
): Promise<{ success: true } | { success: false; error: string }> {
  const currentUser = await assertAdmin();
  if (!isUuid(userId)) return { success: false, error: 'Invalid user ID' };
  if (currentUser.id === userId) return { success: false, error: 'Cannot disable your own account' };

  await pool.query('UPDATE users SET is_active = $1 WHERE id = $2', [isActive, userId]);
  if (!isActive) {
    await authService.revokeAllUserSessions(userId);
  }
  return { success: true };
}

export async function updateUserRole(
  userId: string,
  makeAdmin: boolean
): Promise<{ success: true } | { success: false; error: string }> {
  const currentUser = await assertAdmin();
  if (!isUuid(userId)) return { success: false, error: 'Invalid user ID' };
  if (currentUser.id === userId) return { success: false, error: 'Cannot change your own role' };

  const updated = await pool.query('UPDATE users SET is_admin = $1 WHERE id = $2 AND is_service_account = false', [makeAdmin, userId]);
  if (updated.rowCount === 0) return { success: false, error: 'User not found' };
  try {
    await creditService.assignPlan(userId, makeAdmin ? 'pro' : 'free', currentUser.id);
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Role changed, but default plan assignment failed',
    };
  }
}

export async function resetUserPassword(
  userId: string,
  newPassword: string
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();

  if (!isUuid(userId)) return { success: false, error: 'Invalid user ID' };
  if (!newPassword || newPassword.length < 8) return { success: false, error: 'Password must be at least 8 characters' };

  const sha256Hash = crypto.createHash('sha256').update(newPassword).digest('hex');
  const bcryptHash = await authService.hashPassword(sha256Hash);

  const result = await pool.query(
    `UPDATE users SET password_hash = $1, password_hash_version = 2
     WHERE id = $2 AND is_admin = false AND is_service_account = false`,
    [bcryptHash, userId]
  );

  if (result.rowCount === 0) return { success: false, error: 'User not found or is an admin' };
  // A password reset invalidates every existing session of that user.
  await authService.revokeAllUserSessions(userId);
  return { success: true };
}

// ─── Credits ─────────────────────────────────────────────────────────────────

export async function listCreditPlans(): Promise<CreditPlan[]> {
  await assertAdmin();
  return creditService.listPlans();
}

export async function listOperationPricing(): Promise<OperationPricing[]> {
  await assertAdmin();
  return creditService.listOperationPricing();
}

export async function updateOperationPricing(input: {
  operationType: string;
  provider: string;
  model: string;
  unit: string;
  credits: number;
  providerCost: number | null;
  providerCostCurrency: string;
}): Promise<{ success: true; pricing: OperationPricing } | { success: false; error: string }> {
  const admin = await assertAdmin();
  if (!/^[a-z0-9_:-]{1,100}$/.test(input.operationType)) {
    return { success: false, error: 'Invalid operation type' };
  }
  if (!/^[a-z0-9_-]{1,50}$/.test(input.provider)) {
    return { success: false, error: 'Invalid provider' };
  }
  if (!/^[a-zA-Z0-9._:-]{1,150}$/.test(input.model)) {
    return { success: false, error: 'Invalid model' };
  }
  if (!/^[a-z0-9_.-]{1,50}$/.test(input.unit)) {
    return { success: false, error: 'Invalid pricing unit' };
  }
  if (!/^[A-Z]{3}$/.test(input.providerCostCurrency)) {
    return { success: false, error: 'Invalid provider cost currency' };
  }
  try {
    const pricing = await creditService.updateOperationPricing({
      ...input,
      adminUserId: admin.id,
    });
    return { success: true, pricing };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to update operation pricing',
    };
  }
}

export async function assignUserCreditPlan(
  userId: string,
  planSlug: string,
): Promise<{ success: true } | { success: false; error: string }> {
  const admin = await assertAdmin();
  if (!isUuid(userId)) return { success: false, error: 'Invalid user ID' };
  if (!/^[a-z0-9-]{1,50}$/.test(planSlug)) {
    return { success: false, error: 'Invalid credit plan' };
  }
  try {
    await creditService.assignPlan(userId, planSlug, admin.id);
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to assign credit plan',
    };
  }
}

export async function adjustUserCredits(
  userId: string,
  credits: number,
  reason: string,
): Promise<{ success: true } | { success: false; error: string }> {
  const admin = await assertAdmin();
  if (!isUuid(userId)) return { success: false, error: 'Invalid user ID' };
  if (!Number.isFinite(credits) || credits === 0) {
    return { success: false, error: 'Enter a non-zero credit amount' };
  }
  if (!reason.trim()) return { success: false, error: 'Adjustment reason is required' };
  try {
    await creditService.adjustBalance(userId, credits, admin.id, reason);
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to adjust credits',
    };
  }
}

export async function setUserUnlimitedCredits(
  userId: string,
  unlimited: boolean,
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();
  if (!isUuid(userId)) return { success: false, error: 'Invalid user ID' };
  try {
    await creditService.setUnlimited(userId, unlimited);
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to update credit account',
    };
  }
}

// ─── System Settings ──────────────────────────────────────────────────────────

export async function getSystemSettings(): Promise<PublicSystemSettings> {
  await assertAdmin();
  return toPublicSystemSettings(await systemSettingsService.loadAll());
}

export interface SystemSettingsUpdate {
  /**
   * New values. A blank value for a secret leaves the stored value unchanged;
   * a blank sender address clears it.
   */
  values?: Partial<Record<SystemSettingKey, string>>;
  /** Settings to remove. */
  clear?: SystemSettingKey[];
}

const SECRET_KEY_SET = new Set<string>(SECRET_SYSTEM_SETTING_KEYS);
const MAX_SYSTEM_SETTING_LENGTH = 10_000;

function normalizeSystemSettingsUpdate(
  update: SystemSettingsUpdate,
): Partial<Record<SystemSettingKey, string>> | null {
  if (!update || typeof update !== 'object') return null;
  const changes: Partial<Record<SystemSettingKey, string>> = {};

  const clear = update.clear ?? [];
  if (!Array.isArray(clear)) return null;
  for (const key of clear) {
    if (typeof key !== 'string' || !isSystemSettingKey(key)) return null;
    changes[key] = '';
  }

  const values = update.values ?? {};
  if (typeof values !== 'object' || Array.isArray(values)) return null;
  for (const [key, value] of Object.entries(values)) {
    if (!isSystemSettingKey(key)) return null;
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > MAX_SYSTEM_SETTING_LENGTH) return null;
    const trimmed = value.trim();
    if (!trimmed && SECRET_KEY_SET.has(key)) continue;
    // The Unit's default chat model must be a model the catalog knows (blank clears it).
    if (key === 'default_chat_model' && trimmed && !MODELS.some((model) => model.id === trimmed)) return null;
    changes[key] = trimmed;
  }
  return changes;
}

export async function saveSystemSettings(
  update: SystemSettingsUpdate,
): Promise<{ success: true; settings: PublicSystemSettings } | { success: false; error: string }> {
  const admin = await assertAdmin();
  const changes = normalizeSystemSettingsUpdate(update);
  if (!changes) return { success: false, error: 'Invalid settings' };
  try {
    await systemSettingsService.saveAll(changes, admin.id);
    return { success: true, settings: toPublicSystemSettings(await systemSettingsService.loadAll()) };
  } catch {
    return { success: false, error: 'Failed to save settings' };
  }
}

const STORED_KEY_BY_PROVIDER: Record<ApiKeyProvider, SystemSettingKey> = {
  github: 'github_token',
  'github-repo': 'github_repo_token',
  anthropic: 'anthropic_api_key',
  google: 'google_api_key',
  openai: 'openai_api_key',
  tavily: 'tavily_api_key',
};

/** Checks the stored system key for a provider without sending it to the client. */
export async function testStoredSystemKey(
  provider: ApiKeyProvider,
): Promise<{ valid: boolean; error?: string }> {
  await assertAdmin();
  if (!Object.prototype.hasOwnProperty.call(STORED_KEY_BY_PROVIDER, provider)) {
    return { valid: false, error: 'Unknown provider' };
  }
  const stored = await systemSettingsService.get(STORED_KEY_BY_PROVIDER[provider]);
  if (!stored) return { valid: false, error: 'No key stored' };
  return validateApiKey(provider, stored);
}

export interface ApiKeyAuditEntry {
  id: number;
  user_id: string | null;
  user_email: string | null;
  scope: 'user' | 'system';
  key_name: string;
  action: 'set' | 'cleared';
  changed_at: string;
}

export async function getApiKeyAuditLog(limit = 50): Promise<ApiKeyAuditEntry[]> {
  await assertAdmin();
  const result = await pool.query(
    `SELECT l.id, l.user_id, u.email AS user_email, l.scope, l.key_name, l.action, l.changed_at
     FROM api_key_audit_log l
     LEFT JOIN users u ON u.id = l.user_id
     ORDER BY l.changed_at DESC
     LIMIT $1`,
    [Math.min(limit, 200)]
  );
  return result.rows;
}

// ─── Instagram Accounts ───────────────────────────────────────────────────────

export interface InstagramAccountEntry {
  id: string;
  label: string;
  owner_user_id: string;
  owner_email: string;
  username: string | null;
  is_connected: boolean;
  assigned_users: Array<{ id: string; email: string }>;
}

export async function listInstagramAccounts(): Promise<InstagramAccountEntry[]> {
  await assertAdmin();
  if (!socialEnabled()) return [];
  const result = await pool.query(`
    SELECT
      ia.id,
      ia.label,
      ia.owner_user_id,
      u.email AS owner_email,
      ic.username,
      ic.is_connected,
      COALESCE(
        json_agg(json_build_object('id', au.id, 'email', au.email))
        FILTER (WHERE au.id IS NOT NULL), '[]'
      ) AS assigned_users
    FROM instagram_accounts ia
    JOIN users u ON ia.owner_user_id = u.id
    LEFT JOIN instagram_credentials ic ON ic.user_id = ia.owner_user_id
    LEFT JOIN user_instagram_account uia ON uia.instagram_account_id = ia.id
    LEFT JOIN users au ON uia.user_id = au.id
    GROUP BY ia.id, ia.label, ia.owner_user_id, u.email, ic.username, ic.is_connected
    ORDER BY ia.created_at ASC
  `);
  return result.rows;
}

export async function registerInstagramAccount(
  ownerUserId: string,
  label: string
): Promise<{ success: true; id: string } | { success: false; error: string }> {
  await assertAdmin();
  if (!socialEnabled()) return SOCIAL_DISABLED;
  if (!isUuid(ownerUserId)) return { success: false, error: 'Invalid owner ID' };
  if (!label.trim() || label.trim().length > 100) return { success: false, error: 'Invalid label' };

  // Verify the owner has connected Instagram
  const cred = await pool.query(
    `SELECT is_connected FROM instagram_credentials WHERE user_id = $1 AND is_connected = true`,
    [ownerUserId]
  );
  if (!cred.rows.length) return { success: false, error: 'This user has no active Instagram connection' };

  const result = await pool.query(
    `INSERT INTO instagram_accounts (label, owner_user_id) VALUES ($1, $2) RETURNING id`,
    [label.trim(), ownerUserId]
  );
  return { success: true, id: result.rows[0].id };
}

export async function deleteInstagramAccount(
  accountId: string
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();
  if (!socialEnabled()) return SOCIAL_DISABLED;
  if (!isUuid(accountId)) return { success: false, error: 'Invalid account ID' };
  await pool.query('DELETE FROM instagram_accounts WHERE id = $1', [accountId]);
  return { success: true };
}

export async function assignInstagramAccount(
  userId: string,
  accountId: string
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();
  if (!socialEnabled()) return SOCIAL_DISABLED;
  if (!isUuid(userId) || !isUuid(accountId)) {
    return { success: false, error: 'Invalid user or account ID' };
  }
  await pool.query(
    `INSERT INTO user_instagram_account (user_id, instagram_account_id)
     VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET instagram_account_id = EXCLUDED.instagram_account_id, created_at = NOW()`,
    [userId, accountId]
  );
  return { success: true };
}

export async function unassignInstagramAccount(
  userId: string
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();
  if (!socialEnabled()) return SOCIAL_DISABLED;
  if (!isUuid(userId)) return { success: false, error: 'Invalid user ID' };
  await pool.query('DELETE FROM user_instagram_account WHERE user_id = $1', [userId]);
  return { success: true };
}

// Returns admin users who have an active Instagram connection (candidates for registering an account)
export async function listInstagramConnectedAdmins(): Promise<Array<{ id: string; email: string; username: string }>> {
  await assertAdmin();
  if (!socialEnabled()) return [];
  const result = await pool.query(`
    SELECT u.id, u.email, ic.username
    FROM users u
    JOIN instagram_credentials ic ON ic.user_id = u.id
    WHERE u.is_admin = true AND ic.is_connected = true
    ORDER BY u.email ASC
  `);
  return result.rows;
}

// ─── TikTok Accounts ────────────────────────────────────────────────────────

export interface TikTokAccountEntry {
  id: string;
  label: string;
  owner_user_id: string;
  owner_email: string;
  display_name: string | null;
  is_connected: boolean;
  assigned_users: Array<{ id: string; email: string }>;
}

export async function listTikTokAccounts(): Promise<TikTokAccountEntry[]> {
  await assertAdmin();
  if (!socialEnabled()) return [];
  const result = await pool.query(`
    SELECT
      ta.id,
      ta.label,
      ta.owner_user_id,
      u.email AS owner_email,
      tc.display_name,
      tc.is_connected,
      COALESCE(
        json_agg(json_build_object('id', au.id, 'email', au.email))
        FILTER (WHERE au.id IS NOT NULL), '[]'
      ) AS assigned_users
    FROM tiktok_accounts ta
    JOIN users u ON u.id = ta.owner_user_id
    LEFT JOIN tiktok_credentials tc ON tc.user_id = ta.owner_user_id
    LEFT JOIN user_tiktok_account uta ON uta.tiktok_account_id = ta.id
    LEFT JOIN users au ON au.id = uta.user_id
    GROUP BY ta.id, ta.label, ta.owner_user_id, u.email, tc.display_name, tc.is_connected
    ORDER BY ta.created_at ASC
  `);
  return result.rows;
}

export async function registerTikTokAccount(
  ownerUserId: string,
  label: string,
): Promise<{ success: true; id: string } | { success: false; error: string }> {
  await assertAdmin();
  if (!socialEnabled()) return SOCIAL_DISABLED;
  if (!isUuid(ownerUserId)) return { success: false, error: 'Invalid owner ID' };
  if (!label.trim() || label.trim().length > 100) {
    return { success: false, error: 'Invalid label' };
  }
  const credentials = await pool.query(
    `SELECT is_connected
     FROM tiktok_credentials
     WHERE user_id = $1 AND is_connected = true`,
    [ownerUserId],
  );
  if (!credentials.rows.length) {
    return { success: false, error: 'This user has no active TikTok connection' };
  }
  const result = await pool.query(
    `INSERT INTO tiktok_accounts (label, owner_user_id)
     VALUES ($1, $2)
     ON CONFLICT (owner_user_id) DO NOTHING
     RETURNING id`,
    [label.trim(), ownerUserId],
  );
  if (!result.rows[0]) {
    return { success: false, error: 'This TikTok account is already registered' };
  }
  return { success: true, id: result.rows[0].id };
}

export async function deleteTikTokAccount(
  accountId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();
  if (!socialEnabled()) return SOCIAL_DISABLED;
  if (!isUuid(accountId)) return { success: false, error: 'Invalid account ID' };
  await pool.query('DELETE FROM tiktok_accounts WHERE id = $1', [accountId]);
  return { success: true };
}

export async function assignTikTokAccount(
  userId: string,
  accountId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();
  if (!socialEnabled()) return SOCIAL_DISABLED;
  if (!isUuid(userId) || !isUuid(accountId)) {
    return { success: false, error: 'Invalid user or account ID' };
  }
  await pool.query(
    `INSERT INTO user_tiktok_account (user_id, tiktok_account_id)
     VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET
       tiktok_account_id = EXCLUDED.tiktok_account_id,
       created_at = NOW()`,
    [userId, accountId],
  );
  return { success: true };
}

export async function unassignTikTokAccount(
  userId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  await assertAdmin();
  if (!socialEnabled()) return SOCIAL_DISABLED;
  if (!isUuid(userId)) return { success: false, error: 'Invalid user ID' };
  await pool.query('DELETE FROM user_tiktok_account WHERE user_id = $1', [userId]);
  return { success: true };
}

export async function listTikTokConnectedAdmins(): Promise<Array<{
  id: string;
  email: string;
  display_name: string;
}>> {
  await assertAdmin();
  if (!socialEnabled()) return [];
  const result = await pool.query(`
    SELECT u.id, u.email, tc.display_name
    FROM users u
    JOIN tiktok_credentials tc ON tc.user_id = u.id
    WHERE u.is_admin = true AND tc.is_connected = true
    ORDER BY u.email ASC
  `);
  return result.rows;
}
