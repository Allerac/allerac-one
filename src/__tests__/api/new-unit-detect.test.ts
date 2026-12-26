/** @jest-environment node */
import { POST } from '@/app/api/v1/new-unit/detect/route';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { ForbiddenError, UnauthorizedError } from '@/app/lib/auth-session';
import { detectUnit, NewUnitDetectValidationError } from '@/app/lib/v1-new-unit-detect';

jest.mock('@/app/api/v1/_lib/auth', () => ({
  requireSessionAdmin: jest.fn(),
}));

jest.mock('@/app/lib/auth-session', () => ({
  UnauthorizedError: class UnauthorizedError extends Error {},
  ForbiddenError: class ForbiddenError extends Error {},
}));

const admin = requireSessionAdmin as jest.Mock;

function makeRequest(body: unknown): Request {
  return new Request('http://localhost/api/v1/new-unit/detect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/v1/new-unit/detect', () => {
  const prevUi = process.env.ALLERAC_V1_UI_ENABLED;
  const prevNewUnit = process.env.ALLERAC_V1_NEW_UNIT_ENABLED;

  afterEach(() => {
    if (prevUi === undefined) delete process.env.ALLERAC_V1_UI_ENABLED;
    else process.env.ALLERAC_V1_UI_ENABLED = prevUi;
    if (prevNewUnit === undefined) delete process.env.ALLERAC_V1_NEW_UNIT_ENABLED;
    else process.env.ALLERAC_V1_NEW_UNIT_ENABLED = prevNewUnit;
    jest.clearAllMocks();
  });

  it('returns 404 when V1 UI or New unit flag is off', async () => {
    delete process.env.ALLERAC_V1_UI_ENABLED;
    delete process.env.ALLERAC_V1_NEW_UNIT_ENABLED;
    const res1 = await POST(makeRequest({ hostname: 'website.allerac.ai' }));
    expect(res1.status).toBe(404);
    expect(admin).not.toHaveBeenCalled();

    process.env.ALLERAC_V1_UI_ENABLED = 'true';
    delete process.env.ALLERAC_V1_NEW_UNIT_ENABLED;
    const res2 = await POST(makeRequest({ hostname: 'website.allerac.ai' }));
    expect(res2.status).toBe(404);
    expect(admin).not.toHaveBeenCalled();
  });

  it('returns 401 for unauthenticated callers and 403 for non-admins', async () => {
    process.env.ALLERAC_V1_UI_ENABLED = 'true';
    process.env.ALLERAC_V1_NEW_UNIT_ENABLED = 'true';

    admin.mockRejectedValueOnce(new UnauthorizedError('no session'));
    expect((await POST(makeRequest({ hostname: 'website.allerac.ai' }))).status).toBe(401);

    admin.mockRejectedValueOnce(new ForbiddenError('not admin'));
    expect((await POST(makeRequest({ hostname: 'website.allerac.ai' }))).status).toBe(403);
  });

  it('rejects invalid hostnames, disallowed domains, and bad slugs with 400', async () => {
    process.env.ALLERAC_V1_UI_ENABLED = 'true';
    process.env.ALLERAC_V1_NEW_UNIT_ENABLED = 'true';
    admin.mockResolvedValue({ id: 'admin' });

    expect((await POST(makeRequest({ hostname: 'http://127.0.0.1' }))).status).toBe(400);
    expect((await POST(makeRequest({ hostname: 'evil.example.com' }))).status).toBe(400);
    expect((await POST(makeRequest({ hostname: 'website.allerac.ai', slug: '../bad' }))).status).toBe(400);
  });
});

describe('detectUnit SSRF & HTTP handling', () => {
  const publicLookup = jest.fn(async () => [{ address: '104.21.10.5', family: 4 }]);
  const invUnavailable = jest.fn(async () => ({
    available: false as const,
    path: '/app/units-inventory/units-inventory.json',
    reason: 'not_found' as const,
  }));

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('blocks SSRF when DNS resolves to a private or loopback IP without calling fetch', async () => {
    const fetchFn = jest.fn();
    await expect(
      detectUnit(
        { hostname: 'website.allerac.ai' },
        {
          lookup: async () => [{ address: '127.0.0.1', family: 4 }],
          fetchFn: fetchFn as unknown as typeof fetch,
          readInventory: invUnavailable,
        },
      ),
    ).rejects.toThrow(NewUnitDetectValidationError);
    expect(fetchFn).not.toHaveBeenCalled();

    await expect(
      detectUnit(
        { hostname: 'website.allerac.ai' },
        {
          lookup: async () => [{ address: '::ffff:169.254.169.254', family: 6 }],
          fetchFn: fetchFn as unknown as typeof fetch,
          readInventory: invUnavailable,
        },
      ),
    ).rejects.toThrow(NewUnitDetectValidationError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns online on HTTP 200 with redirect:error and inventory status', async () => {
    const fetchFn = jest.fn(async () => new Response(JSON.stringify({ version: '1.1.0' }), { status: 200 }));
    const now = new Date('2026-12-26T12:00:00Z');
    const result = await detectUnit(
      { hostname: 'website.allerac.ai', slug: 'website' },
      {
        lookup: publicLookup,
        fetchFn: fetchFn as unknown as typeof fetch,
        now: () => now,
        readInventory: async () => ({
          available: true,
          path: '/app/units-inventory/units-inventory.json',
          inventory: {
            schemaVersion: 1,
            server: 'edinburgh',
            generatedAt: '2026-12-26T11:55:00Z',
            droppedUnits: 0,
            units: [
              {
                name: 'website',
                role: 'unit',
                profile: 'alleracweb',
                appPort: 8084,
                hostname: 'website.allerac.ai',
                branch: 'unit/website',
                commit: 'abc1234',
                status: 'running',
                worktree: '/home/u/allerac-units/website',
                containers: [],
                lastBackup: null,
                probe: { reachable: true, release: null, commit: null, builtAt: null },
                spend: null,
              },
            ],
          },
        }),
      },
    );

    expect(fetchFn).toHaveBeenCalledWith(
      'https://website.allerac.ai/api/v1/version',
      expect.objectContaining({ method: 'GET', redirect: 'error', cache: 'no-store' }),
    );
    expect(result.status).toBe('online');
    expect(result.httpStatus).toBe(200);
    expect(result.checkedUrl).toBe('https://website.allerac.ai/api/v1/version');
    expect(result.inInventorySnapshot).toBe(true);
    expect(result.snapshotAgeLabel).toBe('5 min ago');
  });

  it('returns unexpected_status on non-200 HTTP response', async () => {
    const fetchFn = jest.fn(async () => new Response('Bad Gateway', { status: 502 }));
    const result = await detectUnit(
      { hostname: 'website.allerac.ai' },
      {
        lookup: publicLookup,
        fetchFn: fetchFn as unknown as typeof fetch,
        readInventory: invUnavailable,
      },
    );
    expect(result.status).toBe('unexpected_status');
    expect(result.httpStatus).toBe(502);
  });

  it('returns timeout when fetch aborts with TimeoutError', async () => {
    const timeoutErr = new Error('timed out');
    timeoutErr.name = 'TimeoutError';
    const fetchFn = jest.fn(async () => {
      throw timeoutErr;
    });
    const result = await detectUnit(
      { hostname: 'website.allerac.ai' },
      {
        lookup: publicLookup,
        fetchFn: fetchFn as unknown as typeof fetch,
        readInventory: invUnavailable,
      },
    );
    expect(result.status).toBe('timeout');
    expect(result.httpStatus).toBeNull();
  });

  it('returns unreachable when DNS fails or fetch throws a network error', async () => {
    const fetchFn = jest.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const netResult = await detectUnit(
      { hostname: 'website.allerac.ai' },
      {
        lookup: publicLookup,
        fetchFn: fetchFn as unknown as typeof fetch,
        readInventory: invUnavailable,
      },
    );
    expect(netResult.status).toBe('unreachable');
    expect(netResult.httpStatus).toBeNull();

    const dnsResult = await detectUnit(
      { hostname: 'website.allerac.ai' },
      {
        lookup: async () => {
          throw new Error('ENOTFOUND');
        },
        fetchFn: fetchFn as unknown as typeof fetch,
        readInventory: invUnavailable,
      },
    );
    expect(dnsResult.status).toBe('unreachable');
    expect(dnsResult.httpStatus).toBeNull();
  });
});
