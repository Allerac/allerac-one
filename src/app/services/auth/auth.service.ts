// Auth service for user authentication
import { getDisabledDomainSlugs, isDomainEnabled } from '@/modules/registry';

import bcrypt from 'bcrypt';
import crypto from 'crypto';
import pool from '@/app/clients/db';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { isOpenRegistrationEnabled, REGISTRATION_CLOSED_MESSAGE } from '@/app/lib/registration-policy';
import {
  isPrivateOrMisconfigured,
  isPrivateUnit,
  PRIVATE_SESSION_IDLE_MS,
  PRIVATE_SESSION_MAX_AGE_MS,
  PRIVATE_SESSION_TOUCH_INTERVAL_MS,
} from '@/app/lib/v2-private-units';

const BCRYPT_COST_FACTOR = 12;
const SESSION_EXPIRY_DAYS = 7;
const BOOTSTRAP_USER_EMAIL = 'dev@local.host';

export interface User {
  id: string;
  email: string;
  name: string | null;
  is_admin: boolean;
  created_at: Date;
}

export interface Session {
  id: string;
  user_id: string;
  token: string;
  expires_at: Date;
  created_at: Date;
}

/**
 * Compute the SHA-256 hex digest for a raw session token.
 * Only the digest is persisted in or queried against user_sessions.token.
 */
