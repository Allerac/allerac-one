/** @jest-environment node */
import { execFileSync } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { parseInventoryUnitMode, parseUnitsInventory } from '@/app/lib/units-inventory';
import { loadV1DesktopData, localUnitMode } from '@/app/lib/v1-desktop';
import {
  buildCloudflareInstructions,
  buildHostUnitCommands,
  buildPrivateHandoffSteps,
} from '@/app/lib/v1-new-unit';

const SCRIPT = path.join(process.cwd(), 'scripts/units/units-inventory.sh');

function unitEntry(name: string, role: 'main' | 'unit', extra: Record<string, unknown> = {}) {
  return {
    name,
    role,
    profile: 'personal',
    appPort: 8081,
    hostname: `${name}.example.com`,
    branch: `unit/${name}`,
    commit: 'abc1234',
    status: 'running',
    worktree: `/srv/${name}`,
    containers: [],
    lastBackup: null,
    probe: { reachable: true, release: null, commit: null, builtAt: null },
    spend: null,
    ...extra,
  };
}

function inventoryText(units: Array<Record<string, unknown>>): string {
  return JSON.stringify({
    schemaVersion: 1,
    server: 'testhost',
    generatedAt: '2026-12-27T12:00:00Z',
    units,
  });
}

describe('strict ALLERAC_UNIT_MODE parsing for the inventory', () => {
  it.each([
    [undefined, 'public'],
    [null, 'public'],
    ['', 'public'],
    ['   ', 'public'],
    ['public', 'public'],
    [' public ', 'public'],
    ['private', 'private'],
    [' private ', 'private'],
  ])('parses %p as %s', (value, expected) => {
    expect(parseInventoryUnitMode(value)).toBe(expected);
  });

  it.each(['Private', 'PRIVATE', 'privte', 'publicx', 'private!', 1, true, {}])(
    'never turns %p silently into public',
    (value) => {
      expect(parseInventoryUnitMode(value)).toBe('invalid');
    },
  );

  it('uses the same rules for the local installation environment', () => {
    expect(localUnitMode({})).toBe('public');
    expect(localUnitMode({ ALLERAC_UNIT_MODE: '' })).toBe('public');
    expect(localUnitMode({ ALLERAC_UNIT_MODE: 'public' })).toBe('public');
    expect(localUnitMode({ ALLERAC_UNIT_MODE: 'private' })).toBe('private');
    expect(localUnitMode({ ALLERAC_UNIT_MODE: 'Private' })).toBe('invalid');
    expect(localUnitMode({ ALLERAC_UNIT_MODE: 'privte' })).toBe('invalid');
  });

  it('parses mode on inventory units and defaults missing mode to public', () => {
    const parsed = parseUnitsInventory(inventoryText([
      unitEntry('allerac', 'main'),
      unitEntry('team', 'unit', { mode: 'private' }),
      unitEntry('typo', 'unit', { mode: 'Private' }),
      unitEntry('odd', 'unit', { mode: 42 }),
      unitEntry('flagged', 'unit', { mode: 'invalid' }),
    ]));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.inventory.units.map((u) => [u.name, u.mode])).toEqual([
      ['allerac', 'public'],
      ['team', 'private'],
      ['typo', 'invalid'],
      ['odd', 'invalid'],
      ['flagged', 'invalid'],
    ]);
  });
});

