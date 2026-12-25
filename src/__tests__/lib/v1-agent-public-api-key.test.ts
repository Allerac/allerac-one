/** @jest-environment node */

const mockQuery = jest.fn();
const mockApiKeyCreate = jest.fn();

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: { query: (...args: unknown[]) => mockQuery(...args) },
}));

jest.mock('@/app/services/api-keys/api-key.service', () => ({
  apiKeyService: {
    create: (...args: unknown[]) => mockApiKeyCreate(...args),
  },
}));

import { createAgentPublicApiKey, listAgentPublicApiKeys } from '@/app/lib/v1-agent-page';

describe('createAgentPublicApiKey service-account isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApiKeyCreate.mockResolvedValue({
      apiKey: {
        id: 'key-1',
        name: 'widget',
        prefix: 'alr_live_1234',
        scopes: ['chat:read', 'chat:write'],
        createdAt: new Date('2026-12-25T00:00:00.000Z'),
      },
      secret: 'alr_live_secret',
    });
  });

  it('reuses an existing single-domain non-admin service account', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'dom-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'svc-user-1' }] });

    const result = await createAgentPublicApiKey('alleracweb', 'widget');

    expect(result.apiKey.id).toBe('key-1');
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(String(mockQuery.mock.calls[1][0])).toContain('u.is_service_account = TRUE');
    expect(String(mockQuery.mock.calls[1][0])).toContain('LOWER(u.email) = LOWER($2)');
    expect(mockQuery.mock.calls[1][1]).toEqual(['dom-1', 'bot-alleracweb@allerac.local']);
    expect(mockApiKeyCreate).toHaveBeenCalledWith({
      userId: 'svc-user-1',
      name: 'widget',
      scopes: ['chat:read', 'chat:write'],
    });
  });

  it('only reuses the dedicated bot account email for the unit, not any single-domain service account', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'dom-1' }] })
      .mockResolvedValueOnce({ rows: [] }) // reuse query restricted to the reserved bot email finds nothing
      .mockResolvedValueOnce({ rows: [] }) // no existing user with reserved email
      .mockResolvedValueOnce({ rows: [{ id: 'new-svc-web' }] }) // INSERT INTO users
      .mockResolvedValueOnce({ rows: [] }); // INSERT INTO user_domain_access

    await createAgentPublicApiKey('openworld', 'site-key');

    const reuseSql = String(mockQuery.mock.calls[1][0]);
    expect(reuseSql).toContain('LOWER(u.email) = LOWER($2)');
    expect(mockQuery.mock.calls[1][1]).toEqual(['dom-1', 'bot-openworld@allerac.local']);
    const insertUserCall = mockQuery.mock.calls[3];
    expect(String(insertUserCall[0])).toContain('INSERT INTO users');
    expect(insertUserCall[1][0]).toBe('bot-openworld@allerac.local');
    expect(mockApiKeyCreate).toHaveBeenCalledWith({
      userId: 'new-svc-web',
      name: 'site-key',
      scopes: ['chat:read', 'chat:write'],
    });
  });

  it('reuses the account created concurrently when the insert race resolves to a dedicated service account', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'dom-1' }] })
      .mockResolvedValueOnce({ rows: [] }) // reuse
      .mockResolvedValueOnce({ rows: [] }) // existing by email
      .mockResolvedValueOnce({ rows: [] }) // INSERT ... ON CONFLICT DO NOTHING returned nothing
      .mockResolvedValueOnce({ rows: [{ id: 'raced-svc', is_admin: false, is_service_account: true }] })
      .mockResolvedValueOnce({ rows: [{ count: 0 }] }) // not bound to another domain
      .mockResolvedValueOnce({ rows: [] }); // INSERT INTO user_domain_access

    await createAgentPublicApiKey('alleracweb', 'widget');

    const otherDomainCall = mockQuery.mock.calls[5];
    expect(String(otherDomainCall[0])).toContain('domain_id <> $2');
    expect(otherDomainCall[1]).toEqual(['raced-svc', 'dom-1']);
    expect(String(mockQuery.mock.calls[6][0])).toContain('INSERT INTO user_domain_access');
    expect(mockApiKeyCreate).toHaveBeenCalledWith({
      userId: 'raced-svc',
      name: 'widget',
      scopes: ['chat:read', 'chat:write'],
    });
  });

  it('fails closed when the account found after an insert race is bound to another domain', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'dom-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'raced-other', is_admin: false, is_service_account: true }] })
      .mockResolvedValueOnce({ rows: [{ count: 1 }] });

    await expect(createAgentPublicApiKey('alleracweb', 'widget')).rejects.toThrow(/another domain/i);
    expect(mockQuery).toHaveBeenCalledTimes(6);
    expect(mockQuery.mock.calls.some(call => String(call[0]).includes('INSERT INTO user_domain_access'))).toBe(false);
    expect(mockApiKeyCreate).not.toHaveBeenCalled();
  });

  it('fails closed when the account found after an insert race is a human account', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'dom-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'raced-human', is_admin: false, is_service_account: false }] });

    await expect(createAgentPublicApiKey('alleracweb', 'widget')).rejects.toThrow(/existing user account/i);
    expect(mockQuery.mock.calls.some(call => String(call[0]).includes('INSERT INTO user_domain_access'))).toBe(false);
    expect(mockApiKeyCreate).not.toHaveBeenCalled();
  });

  it('creates a dedicated service account with is_service_account = TRUE when none exists', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'dom-1' }] })
      .mockResolvedValueOnce({ rows: [] }) // no existing single-domain service account
      .mockResolvedValueOnce({ rows: [] }) // no existing user with reserved email
      .mockResolvedValueOnce({ rows: [{ id: 'new-svc-1' }] }) // INSERT INTO users
      .mockResolvedValueOnce({ rows: [] }); // INSERT INTO user_domain_access

    const result = await createAgentPublicApiKey('openworld', 'site-key');

    expect(result.secret).toBe('alr_live_secret');
    const insertSql = String(mockQuery.mock.calls[3][0]);
    expect(insertSql).toContain('is_service_account');
    expect(insertSql).toContain('ON CONFLICT (email) DO NOTHING');
    expect(mockApiKeyCreate).toHaveBeenCalledWith({
      userId: 'new-svc-1',
      name: 'site-key',
      scopes: ['chat:read', 'chat:write'],
    });
  });

  it('fails closed when the reserved bot email belongs to a human account', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'dom-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'human-1', is_admin: false, is_service_account: false }] });

    await expect(createAgentPublicApiKey('alleracweb', 'widget')).rejects.toThrow(/existing user account/i);
    expect(mockApiKeyCreate).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it('fails closed when the reserved bot email belongs to an admin account', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'dom-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'admin-1', is_admin: true, is_service_account: true }] });

    await expect(createAgentPublicApiKey('alleracweb', 'widget')).rejects.toThrow(/existing user account/i);
    expect(mockApiKeyCreate).not.toHaveBeenCalled();
  });

  it('fails closed when an existing service account with the reserved email is bound to another domain', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'dom-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'svc-other', is_admin: false, is_service_account: true }] })
      .mockResolvedValueOnce({ rows: [{ count: 1 }] });

    await expect(createAgentPublicApiKey('alleracweb', 'widget')).rejects.toThrow(/another domain/i);
    expect(mockApiKeyCreate).not.toHaveBeenCalled();
  });

  it('filters listAgentPublicApiKeys to service accounts only', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listAgentPublicApiKeys('alleracweb');
    expect(String(mockQuery.mock.calls[0][0])).toContain('u.is_service_account = TRUE');
  });
});