export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export class AuthService {
  private async isFirstRealUser(): Promise<boolean> {
    const result = await pool.query(
      'SELECT COUNT(*) FROM users WHERE email <> $1 AND is_service_account = false',
      [BOOTSTRAP_USER_EMAIL]
    );
    return parseInt(result.rows[0].count, 10) === 0;
  }

  /**
   * Hash a password using bcrypt
   */
  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, BCRYPT_COST_FACTOR);
  }

  /**
   * Verify a password against a hash
   */
  async verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  /**
   * Compute the SHA-256 hex digest stored in user_sessions.token.
   */
  hashSessionToken(token: string): string {
    return hashSessionToken(token);
  }

  /**
   * Generate a cryptographically secure session token
   */
  generateSessionToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Create a new session for a user
   */
  async createSession(userId: string): Promise<{ token: string; expiresAt: Date }> {
    const token = this.generateSessionToken();
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + SESSION_EXPIRY_DAYS);

    const tokenHash = hashSessionToken(token);
    await pool.query(
      `INSERT INTO user_sessions (user_id, token, expires_at)
       VALUES ($1, $2, $3)`,
      [userId, tokenHash, expiresAt]
    );

    return { token, expiresAt };
  }

  /**
   * Register a new user
   */
  async register(
    email: string,
    password: string,
    name?: string,
    skipDefaultDomain: boolean = false,
    options: { invited?: boolean } = {},
  ): Promise<{ success: true; user: User; session: { token: string; expiresAt: Date } } | { success: false; error: string }> {
    try {
      // Check if user already exists
      const existingUser = await pool.query(
        'SELECT id FROM users WHERE email = $1',
        [email.toLowerCase()]
      );

      if (existingUser.rows.length > 0) {
        return { success: false, error: 'Email already registered' };
      }

      // Hash password
      const passwordHash = await this.hashPassword(password);

      // First real user becomes admin automatically. Ignore the seeded dev user
      // created by init.sql so first-run setup works on fresh Docker installs.
      const isFirstUser = await this.isFirstRealUser();

      // Private mode: open registration and legacy invite registration are disabled.
      if (!isFirstUser && isPrivateOrMisconfigured()) {
        return { success: false, error: 'Registration is closed in private mode' };
      }

      // Public sign-up is closed by default (ALLOW_REGISTRATION). The first
      // user (setup) and holders of a validated invite can still register.
      if (!isFirstUser && !options.invited && !isOpenRegistrationEnabled()) {
        return { success: false, error: REGISTRATION_CLOSED_MESSAGE };
      }

      // Create user
      const result = await pool.query(
        `INSERT INTO users (email, password_hash, name, is_admin)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, is_admin, created_at`,
        [email.toLowerCase(), passwordHash, name || null, isFirstUser]
      );

      const user = result.rows[0] as User;

      // Non-admin users get 'chat' domain access by default, unless the
      // caller is about to grant a specific invite domain instead (e.g.
      // registerWithInvite) — an invite for "health" should not also leave
      // the user with "chat" access.
      if (!isFirstUser && !skipDefaultDomain) {
        await pool.query(
          `INSERT INTO user_domain_access (user_id, domain_id)
           SELECT $1, id FROM domains WHERE slug = 'chat' AND is_active = true
           ON CONFLICT DO NOTHING`,
          [user.id]
        );
      }

      // Create session
      await this.revokeAllUserSessions(user.id);
      const session = await this.createSession(user.id);

      return { success: true, user, session };
    } catch (error) {
      console.error('Registration error:', error);
      return { success: false, error: 'Registration failed' };
    }
  }

  /**
   * Login a user with email and password (SHA-256 pre-hashed by client)
   */
  async login(
    email: string,
    password: string
  ): Promise<
    | { success: true; user: User; session: { token: string; expiresAt: Date } }
    | { success: false; needsMigration: true; error: string }
    | { success: false; needsMigration?: false; error: string }
  > {
    try {
      // Find user by email (include password_hash and version for verification)
      const result = await pool.query(
        'SELECT id, email, name, is_admin, password_hash, password_hash_version, created_at FROM users WHERE email = $1',
        [email.toLowerCase()]
      );

      if (result.rows.length === 0) {
        return { success: false, error: 'Invalid email or password' };
      }

      const row = result.rows[0];

      // Check if user has a password (registered users only)
      if (!row.password_hash) {
        return { success: false, error: 'Invalid email or password' };
      }

      // v1 accounts were hashed from plaintext; the client now sends sha256(plaintext)
      // so a bcrypt.compare would always fail — prompt migration instead.
      if (row.password_hash_version === 1) {
        return {
          success: false,
          needsMigration: true,
          error: 'Your account needs a one-time security upgrade. Please set a new password.',
        };
      }

      // Verify password (v2: bcrypt of sha256 pre-hash from client)
      const isValid = await this.verifyPassword(password, row.password_hash);
      if (!isValid) {
        return { success: false, error: 'Invalid email or password' };
      }

      const user: User = {
        id: row.id,
        email: row.email,
        name: row.name,
        is_admin: row.is_admin,
        created_at: row.created_at,
      };

      // Create session
      const session = await this.createSession(user.id);

      return { success: true, user, session };
    } catch (error) {
      console.error('Login error:', error);
      return { success: false, error: 'Login failed' };
    }
  }

  /**
   * Migrate a v1 (plaintext-bcrypt) account to v2 (sha256-bcrypt).
   * Only available for v1 accounts, and only after the account's current
   * password has been verified against the stored v1 hash.
   *
   * @param currentPassword - the account's current password, as plain text
   *   (v1 hashes were computed from the plain text password)
   * @param newHashedPassword - SHA-256 pre-hash of the new password
   */
  async migratePassword(
    email: string,
    currentPassword: string,
    newHashedPassword: string
  ): Promise<{ success: true; user: User; session: { token: string; expiresAt: Date } } | { success: false; error: string }> {
    try {
      const result = await pool.query(
        'SELECT id, email, name, password_hash, password_hash_version, created_at FROM users WHERE email = $1',
        [email.toLowerCase()]
      );

      if (result.rows.length === 0) {
        return { success: false, error: 'Invalid email or password' };
      }

      const row = result.rows[0];

      // Only allow migration for v1 accounts
      if (row.password_hash_version !== 1 || !row.password_hash) {
        return { success: false, error: 'Invalid email or password' };
      }

      // The caller must know the current password before it can be replaced.
      if (!currentPassword || !(await this.verifyPassword(currentPassword, row.password_hash))) {
        return { success: false, error: 'Invalid email or password' };
      }

      const newHash = await this.hashPassword(newHashedPassword);

      // Guard against a concurrent migration: only a row still on v1 is updated.
      const update = await pool.query(
        'UPDATE users SET password_hash = $1, password_hash_version = 2 WHERE id = $2 AND password_hash_version = 1',
        [newHash, row.id]
      );
      if (update.rowCount === 0) {
        return { success: false, error: 'Invalid email or password' };
      }

      // Changing the password invalidates every older session (e.g. a stolen one).
      // Done before creating the new session so this login stays signed in.
      await this.revokeAllUserSessions(row.id);

      const user: User = {
        id: row.id,
        email: row.email,
        name: row.name,
        is_admin: row.is_admin,
        created_at: row.created_at,
      };

      const session = await this.createSession(user.id);

      return { success: true, user, session };
    } catch (error) {
      console.error('Password migration error:', error);
      return { success: false, error: 'Migration failed' };
    }
  }

  /**
   * Validate a session token and return the user if valid
   */
  async validateSession(token: string): Promise<User | null> {
    try {
      const privateMode = isPrivateUnit();
      const query = privateMode
        ? `SELECT u.id, u.email, u.name, u.is_admin, u.created_at,
                  s.id AS session_id, s.created_at AS session_created_at, s.last_seen_at AS session_last_seen_at
           FROM user_sessions s
           JOIN users u ON s.user_id = u.id
           WHERE s.token = $1 AND s.expires_at > NOW() AND u.is_active = true
             AND u.is_service_account = false`
        : `SELECT u.id, u.email, u.name, u.is_admin, u.created_at
           FROM user_sessions s
           JOIN users u ON s.user_id = u.id
           WHERE s.token = $1 AND s.expires_at > NOW() AND u.is_active = true
             AND u.is_service_account = false`;

      const result = await pool.query(query, [hashSessionToken(token)]);

      if (result.rows.length === 0) {
        return null;
      }

      const row = result.rows[0];
      if (privateMode) {
        const now = Date.now();
        const createdAtMs = row.session_created_at ? new Date(row.session_created_at).getTime() : now;
        const lastSeenMs = row.session_last_seen_at ? new Date(row.session_last_seen_at).getTime() : createdAtMs;

        if (now - createdAtMs > PRIVATE_SESSION_MAX_AGE_MS || now - lastSeenMs > PRIVATE_SESSION_IDLE_MS) {
          if (row.session_id) {
            await pool.query('DELETE FROM user_sessions WHERE id = $1', [row.session_id]).catch(() => undefined);
          }
          return null;
        }

        if (row.session_id && now - lastSeenMs >= PRIVATE_SESSION_TOUCH_INTERVAL_MS) {
          await pool.query(
            'UPDATE user_sessions SET last_seen_at = NOW() WHERE id = $1',
            [row.session_id],
          ).catch(() => undefined);
        }
      }

      return {
        id: row.id,
        email: row.email,
        name: row.name,
        is_admin: row.is_admin,
        created_at: row.created_at,
      };
    } catch (error) {
      console.error('Session validation error:', error);
      return null;
    }
  }

  /**
   * Delete all active sessions for a user (used on deactivation, password change/reset,
   * admin revoke-all-sessions, and sign-out-everywhere).
   */
  async revokeAllUserSessions(userId: string): Promise<number> {
    const result = await pool.query(
      'DELETE FROM user_sessions WHERE user_id = $1',
      [userId],
    );
    return result.rowCount ?? 0;
  }

  /**
   * Re-check the signed-in user's password (SHA-256 pre-hashed by the client,
   * exactly as for login) without creating a new session. Used to confirm the
   * user is present before sensitive operations.
   */
  async verifyUserPassword(userId: string, password: string): Promise<'valid' | 'invalid' | 'no_password'> {
    const result = await pool.query(
      'SELECT password_hash, password_hash_version FROM users WHERE id = $1 AND is_active = true',
      [userId]
    );
    const row = result.rows[0];
    if (!row) return 'invalid';
    if (!row.password_hash || row.password_hash_version === 1) return 'no_password';
    return (await this.verifyPassword(password, row.password_hash)) ? 'valid' : 'invalid';
  }

  /**
   * When the session identified by `token` was created, or null if it is not
   * a live session of `userId`.
   */
  async getSessionCreatedAt(token: string, userId: string): Promise<Date | null> {
    const result = await pool.query(
      'SELECT created_at FROM user_sessions WHERE token = $1 AND user_id = $2 AND expires_at > NOW()',
      [hashSessionToken(token), userId]
    );
    return result.rows[0]?.created_at ? new Date(result.rows[0].created_at) : null;
  }

  /**
   * Logout by deleting the session
   */
  async logout(token: string): Promise<{ success: boolean }> {
    try {
      await pool.query(
        'DELETE FROM user_sessions WHERE token = $1',
        [hashSessionToken(token)]
      );
      return { success: true };
    } catch (error) {
      console.error('Logout error:', error);
      return { success: false };
    }
  }

  /**
   * Clean up expired sessions (can be called periodically)
   */
  async cleanupExpiredSessions(): Promise<void> {
    try {
      await pool.query('DELETE FROM user_sessions WHERE expires_at < NOW()');
    } catch (error) {
      console.error('Session cleanup error:', error);
    }
  }

  /**
   * Returns the slug of the first active domain a non-admin user can access,
   * or null if none is assigned.
   */
  async getFirstDomainSlug(userId: string): Promise<string | null> {
    try {
      const disabled = getDisabledDomainSlugs();
      const result = disabled.length === 0
        ? await pool.query(
          `SELECT d.slug
           FROM user_domain_access uda
           JOIN domains d ON uda.domain_id = d.id
           WHERE uda.user_id = $1 AND d.is_active = true
           ORDER BY d.created_at ASC
           LIMIT 1`,
          [userId]
        )
        : await pool.query(
          `SELECT d.slug
           FROM user_domain_access uda
           JOIN domains d ON uda.domain_id = d.id
           WHERE uda.user_id = $1 AND d.is_active = true AND NOT (d.slug = ANY($2::text[]))
           ORDER BY d.created_at ASC
           LIMIT 1`,
          [userId, disabled]
        );
      return result.rows[0]?.slug ?? null;
    } catch (error) {
      console.error('getFirstDomainSlug error:', error);
      return null;
    }
  }

  /**
   * Checks whether a user has access to a specific domain slug.
   * Admins always have access. Non-admins need an entry in user_domain_access.
   */
  /**
   * Find or create a user from Google OAuth data, then return a session.
   * - Existing google_id → update name/email if changed, return session
   * - No google_id but same email → link google_id to existing account
   * - New user → create account (no password), grant default domain access
   */
  async loginWithGoogle(
    googleId: string,
    email: string,
    name: string | null,
    skipDefaultDomain: boolean = false,
    options: { invited?: boolean } = {},
  ): Promise<
    { success: true; user: User; session: { token: string; expiresAt: Date } } |
    { success: false; error: string }
  > {
    if (isPrivateOrMisconfigured()) {
      return { success: false, error: 'Google sign-in is disabled in private mode' };
    }
    try {
      // Try by google_id first
      let row = (await pool.query(
        'SELECT id, email, name, is_admin, created_at FROM users WHERE google_id = $1',
        [googleId],
      )).rows[0] ?? null;

      if (row) {
        // Update name/email in case they changed in Google account
        await pool.query(
          'UPDATE users SET email = $1, name = COALESCE($2, name) WHERE id = $3',
          [email.toLowerCase(), name, row.id],
        );
      } else {
        // Try to link to existing account with same email
        const byEmail = await pool.query(
          'SELECT id, email, name, is_admin, created_at FROM users WHERE email = $1',
          [email.toLowerCase()],
        );

        if (byEmail.rows.length > 0) {
          // Link Google ID to the existing password-based account
          await pool.query('UPDATE users SET google_id = $1 WHERE id = $2', [googleId, byEmail.rows[0].id]);
          row = byEmail.rows[0];
        } else {
          // Brand-new user via Google
          const isFirstUser = await this.isFirstRealUser();

          // Same policy as register(): no new accounts unless first user,
          // validated invite, or ALLOW_REGISTRATION=true.
          if (!isFirstUser && !options.invited && !isOpenRegistrationEnabled()) {
            return { success: false, error: REGISTRATION_CLOSED_MESSAGE };
          }

          const created = await pool.query(
            `INSERT INTO users (email, name, is_admin, google_id)
             VALUES ($1, $2, $3, $4)
             RETURNING id, email, name, is_admin, created_at`,
            [email.toLowerCase(), name ?? null, isFirstUser, googleId],
          );
          row = created.rows[0];

          // Skipped when a pending invite is about to grant a specific
          // domain instead — see the google/callback route.
          if (!isFirstUser && !skipDefaultDomain) {
            await pool.query(
              `INSERT INTO user_domain_access (user_id, domain_id)
               SELECT $1, id FROM domains WHERE slug = 'chat' AND is_active = true
               ON CONFLICT DO NOTHING`,
              [row.id],
            );
          }
        }
      }

      const user: User = {
        id: row.id,
        email: row.email,
        name: row.name,
        is_admin: row.is_admin,
        created_at: row.created_at,
      };

      const session = await this.createSession(user.id);
      return { success: true, user, session };
    } catch (error) {
      console.error('Google login error:', error);
      return { success: false, error: 'Google login failed' };
    }
  }

  /**
   * Validates an invite token against the given email, grants domain access to userId,
   * and marks the token as used. Call this after the user is authenticated.
   */
  async consumeInviteToken(
    token: string,
    userId: string,
    email: string,
    issueApiKey: boolean = true,
  ): Promise<
    { success: true; domainSlug: string; apiKeySecret?: string } | { success: false; error: string }
  > {
    if (isPrivateOrMisconfigured()) {
      return { success: false, error: 'Legacy invites are disabled in private mode' };
    }
    try {
      const res = await pool.query(
        `SELECT email, domain_slug, used_at, expires_at, issue_api_key
         FROM invite_tokens WHERE token = $1`,
        [token],
      );
      if (res.rows.length === 0) return { success: false, error: 'Invalid invite token' };
      const row = res.rows[0];
      if (row.used_at) return { success: false, error: 'Invite already used' };
      if (new Date(row.expires_at) < new Date()) return { success: false, error: 'Invite expired' };
      if (row.email !== email.toLowerCase()) return { success: false, error: 'Email mismatch' };

      // Grant domain access
      await pool.query(
        `INSERT INTO user_domain_access (user_id, domain_id)
         SELECT $1, d.id FROM domains d WHERE d.slug = $2 AND d.is_active = true
         ON CONFLICT DO NOTHING`,
        [userId, row.domain_slug],
      );

      // Mark as used
      await pool.query(
        'UPDATE invite_tokens SET used_at = NOW() WHERE token = $1',
        [token],
      );

      let apiKeySecret: string | undefined;
      if (row.issue_api_key && issueApiKey) {
        const created = await apiKeyService.create({
          userId,
          name: 'Issued at signup',
          scopes: ['health:proxy:read'],
        });
        apiKeySecret = created.secret;
      }

      return { success: true, domainSlug: row.domain_slug, apiKeySecret };
    } catch (error) {
      console.error('consumeInviteToken error:', error);
      return { success: false, error: 'Failed to consume invite token' };
    }
  }

  async canAccessDomain(userId: string, isAdmin: boolean, slug: string): Promise<boolean> {
    if (!isDomainEnabled(slug)) return false;
    if (isAdmin) return true;
    try {
      const result = await pool.query(
        `SELECT 1
         FROM user_domain_access uda
         JOIN domains d ON uda.domain_id = d.id
         WHERE uda.user_id = $1 AND d.slug = $2 AND d.is_active = true
         LIMIT 1`,
        [userId, slug]
      );
      return result.rows.length > 0;
    } catch (error) {
      console.error('canAccessDomain error:', error);
      return false;
    }
  }
}