describe('units-inventory.sh collector', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'allerac-v2-inv-'));
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const collect = (main: string, units: string) => execFileSync('bash', [
    SCRIPT, 'collect', '--dry-run', '--no-probe', '--no-spend',
    '--main-dir', main, '--units-dir', units,
  ], { encoding: 'utf8' });

  it('passes bash -n', () => {
    expect(() => execFileSync('bash', ['-n', SCRIPT])).not.toThrow();
  });

  it('writes a normalized mode for the main installation and each Unit', async () => {
    const main = path.join(tmp, 'main');
    const units = path.join(tmp, 'units');
    await fs.mkdir(main, { recursive: true });
    for (const name of ['priv', 'typo', 'pub', 'upper']) {
      await fs.mkdir(path.join(units, name), { recursive: true });
    }
    await fs.writeFile(path.join(main, '.env'), 'ALLERAC_UNIT=allerac\nALLERAC_PROFILE=all\nAPP_PORT=8080\nDB_PASSWORD=do-not-leak\n');
    await fs.writeFile(path.join(units, 'priv', '.env'), 'ALLERAC_UNIT_MODE="private"\nDB_PASSWORD=do-not-leak\n');
    await fs.writeFile(path.join(units, 'typo', '.env'), 'ALLERAC_UNIT_MODE=privte\n');
    await fs.writeFile(path.join(units, 'pub', '.env'), 'ALLERAC_UNIT_MODE=public\n');
    await fs.writeFile(path.join(units, 'upper', '.env'), 'export ALLERAC_UNIT_MODE=Private # comment\n');
    const entry = (name: string, port: number) => ({
      name, profile: 'personal', hostname: `${name}.example.com`, appPort: port,
      branch: `unit/${name}`, worktree: path.join(units, name), createdAt: '2026-12-01T00:00:00Z',
    });
    await fs.writeFile(path.join(units, 'units-registry.json'), JSON.stringify({
      version: 1,
      units: [entry('priv', 8081), entry('typo', 8082), entry('pub', 8083), entry('upper', 8084)],
    }));

    const out = collect(main, units);
    expect(out).not.toContain('do-not-leak');
    expect(out).not.toContain('privte');
    const doc = JSON.parse(out) as { units: Array<{ name: string; mode: string }> };
    expect(doc.units.map((u) => [u.name, u.mode])).toEqual([
      ['allerac', 'public'],
      ['priv', 'private'],
      ['pub', 'public'],
      ['typo', 'invalid'],
      ['upper', 'invalid'],
    ]);

    await fs.writeFile(path.join(main, '.env'), 'ALLERAC_UNIT=allerac\nALLERAC_UNIT_MODE=private\n');
    const doc2 = JSON.parse(collect(main, units)) as { units: Array<{ name: string; mode: string }> };
    expect(doc2.units[0]).toMatchObject({ name: 'allerac', mode: 'private' });
  });
});

describe('/hub desktop data unit modes', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'allerac-v2-desktop-'));
    await fs.writeFile(path.join(dir, 'units-inventory.json'), inventoryText([
      unitEntry('allerac', 'main', { mode: 'private' }),
      unitEntry('team', 'unit', { mode: 'private' }),
      unitEntry('site', 'unit', { mode: 'public' }),
      unitEntry('legacy', 'unit'),
      unitEntry('typo', 'unit', { mode: 'Private' }),
    ]));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('marks private units private and leaves public units public', async () => {
    const data = await loadV1DesktopData({ dir, env: {} });
    const modes = Object.fromEntries(data.agents.map((a) => [a.name, a.unitMode]));
    expect(modes).toEqual({ team: 'private', site: 'public', legacy: 'public', typo: 'invalid' });
    expect(data.main?.unitMode).toBe('private');
  });

  it('uses the local environment for this installation when the snapshot is older', async () => {
    await fs.writeFile(path.join(dir, 'units-inventory.json'), inventoryText([
      unitEntry('allerac', 'main'),
      unitEntry('team', 'unit'),
    ]));
    const asMain = await loadV1DesktopData({
      dir,
      env: { ALLERAC_UNIT_MODE: 'private', ALLERAC_V2_PRIVATE_UNITS_ENABLED: 'true' },
    });
    expect(asMain.main?.unitMode).toBe('private');
    expect(asMain.agents[0].unitMode).toBe('public');

    const asUnit = await loadV1DesktopData({
      dir,
      env: { ALLERAC_UNIT: 'team', ALLERAC_UNIT_MODE: 'private', ALLERAC_V2_PRIVATE_UNITS_ENABLED: 'true' },
    });
    expect(asUnit.agents[0].unitMode).toBe('private');
    expect(asUnit.main?.unitMode).toBe('public');

    const typo = await loadV1DesktopData({ dir, env: { ALLERAC_UNIT_MODE: 'privte' } });
    expect(typo.main?.unitMode).toBe('invalid');
  });
});

