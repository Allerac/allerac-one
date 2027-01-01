/** @jest-environment node */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { loadV1DesktopData, localPublicAgent } from '@/app/lib/v1-desktop';
import { agentHref } from '@/app/lib/v1-apps';

const FIXTURE = path.join(process.cwd(), 'src/__tests__/fixtures/units-inventory-edinburgh.json');

describe('V1 desktop shows the public agent of this Unit without the host inventory', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'allerac-polish-inv-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it.each(['career', 'openworld', 'alleracweb', 'academy'])('lists the %s agent when the inventory is missing', async (profile) => {
    const data = await loadV1DesktopData({ dir, env: { ALLERAC_PROFILE: profile, ALLERAC_UNIT: profile } });
    expect(data.inventory.available).toBe(false);
    expect(data.agents.map((a) => a.name)).toEqual([profile]);
    expect(data.agents[0]).toMatchObject({ role: 'unit', profile, status: 'running', reachable: true });
    expect(agentHref(data.agents[0].name)).toBe('/agents/' + profile);
  });

  it('adds nothing on the main installation or on personal/all profiles', async () => {
    for (const env of [{}, { ALLERAC_PROFILE: 'all' }, { ALLERAC_PROFILE: 'personal' }, { ALLERAC_PROFILE: 'unknown' }]) {
      const data = await loadV1DesktopData({ dir, env });
      expect(data.agents).toEqual([]);
    }
    expect(localPublicAgent({ ALLERAC_PROFILE: ' Career ' })?.name).toBe('career');
  });

  it('does not duplicate the agent when the inventory already lists it', async () => {
    await fs.copyFile(FIXTURE, path.join(dir, 'units-inventory.json'));
    const before = await loadV1DesktopData({ dir, env: {} });
    const data = await loadV1DesktopData({ dir, env: { ALLERAC_PROFILE: 'openworld' } });
    expect(data.agents.map((a) => a.name)).toEqual(before.agents.map((a) => a.name));
    expect(data.agents.filter((a) => a.name === 'openworld')).toHaveLength(1);
  });

  it('adds the local public agent when the inventory exists but does not list it', async () => {
    await fs.copyFile(FIXTURE, path.join(dir, 'units-inventory.json'));
    const before = await loadV1DesktopData({ dir, env: {} });
    const data = await loadV1DesktopData({ dir, env: { ALLERAC_PROFILE: 'career' } });
    expect(data.agents.map((a) => a.name)).toEqual([...before.agents.map((a) => a.name), 'career']);
  });
});

