/** @jest-environment node */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { requireCurrentAdmin } from '@/app/lib/auth-session';
import { readBuildInfo } from '@/app/lib/build-info';
import { GET } from '@/app/api/admin/units/route';

jest.mock('@/app/lib/auth-session', () => {
  class MockUnauthorizedError extends Error {}
  class MockForbiddenError extends Error {}
  return {
    UnauthorizedError: MockUnauthorizedError,
    ForbiddenError: MockForbiddenError,
    requireCurrentAdmin: jest.fn(),
  };
});
jest.mock('@/app/lib/build-info', () => ({ readBuildInfo: jest.fn() }));

const auth = jest.requireMock('@/app/lib/auth-session') as {
  ForbiddenError: new (m?: string) => Error;
  UnauthorizedError: new () => Error;
};
const admin = { id: 'admin-1', is_admin: true };
const FIXTURE = path.join(__dirname, '..', 'fixtures', 'units-inventory-edinburgh.json');

const ENV_KEYS = [
  'ALLERAC_UNITS_VIEW_ENABLED', 'ALLERAC_SERVER_NAME', 'ALLERAC_UNITS_INVENTORY_DIR',
  'ALLERAC_UNIT', 'ALLERAC_PROFILE', 'APP_PORT',
] as const;
const saved: Record<string, string | undefined> = {};
let dir: string;

const get = (query = '', init?: RequestInit) => GET(new Request(`http://x/api/admin/units${query}`, init));
const asAdmin = () => jest.mocked(requireCurrentAdmin).mockResolvedValue(admin as never);

async function writeInventory(mutate?: (d: Record<string, unknown>) => void) {
  const data = JSON.parse(await fs.readFile(FIXTURE, 'utf8'));
  mutate?.(data);
  await fs.writeFile(path.join(dir, 'units-inventory.json'), JSON.stringify(data));
}

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'units-api-'));
  process.env.ALLERAC_UNITS_INVENTORY_DIR = dir;
  jest.mocked(readBuildInfo).mockResolvedValue({ release: 'unreleased', commit: 'abc1234', date: '2026-12-11T03:00:06Z' });
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await fs.rm(dir, { recursive: true, force: true });
});

