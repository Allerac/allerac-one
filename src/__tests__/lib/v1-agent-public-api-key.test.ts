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
    expect(mockApiKeyCreate).toHaveBeenCalledWith({
      userId: 'svc-user-1',
      name: 'widget',
      scopes: ['chat:read', 'chat:write'],
    });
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
