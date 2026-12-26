/** @jest-environment node */
import { getServerHealth, getUnitHealth, getUnitsSummary } from '@/app/services/clippy/clippy-tools';
import { readUnitsInventory } from '@/app/lib/units-inventory';
import pool from '@/app/clients/db';
import { checkPiinoReadiness } from '@/app/services/privacy/piino-client';

jest.mock('@/app/lib/units-inventory', () => ({
  readUnitsInventory: jest.fn(),
}));

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: { query: jest.fn() },
}));

jest.mock('@/app/services/privacy/piino-client', () => ({
  isPiinoEnabled: jest.fn(() => false),
  checkPiinoReadiness: jest.fn(),
}));

const readInventory = readUnitsInventory as jest.Mock;
const query = pool.query as jest.Mock;
const originalFetch = global.fetch;

function inventory() {
  return {
    available: true,
    path: '/tmp/units-inventory.json',
    inventory: {
      schemaVersion: 1,
      server: 'edinburgh',
      generatedAt: '2026-12-26T00:00:00.000Z',
      droppedUnits: 0,
      units: [
        {
          name: 'main',
          role: 'main',
          profile: null,
          appPort: 3000,
          hostname: 'main.local',
          branch: null,
          commit: null,
          status: 'running',
          worktree: null,
          containers: [{ service: 'app', state: 'running', health: 'healthy' }],
          lastBackup: null,
          probe: { reachable: true, release: null, commit: null, builtAt: null },
          spend: { last24hUsd: 0, monthUsd: 1.5, monthRequests: 4, providers: [] },
        },
        {
          name: 'academy',
          role: 'unit',
          profile: 'academy',
          appPort: 3001,
          hostname: 'academy.local',
          branch: null,
          commit: null,
          status: 'stopped',
          worktree: null,
          containers: [{ service: 'app', state: 'exited', health: null }],
          lastBackup: null,
          probe: { reachable: false, release: null, commit: null, builtAt: null },
          spend: null,
        },
      ],
    },
  };
}

afterEach(() => {
  global.fetch = originalFetch;
  jest.clearAllMocks();
  delete process.env.REDIS_URL;
  delete process.env.ALLERAC_V1_PIINO_ENABLED;
});

describe('clippy read-only tools', () => {
  it('summarizes units without secrets', async () => {
    readInventory.mockResolvedValue(inventory());
    const summary = await getUnitsSummary();
    expect(summary).toMatchObject({ available: true, total: 2, active: 1, inactive: 1 });
    expect(summary.units.map((unit) => unit.slug)).toEqual(['main', 'academy']);
    expect(JSON.stringify(summary)).not.toMatch(/api[_-]?key|password|token|secret/i);
  });

  it('reports unavailable inventory without inventing units', async () => {
    readInventory.mockResolvedValue({ available: false, path: '/tmp/missing', reason: 'not_found' });
    await expect(getUnitsSummary()).resolves.toMatchObject({
      available: false,
      reason: 'not_found',
      total: 0,
      units: [],
    });
  });

  it('adds bounded 24h trace stats to unit health', async () => {
    readInventory.mockResolvedValue(inventory());
    query.mockResolvedValue({
      rows: [{ domain_slug: 'academy', requests: 9, errors: 2, local_provider: 1 }],
    });
    const health = await getUnitHealth();
    expect(health.available).toBe(true);
    const academy = health.units.find((unit) => unit.slug === 'academy');
    expect(academy).toMatchObject({
      status: 'stopped',
      reachable: false,
      unhealthyContainers: 1,
      requests24h: 9,
      errors24h: 2,
      localProvider24h: 1,
    });
    expect(query.mock.calls[0][0]).toMatch(/SELECT/i);
    expect(query.mock.calls[0][0]).not.toMatch(/INSERT|UPDATE|DELETE/i);
  });

  it('returns server health without URLs or credentials', async () => {
    query.mockResolvedValue({ rows: [{ '?column?': 1 }] });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }),
    }) as unknown as typeof fetch;

    const health = await getServerHealth();
    expect(health.postgres.reachable).toBe(true);
    expect(health.ollama).toMatchObject({ reachable: true, model: 'qwen2.5:3b', modelLoaded: true });
    expect(health.redis).toEqual({ configured: false, reachable: null });
    expect(health.piino).toEqual({ enabled: false, ready: null });
    expect(health.uptimeSeconds).toBeGreaterThanOrEqual(0);
    const serialized = JSON.stringify(health);
    expect(serialized).not.toMatch(/postgres:\/\/|redis:\/\/|Bearer|password/i);
    expect(checkPiinoReadiness).not.toHaveBeenCalled();
  });
});