describe('GET /api/admin/units: feature flag and guard', () => {
  it('is 404 for an admin while the flag is off or not exactly "true"', async () => {
    await writeInventory();
    for (const value of [undefined, '', 'false', 'TRUE', 'True', '1', 'yes', ' true']) {
      if (value === undefined) delete process.env.ALLERAC_UNITS_VIEW_ENABLED;
      else process.env.ALLERAC_UNITS_VIEW_ENABLED = value;
      asAdmin();
      const res = await get();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
    }
    expect(requireCurrentAdmin).not.toHaveBeenCalled();
  });

  it('is 404 for non-admins and unauthenticated callers even with the flag on', async () => {
    process.env.ALLERAC_UNITS_VIEW_ENABLED = 'true';
    await writeInventory();
    jest.mocked(requireCurrentAdmin).mockRejectedValueOnce(new auth.ForbiddenError('Admin access required'));
    expect((await get()).status).toBe(404);
    jest.mocked(requireCurrentAdmin).mockRejectedValueOnce(new auth.UnauthorizedError());
    const unauth = await get();
    expect(unauth.status).toBe(404);
    expect(await unauth.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
  });

  it('is 404 for a request that only carries an API key or bearer token', async () => {
    process.env.ALLERAC_UNITS_VIEW_ENABLED = 'true';
    await writeInventory();
    // Without a session cookie the session check fails, whatever header is sent.
    jest.mocked(requireCurrentAdmin).mockRejectedValue(new auth.UnauthorizedError());
    const headerSets: Record<string, string>[] = [{ Authorization: 'Bearer some-api-key' }, { 'x-api-key': 'some-api-key' }];
    for (const headers of headerSets) {
      expect((await get('', { headers })).status).toBe(404);
    }
  });

  it('is 404 for an admin inside a public domain', async () => {
    process.env.ALLERAC_UNITS_VIEW_ENABLED = 'true';
    await writeInventory();
    for (const domain of ['alleracweb', 'openworld', 'academy']) {
      asAdmin();
      expect((await get(`?domain=${domain}`)).status).toBe(404);
    }
    asAdmin();
    expect((await get('?domain=chat')).status).toBe(200);
  });
});

describe('GET /api/admin/units: response', () => {
  beforeEach(() => { process.env.ALLERAC_UNITS_VIEW_ENABLED = 'true'; });

  it('returns the inventory for an admin, main first, then units by port', async () => {
    await writeInventory();
    asAdmin();
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(Object.keys(body)).toEqual(['data']);
    const { data } = body;
    expect(data.server).toBe('edinburgh');
    expect(data.snapshotAt).toBe('2026-12-11T22:35:00Z');
    expect(typeof data.snapshotAgeMs).toBe('number');
    expect(data.snapshotAgeMs).toBeGreaterThanOrEqual(0);
    expect(data.generatedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(data.inventory).toEqual({ available: true, droppedUnits: 0 });
    expect(data.units.map((u: { name: string }) => u.name)).toEqual(['allerac', 'openworld', 'web', 'tutor']);

    const main = data.units[0];
    expect(main).toMatchObject({
      name: 'allerac', role: 'main', profile: 'personal', appPort: 8080, hostname: null,
      branch: 'main', commit: 'a09e89f', status: 'running', reachability: 'online',
      // Main version comes from this app's build info, not from the probe.
      version: { release: 'unreleased', commit: 'abc1234', builtAt: '2026-12-11T03:00:06Z' },
      lastBackup: { at: '2026-12-11T03:00:06Z', source: 'pre-update', sizeBytes: 15517530 },
    });
    expect(main.containers).toMatchObject({ running: 17, total: 19, unhealthy: 0 });
    expect(main.containers.items).toHaveLength(19);

    const openworld = data.units[1];
    expect(openworld).toMatchObject({
      name: 'openworld', role: 'unit', appPort: 8081, hostname: 'openworld.allerac.ai',
      branch: 'unit/openworld', status: 'running', reachability: 'online',
      version: { release: 'unreleased', commit: 'unknown', builtAt: 'unknown' },
      lastBackup: null,
    });
    expect(openworld.containers).toMatchObject({ running: 6, total: 7, unhealthy: 0 });
  });

  it('passes each unit\'s LLM spend through, and null where the snapshot has none', async () => {
    const spend = {
      last24hUsd: 0.5, monthUsd: 3.25, monthRequests: 120,
      providers: [{ provider: 'gemini', monthUsd: 3.25, monthRequests: 120 }],
    };
    await writeInventory((d) => {
      (d.units as Array<Record<string, unknown>>)[1].spend = spend;
    });
    asAdmin();
    const { data } = await (await get()).json();
    const byName = Object.fromEntries(data.units.map((u: { name: string }) => [u.name, u]));
    expect(byName.openworld.spend).toEqual(spend);
    expect(byName.allerac.spend).toBeNull();
    expect(byName.web.spend).toBeNull();
  });

  it('uses ALLERAC_SERVER_NAME over the name in the inventory', async () => {
    await writeInventory();
    process.env.ALLERAC_SERVER_NAME = 'napols';
    asAdmin();
    expect((await (await get()).json()).data.server).toBe('napols');
  });

  it('reports an unreachable unit as offline and a stopped unit with its status', async () => {
    await writeInventory((d) => {
      const units = d.units as Array<Record<string, unknown>>;
      units[1].probe = { reachable: false, release: null, commit: null, builtAt: null };
      units[2].status = 'stopped';
    });
    asAdmin();
    const { data } = await (await get()).json();
    const byName = Object.fromEntries(data.units.map((u: { name: string }) => [u.name, u]));
    expect(byName.openworld.reachability).toBe('offline');
    expect(byName.openworld.version).toEqual({ release: null, commit: null, builtAt: null });
    expect(byName.tutor.status).toBe('stopped');
  });

  it('never returns worktree paths, the inventory path or unknown fields', async () => {
    await writeInventory((d) => {
      const units = d.units as Array<Record<string, unknown>>;
      units[1].DATABASE_URL = 'postgres://secret-value';
      d.extra = 'secret-value';
    });
    asAdmin();
    const text = await (await get()).text();
    expect(text).not.toContain('worktree');
    expect(text).not.toContain('/home/allerac');
    expect(text).not.toContain(dir);
    expect(text).not.toContain('secret-value');
    expect(text).not.toContain('units-inventory.json');
  });

  it('adds the main row from build info and keeps the units when the inventory has no main row', async () => {
    await writeInventory((d) => {
      d.units = (d.units as Array<Record<string, unknown>>).filter((u) => u.role !== 'main');
    });
    asAdmin();
    const { data } = await (await get()).json();
    expect(data.units.map((u: { name: string }) => u.name)).toEqual(['allerac', 'openworld', 'web', 'tutor']);
    expect(data.units[0]).toMatchObject({ role: 'main', status: 'unknown', containers: null, spend: null, version: { commit: 'abc1234' } });
  });

  it('is 200 with available:false and only the main row from build info when the inventory is missing', async () => {
    process.env.ALLERAC_UNIT = 'allerac';
    process.env.ALLERAC_PROFILE = 'personal';
    process.env.APP_PORT = '8080';
    process.env.ALLERAC_SERVER_NAME = 'edinburgh';
    asAdmin();
    const res = await get();
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.inventory).toEqual({ available: false, reason: 'not_found' });
    expect(data.snapshotAt).toBeNull();
    expect(data.snapshotAgeMs).toBeNull();
    expect(data.server).toBe('edinburgh');
    expect(data.units).toEqual([{
      name: 'allerac', role: 'main', profile: 'personal', appPort: 8080, hostname: null,
      branch: null, commit: null, status: 'unknown',
      version: { release: 'unreleased', commit: 'abc1234', builtAt: '2026-12-11T03:00:06Z' },
      reachability: 'unknown', containers: null, lastBackup: null, spend: null,
    }]);
  });

  it('reports the reason for a broken inventory and still returns the main row', async () => {
    await fs.writeFile(path.join(dir, 'units-inventory.json'), '{broken');
    asAdmin();
    let { data } = await (await get()).json();
    expect(data.inventory).toEqual({ available: false, reason: 'invalid_json' });
    expect(data.units).toHaveLength(1);

    await fs.writeFile(path.join(dir, 'units-inventory.json'), JSON.stringify({ schemaVersion: 2, units: [] }));
    asAdmin();
    ({ data } = await (await get()).json());
    expect(data.inventory).toEqual({ available: false, reason: 'invalid_schema' });
  });

  it('turns placeholder build info into nulls', async () => {
    jest.mocked(readBuildInfo).mockResolvedValue({ release: 'unreleased', commit: 'unknown', date: 'unknown' });
    asAdmin();
    const { data } = await (await get()).json();
    expect(data.units[0].version).toEqual({ release: 'unreleased', commit: null, builtAt: null });
  });
});