describe('/new-unit command generator', () => {
  const params = { slug: 'website', profile: 'openworld' as const, hostname: 'website.allerac.ai', port: 8081 };
  const v11 = [
    '# 1. Update the primary repo and preview the Unit plan (dry run)',
    'cd ~/allerac-one',
    'git fetch origin',
    'scripts/units/new-unit.sh website --profile openworld --hostname website.allerac.ai --port-offset 1 --with-ollama --dry-run',
    '',
    '# 2. Create the Unit worktree, branch, and .env (fresh secrets)',
    'scripts/units/new-unit.sh website --profile openworld --hostname website.allerac.ai --port-offset 1 --with-ollama',
    '',
    '# 3. Inspect services, start the Unit, and verify locally',
    'cd ~/allerac-units/website',
    'docker compose config --services',
    'docker compose up -d --build',
    'curl -s http://localhost:8081/api/v1/version',
  ].join('\n');

  it('keeps the Public output identical to V1.1', () => {
    expect(buildHostUnitCommands(params)).toBe(v11);
    expect(buildHostUnitCommands({ ...params, mode: 'public' })).toBe(v11);
    expect(v11).not.toContain('ALLERAC_UNIT_MODE');
    expect(v11).not.toContain('ALLERAC_V2_PRIVATE_UNITS_ENABLED');
  });

  it('adds private mode, the V2 flag, local embeddings and --with-ollama for Private', () => {
    const out = buildHostUnitCommands({ ...params, profile: 'personal', mode: 'private' });
    expect(out).toContain('scripts/units/new-unit.sh website --profile personal --hostname website.allerac.ai --port-offset 1 --with-ollama\n');
    expect(out).toContain('scripts/units/new-unit.sh website --profile personal --hostname website.allerac.ai --port-offset 1 --with-ollama --dry-run');
    expect(out).toContain("echo 'ALLERAC_UNIT_MODE=private' >> .env");
    expect(out).toContain("echo 'ALLERAC_V2_PRIVATE_UNITS_ENABLED=true' >> .env");
    expect(out).toContain("echo 'EMBEDDING_PROVIDER=ollama' >> .env");
    expect(out).toContain('cd ~/allerac-units/website');
    expect(() => execFileSync('bash', ['-n'], { input: out })).not.toThrow();
  });

  it('rejects unsafe input and unknown modes instead of interpolating them', () => {
    expect(() => buildHostUnitCommands({ ...params, slug: 'x; rm -rf /', mode: 'private' })).toThrow();
    expect(() => buildHostUnitCommands({ ...params, hostname: 'a.example.com$(id)', mode: 'private' })).toThrow();
    expect(() => buildHostUnitCommands({ ...params, hostname: 'a.example.com`id`', mode: 'private' })).toThrow();
    expect(() => buildHostUnitCommands({ ...params, mode: 'Private' as never })).toThrow('Invalid mode.');
  });

  it('keeps the Cloudflare Tunnel and DNS steps available for Private Units', () => {
    const cf = buildCloudflareInstructions({ hostname: 'team.allerac.ai', port: 8082, slug: 'team' });
    expect(cf).toContain('Service:   http://localhost:8082');
    expect(cf).toContain('APP_URL=https://team.allerac.ai');
  });

  it('describes Private handoff without the public API key step', () => {
    const steps = buildPrivateHandoffSteps('team.allerac.ai');
    const text = steps.map((s) => `${s.title} ${s.detail}`).join('\n');
    expect(text).toContain('sign in with the admin account');
    expect(text).toContain('Members');
    expect(text).toContain('72 hours');
    expect(text).toContain('Team');
    expect(text).not.toMatch(/API key/);
    expect(steps.map((s) => s.path)).toEqual(['/login', '/members', '/team']);
    expect(() => buildPrivateHandoffSteps('bad host')).toThrow();
  });
});
