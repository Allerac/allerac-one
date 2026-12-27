import '../../../__tests__/__mocks__/db'; // Import mock first
import crypto from 'crypto';
import { AuthService, User, hashSessionToken } from '@/app/services/auth/auth.service';
import pool from '@/app/clients/db';

jest.mock('bcrypt', () => ({
  hash: jest.fn(async (password) => `hashed_${password}`),
  compare: jest.fn(async (password, hash) => hash === `hashed_${password}`),
}));

const mockQuery = (pool as any).query;

describe('AuthService', () => {
  let authService: AuthService;

  beforeEach(() => {
    jest.clearAllMocks();
    authService = new AuthService();
  });

  describe('hashPassword()', () => {
    it('should hash password using bcrypt', async () => {
      const password = 'testPassword123';
      const hash = await authService.hashPassword(password);

      expect(hash).toContain('hashed_');
      expect(hash).toContain(password);
    });

    it('should return different hash for different passwords', async () => {
      const hash1 = await authService.hashPassword('password1');
      const hash2 = await authService.hashPassword('password2');

      expect(hash1).not.toBe(hash2);
    });
  });

  describe('verifyPassword()', () => {
    it('should return true for matching password and hash', async () => {
      const password = 'testPassword123';
      const hash = `hashed_${password}`;

      const result = await authService.verifyPassword(password, hash);
      expect(result).toBe(true);
    });

    it('should return false for non-matching password', async () => {
      const hash = 'hashed_testPassword123';
      const result = await authService.verifyPassword('wrongPassword', hash);
      expect(result).toBe(false);
    });
  });

  describe('generateSessionToken()', () => {
    it('should generate a hex token', () => {
      const token = authService.generateSessionToken();

      expect(typeof token).toBe('string');
      expect(token.length).toBeGreaterThan(0);
      // Should be hex (base16)
      expect(/^[0-9a-f]+$/.test(token)).toBe(true);
    });

    it('should generate unique tokens', () => {
      const token1 = authService.generateSessionToken();
      const token2 = authService.generateSessionToken();

      expect(token1).not.toBe(token2);
    });
  });

  describe('createSession()', () => {
    it('should insert session and return token with expiresAt', async () => {
      const userId = 'user_123';
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await authService.createSession(userId);

      expect(result.token).toBeDefined();
      expect(typeof result.token).toBe('string');
      expect(result.expiresAt).toBeInstanceOf(Date);
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO user_sessions'),
        expect.arrayContaining([userId])
      );
    });

    it('should set expiry to 7 days from now', async () => {
      const userId = 'user_456';
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const beforeCall = new Date();
      const result = await authService.createSession(userId);
      const afterCall = new Date();

      // Expected: 7 days from now
      const expectedMin = new Date(beforeCall);
      expectedMin.setDate(expectedMin.getDate() + 7);
      const expectedMax = new Date(afterCall);
      expectedMax.setDate(expectedMax.getDate() + 7);

      expect(result.expiresAt.getTime()).toBeGreaterThanOrEqual(expectedMin.getTime());
      expect(result.expiresAt.getTime()).toBeLessThanOrEqual(expectedMax.getTime());
    });
  });

  describe('register()', () => {
    it('should register new user with email and password', async () => {
      const email = 'newuser@test.com';
      const password = 'password123';
      const name = 'Test User';

      // Query: check existing user
      mockQuery.mockResolvedValueOnce({ rows: [] });
      // Query: insert user
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
      // Query: insert user
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user_new_123',
            email,
            name,
            created_at: new Date(),
          },
        ],
      });
      // Query: create session
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await authService.register(email, password, name);

      expect(result.success).toBe(true);
      expect((result as any).user.email).toBe(email);
      expect((result as any).user.name).toBe(name);
      expect((result as any).session.token).toBeDefined();
    });

    it('should lowercase email before checking', async () => {
      const email = 'TestUser@EXAMPLE.COM';

      mockQuery.mockResolvedValueOnce({ rows: [] }); // No existing user
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] }); // First user check
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user_123',
            email: email.toLowerCase(),
            name: null,
            created_at: new Date(),
          },
        ],
      });
      mockQuery.mockResolvedValueOnce({ rows: [] }); // Session

      await authService.register(email, 'password123');

      // Verify first query (checking existing) was lowercased
      const firstCall = mockQuery.mock.calls[0];
      expect(firstCall[1]).toContain(email.toLowerCase());
    });

    it('should ignore the seeded dev user when deciding the first admin', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] }); // No existing user
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] }); // No real users yet
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user_123',
            email: 'first@test.com',
            name: null,
            is_admin: true,
            created_at: new Date(),
          },
        ],
      });
      mockQuery.mockResolvedValueOnce({ rows: [] }); // Session

      const result = await authService.register('first@test.com', 'password123');

      expect(result.success).toBe(true);
      expect(mockQuery.mock.calls[1][0]).toContain('email <> $1');
      expect(mockQuery.mock.calls[1][1]).toEqual(['dev@local.host']);
      expect(mockQuery.mock.calls[2][1][3]).toBe(true);
    });

    it('should return error when email already exists', async () => {
      const email = 'existing@test.com';

      // User already exists
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'user_existing' }],
      });

      const result = await authService.register(email, 'password', 'Test');

      expect(result.success).toBe(false);
      expect((result as any).error).toBe('Email already registered');
    });

    it('should use null for name if not provided', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] }); // No existing
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] }); // First user check
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user_123',
            email: 'test@test.com',
            name: null,
            created_at: new Date(),
          },
        ],
      });
      mockQuery.mockResolvedValueOnce({ rows: [] }); // Session

      await authService.register('test@test.com', 'password123');

      // Check INSERT call used null for name
      const insertCall = mockQuery.mock.calls[2];
      expect(insertCall[1]).toContain(null);
    });

    it('should handle registration errors with generic message', async () => {
      mockQuery.mockRejectedValueOnce(new Error('Database error'));

      const result = await authService.register('test@test.com', 'password', 'Test');

      expect(result.success).toBe(false);
      expect((result as any).error).toBe('Registration failed');
    });
  });

  describe('registration policy (ALLOW_REGISTRATION)', () => {
    const originalAllowRegistration = process.env.ALLOW_REGISTRATION;

    beforeEach(() => {
      delete process.env.ALLOW_REGISTRATION;
    });

    afterAll(() => {
      if (originalAllowRegistration === undefined) delete process.env.ALLOW_REGISTRATION;
      else process.env.ALLOW_REGISTRATION = originalAllowRegistration;
    });

    const insertCalls = () => mockQuery.mock.calls.filter(
      ([sql]: [string]) => typeof sql === 'string' && sql.includes('INSERT INTO users'),
    );

    it('rejects public sign-up by default once a user exists', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] }); // No existing user with this email
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '1' }] }); // An admin already exists

      const result = await authService.register('stranger@test.com', 'password123');

      expect(result).toEqual({
        success: false,
        error: 'Registration is closed on this instance. Ask an administrator for an invite.',
      });
      expect(insertCalls()).toHaveLength(0);
    });

    it('still lets the first user register while closed (first-admin setup)', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'admin_1', email: 'owner@test.com', name: null, is_admin: true, created_at: new Date() }],
      });
      mockQuery.mockResolvedValueOnce({ rows: [] }); // Session

      const result = await authService.register('owner@test.com', 'password123');

      expect(result.success).toBe(true);
      expect(insertCalls()[0][1][3]).toBe(true); // is_admin
    });

    it('lets an invited user register while closed', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '3' }] });
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'user_2', email: 'invited@test.com', name: null, is_admin: false, created_at: new Date() }],
      });
      mockQuery.mockResolvedValueOnce({ rows: [] }); // Session

      const result = await authService.register('invited@test.com', 'password123', undefined, true, { invited: true });

      expect(result.success).toBe(true);
      expect(insertCalls()[0][1][3]).toBe(false); // never admin
    });

    it('allows open sign-up (as non-admin) only when ALLOW_REGISTRATION=true', async () => {
      process.env.ALLOW_REGISTRATION = 'true';
      mockQuery.mockResolvedValueOnce({ rows: [] });
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '1' }] });
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'user_3', email: 'open@test.com', name: null, is_admin: false, created_at: new Date() }],
      });
      mockQuery.mockResolvedValueOnce({ rows: [] }); // Default chat domain grant
      mockQuery.mockResolvedValueOnce({ rows: [] }); // Session

      const result = await authService.register('open@test.com', 'password123');

      expect(result.success).toBe(true);
      expect(insertCalls()[0][1][3]).toBe(false);
    });

    it('rejects brand-new Google accounts by default once a user exists', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] }); // No user with this google_id
      mockQuery.mockResolvedValueOnce({ rows: [] }); // No user with this email
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '1' }] }); // Not the first user

      const result = await authService.loginWithGoogle('google-123', 'stranger@gmail.com', 'Stranger');

      expect(result).toEqual({
        success: false,
        error: 'Registration is closed on this instance. Ask an administrator for an invite.',
      });
      expect(insertCalls()).toHaveLength(0);
    });
  });

  describe('login()', () => {
    it('should login v2 user with correct credentials', async () => {
      const email = 'user@test.com';
      const password = 'password123';
      const hashedPassword = `hashed_${password}`;

      // Query: find user
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user_123',
            email,
            name: 'Test User',
            password_hash: hashedPassword,
            password_hash_version: 2, // v2 account
            created_at: new Date(),
          },
        ],
      });
      // Query: create session
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await authService.login(email, password);

      expect(result.success).toBe(true);
      expect((result as any).user.email).toBe(email);
      expect((result as any).session.token).toBeDefined();
    });

    it('should return needsMigration for v1 users', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user_v1',
            email: 'user@test.com',
            password_hash: 'some_hash',
            password_hash_version: 1, // v1 account!
            created_at: new Date(),
          },
        ],
      });

      const result = await authService.login('user@test.com', 'password');

      expect(result.success).toBe(false);
      expect((result as any).needsMigration).toBe(true);
      expect((result as any).error).toContain('security upgrade');
    });

    it('should return generic error for non-existent user', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await authService.login('nonexistent@test.com', 'password');

      expect(result.success).toBe(false);
      expect((result as any).error).toBe('Invalid email or password');
      expect((result as any).needsMigration).toBeUndefined();
    });

    it('should return generic error for wrong password', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user_123',
            email: 'user@test.com',
            password_hash: 'hashed_correctPassword',
            password_hash_version: 2,
            created_at: new Date(),
          },
        ],
      });

      const result = await authService.login('user@test.com', 'wrongPassword');

      expect(result.success).toBe(false);
      expect((result as any).error).toBe('Invalid email or password');
    });

    it('should lowercase email for lookup', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      await authService.login('TestUser@EXAMPLE.COM', 'password');

      const callEmail = mockQuery.mock.calls[0][1][0];
      expect(callEmail).toBe('testuser@example.com');
    });

    it('should handle login errors with generic message', async () => {
      mockQuery.mockRejectedValueOnce(new Error('DB error'));

      const result = await authService.login('user@test.com', 'password');

      expect(result.success).toBe(false);
      expect((result as any).error).toBe('Login failed');
    });
  });

  describe('migratePassword()', () => {
    const currentPassword = 'legacy-password';
    const newPassword = 'newpassword123';
    const v1Row = {
      id: 'user_v1',
      email: 'v1user@test.com',
      name: 'V1 User',
      password_hash: `hashed_${currentPassword}`,
      password_hash_version: 1,
      created_at: new Date(),
    };

    it('should migrate a v1 account to v2 after verifying the current password', async () => {
      // Query: find v1 user
      mockQuery.mockResolvedValueOnce({ rows: [v1Row] });
      // Query: update password
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });
      // Query: revoke older sessions
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 2 });
      // Query: create session
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await authService.migratePassword(v1Row.email, currentPassword, newPassword);

      expect(result.success).toBe(true);
      expect((result as any).user.email).toBe(v1Row.email);
      expect((result as any).session.token).toBeDefined();

      // Check update query
      const updateCall = mockQuery.mock.calls[1];
      expect(updateCall[0]).toContain('UPDATE users');
      expect(updateCall[0]).toContain('password_hash_version = 1');
      expect(updateCall[1][0]).toBe(`hashed_${newPassword}`);
      expect(updateCall[1][1]).toBe('user_v1'); // user ID

      // Older sessions are revoked after the password update and before the new session is created.
      const revokeIndex = mockQuery.mock.calls.findIndex(([sql]: [string]) =>
        String(sql).includes('DELETE FROM user_sessions WHERE user_id'),
      );
      const insertIndex = mockQuery.mock.calls.findIndex(([sql]: [string]) =>
        String(sql).includes('INSERT INTO user_sessions'),
      );
      expect(revokeIndex).toBeGreaterThan(1);
      expect(insertIndex).toBeGreaterThan(revokeIndex);
      expect(mockQuery.mock.calls[revokeIndex][1]).toEqual(['user_v1']);
    });

    it('should not revoke sessions when migration fails', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [v1Row] });

      await authService.migratePassword(v1Row.email, 'wrong-password', newPassword);

      expect(mockQuery.mock.calls.some(([sql]: [string]) => String(sql).includes('DELETE FROM user_sessions'))).toBe(false);
    });

    it('should not change the password or create a session when the current password is wrong', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [v1Row] });

      const result = await authService.migratePassword(v1Row.email, 'wrong-password', newPassword);

      expect(result.success).toBe(false);
      expect(result.success ? undefined : result.error).toBe('Invalid email or password');
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls.some(([sql]: [string]) => String(sql).includes('UPDATE users'))).toBe(false);
    });

    it('should not change the password when the current password is missing', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [v1Row] });

      const result = await authService.migratePassword(
        v1Row.email,
        undefined as unknown as string,
        newPassword
      );

      expect(result.success).toBe(false);
      expect(result.success ? undefined : result.error).toBe('Invalid email or password');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('should fail when the account was migrated concurrently', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [v1Row] });
      // The guarded UPDATE matches no row because the version is no longer 1
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });

      const result = await authService.migratePassword(v1Row.email, currentPassword, newPassword);

      expect(result.success).toBe(false);
      expect(result.success ? undefined : result.error).toBe('Invalid email or password');
      expect(mockQuery).toHaveBeenCalledTimes(2);
    });

    it('should reject migration for v2 accounts', async () => {
      // User is already v2
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user_v2',
            email: 'v2user@test.com',
            password_hash: `hashed_${currentPassword}`,
            password_hash_version: 2,
            created_at: new Date(),
          },
        ],
      });

      const result = await authService.migratePassword(
        'v2user@test.com',
        currentPassword,
        newPassword
      );

      expect(result.success).toBe(false);
      expect((result as any).error).toBe('Invalid email or password');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('should return error for non-existent user', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await authService.migratePassword(
        'nonexistent@test.com',
        currentPassword,
        'password'
      );

      expect(result.success).toBe(false);
      expect((result as any).error).toBe('Invalid email or password');
    });

    it('should handle migration errors', async () => {
      mockQuery.mockRejectedValueOnce(new Error('DB error'));

      const result = await authService.migratePassword('user@test.com', currentPassword, 'password');

      expect(result.success).toBe(false);
      expect((result as any).error).toBe('Migration failed');
    });
  });

  describe('validateSession()', () => {
    it('should return user for valid active session', async () => {
      const token = 'valid_token_123';
      const user = {
        id: 'user_123',
        email: 'user@test.com',
        name: 'Test User',
        created_at: new Date(),
      };

      // Query: JOIN user_sessions with users (expires_at > NOW())
      mockQuery.mockResolvedValueOnce({
        rows: [user],
      });

      const result = await authService.validateSession(token);

      expect(result).toEqual(user);
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('JOIN users u ON s.user_id = u.id'),
        [hashSessionToken(token)]
      );
    });

    it('should return null for non-existent token', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await authService.validateSession('invalid_token');

      expect(result).toBeNull();
    });

    it('should return null on database error', async () => {
      mockQuery.mockRejectedValueOnce(new Error('Query failed'));

      const result = await authService.validateSession('token');

      expect(result).toBeNull();
    });

    it('should filter by expires_at > NOW() in query', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      await authService.validateSession('token');

      const query = mockQuery.mock.calls[0][0];
      expect(query).toContain('expires_at > NOW()');
    });
  });

  describe('logout()', () => {
    it('should delete session and return success', async () => {
      const token = 'token_to_logout';
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await authService.logout(token);

      expect(result.success).toBe(true);
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM user_sessions WHERE token'),
        [hashSessionToken(token)]
      );
    });

    it('should return false on error', async () => {
      mockQuery.mockRejectedValueOnce(new Error('Delete failed'));

      const result = await authService.logout('token');

      expect(result.success).toBe(false);
    });
  });

  describe('session token hashing', () => {
    it('stores only the SHA-256 hash in user_sessions and returns the raw token', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await authService.createSession('user_hash_1');
      const expectedHash = crypto.createHash('sha256').update(result.token).digest('hex');

      const [, params] = mockQuery.mock.calls[0];
      expect(params[1]).toBe(expectedHash);
      expect(params[1]).not.toBe(result.token);
    });

    it('hashes the token when checking session creation time', async () => {
      const rawToken = 'raw_session_token_abc';
      const createdAt = new Date('2026-12-26T10:00:00Z');
      mockQuery.mockResolvedValueOnce({ rows: [{ created_at: createdAt }] });

      const result = await authService.getSessionCreatedAt(rawToken, 'user_1');

      expect(result).toEqual(createdAt);
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('SELECT created_at FROM user_sessions WHERE token = $1'),
        [hashSessionToken(rawToken), 'user_1'],
      );
    });

    it('does not authenticate plaintext token rows in user_sessions', async () => {
      const rawToken = 'legacy_plaintext_session_token';
      const plaintextStore = new Map<string, { id: string; email: string }>([
        [rawToken, { id: 'u-legacy', email: 'legacy@example.com' }],
      ]);

      mockQuery.mockImplementationOnce(async (_sql: string, params: unknown[]) => {
        const queriedToken = String(params[0]);
        const row = plaintextStore.get(queriedToken);
        return { rows: row ? [row] : [] };
      });

      const user = await authService.validateSession(rawToken);
      expect(user).toBeNull();
    });
  });

  describe('cleanupExpiredSessions()', () => {
    it('should delete expired sessions', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      await authService.cleanupExpiredSessions();

      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM user_sessions WHERE expires_at < NOW()')
      );
    });

    it('should handle cleanup errors gracefully', async () => {
      mockQuery.mockRejectedValueOnce(new Error('Cleanup failed'));

      // Should not throw
      await expect(authService.cleanupExpiredSessions()).resolves.toBeUndefined();
    });
  });
});
