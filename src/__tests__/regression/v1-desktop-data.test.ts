/** @jest-environment node */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { isV1UiEnabled } from '@/app/lib/v1-ui';
import { loadV1DesktopData } from '@/app/lib/v1-desktop';
import { agentHref } from '@/app/lib/v1-apps';

const FIXTURE = path.join(process.cwd(), 'src/__tests__/fixtures/units-inventory-edinburgh.json');

describe('V1 UI flag', () => {
  it('is off unless ALLERAC_V1_UI_ENABLED is exactly "true"', () => {
    expect(isV1UiEnabled({})).toBe(false);
    expect(isV1UiEnabled({ ALLERAC_V1_UI_ENABLED: '1' })).toBe(false);
    expect(isV1UiEnabled({ ALLERAC_V1_UI_ENABLED: 'TRUE' })).toBe(false);
    expect(isV1UiEnabled({ ALLERAC_V1_UI_ENABLED: 'true' })).toBe(true);
  });
});

describe('V1 desktop data from the Units inventory', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'allerac-v1-inv-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('lists agent Units (not main), the server name and the snapshot age', async () => {
    await fs.copyFile(FIXTURE, path.join(dir, 'units-inventory.json'));
    const data = await loadV1DesktopData({ dir, env: {}, now: new Date('2026-12-11T22:40:00Z') });
    expect(data.inventory).toEqual({ available: true, droppedUnits: 0 });
    expect(data.server).toBe('edinburgh');
    expect(data.snapshotAgeMs).toBe(5 * 60_000);
    expect(data.agents.map((a) => a.name)).toEqual(['openworld', 'tutor', 'web']);
    expect(data.main?.name).toBe('allerac');
    expect(data.alerts).toEqual([]);
  });

  it('reports a missing inventory without throwing', async () => {
    const data = await loadV1DesktopData({ dir, env: { ALLERAC_SERVER_NAME: 'edinburgh' } });
    expect(data.inventory).toEqual({ available: false, reason: 'not_found' });
    expect(data.agents).toEqual([]);
    expect(data.server).toBe('edinburgh');
  });

  it('turns stopped or unreachable Units into alerts and sums last-24h spend', async () => {
    const fixture = JSON.parse(await fs.readFile(FIXTURE, 'utf8'));
    fixture.units[1].status = 'stopped';
    fixture.units[2].probe.reachable = false;
    fixture.units[1].spend = { last24hUsd: 1.5, monthUsd: 10, monthRequests: 3, providers: [] };
    fixture.units[3].spend = { last24hUsd: 0.25, monthUsd: 2, monthRequests: 1, providers: [] };
    await fs.writeFile(path.join(dir, 'units-inventory.json'), JSON.stringify(fixture));
    const data = await loadV1DesktopData({ dir, env: {} });
    expect(data.alerts).toEqual([
      { unit: 'openworld', reason: 'status stopped' },
      { unit: 'tutor', reason: 'not reachable' },
    ]);
    expect(data.last24hUsd).toBeCloseTo(1.75);
    expect(data.agents.find((a) => a.name === 'openworld')?.monthUsd).toBe(10);
  });

  it('builds agent page URLs', () => {
    expect(agentHref('openworld')).toBe('/agents/openworld');
  });
});
