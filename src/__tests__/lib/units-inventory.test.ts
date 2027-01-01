/** @jest-environment node */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  DEFAULT_UNITS_INVENTORY_DIR,
  isUnitsViewEnabled,
  MAX_CONTAINERS_PER_UNIT,
  MAX_INVENTORY_BYTES,
  MAX_SPEND_PROVIDERS,
  MAX_UNITS,
  UNITS_INVENTORY_FILE,
  parseUnitsInventory,
  readUnitsInventory,
  serverDisplayName,
  snapshotAgeMs,
  unitsInventoryPath,
  type UnitsInventory,
} from '@/app/lib/units-inventory';

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'units-inventory-edinburgh.json');

async function fixtureText(): Promise<string> {
  return fs.readFile(FIXTURE, 'utf8');
}

async function fixtureObject(): Promise<Record<string, unknown>> {
  return JSON.parse(await fixtureText());
}

function parsed(value: unknown): UnitsInventory {
  const result = parseUnitsInventory(typeof value === 'string' ? value : JSON.stringify(value));
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
  return result.inventory;
}

describe('parseUnitsInventory', () => {
  it('reads the real collector output (main + openworld, tutor, web)', async () => {
    const inv = parsed(await fixtureText());
    expect(inv.schemaVersion).toBe(1);
    expect(inv.server).toBe('edinburgh');
    expect(inv.generatedAt).toBe('2026-12-11T22:35:00Z');
    expect(inv.droppedUnits).toBe(0);
    expect(inv.units.map((u) => u.name)).toEqual(['allerac', 'openworld', 'tutor', 'web']);

    const main = inv.units[0];
    expect(main.role).toBe('main');
    expect(main.profile).toBe('personal');
    expect(main.appPort).toBe(8080);
    expect(main.hostname).toBeNull();
    expect(main.branch).toBe('main');
    expect(main.commit).toBe('a09e89f');
    expect(main.status).toBe('running');
    expect(main.containers).toHaveLength(19);
    expect(main.containers.find((c) => c.service === 'migrations')).toEqual({
      service: 'migrations', state: 'exited', health: null,
    });
    expect(main.lastBackup).toEqual({ at: '2026-12-11T03:00:06Z', source: 'pre-update', sizeBytes: 15517530 });
    expect(main.probe).toEqual({
      reachable: true,
      release: 'unreleased',
      commit: '07f01768e32cef931a0d7e5733ef2e2a55ce369f',
      builtAt: '2026-12-11T03:00:06Z',
    });

    const openworld = inv.units[1];
    expect(openworld.role).toBe('unit');
    expect(openworld.hostname).toBe('openworld.allerac.ai');
    expect(openworld.appPort).toBe(8081);
    expect(openworld.lastBackup).toBeNull();
    // Probe values the collector could not fill are the literal string "unknown".
    expect(openworld.probe).toEqual({ reachable: true, release: 'unreleased', commit: 'unknown', builtAt: 'unknown' });
  });

  it('reports invalid JSON', () => {
    expect(parseUnitsInventory('{"schemaVersion": 1,')).toEqual({ ok: false, reason: 'invalid_json' });
    expect(parseUnitsInventory('')).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it('rejects an unsupported schema version or a missing units array', async () => {
    const base = await fixtureObject();
    for (const bad of [
      { ...base, schemaVersion: 2 },
      { ...base, schemaVersion: '1' },
      { ...base, schemaVersion: undefined },
      { ...base, units: {} },
      { ...base, units: undefined },
      { ...base, generatedAt: 'yesterday' },
      { ...base, generatedAt: undefined },
      [],
      null,
      'text',
    ]) {
      expect(parseUnitsInventory(JSON.stringify(bad))).toEqual({ ok: false, reason: 'invalid_schema' });
    }
  });

  it('drops unknown fields at every level', async () => {
    const base = await fixtureObject();
    const units = base.units as Array<Record<string, unknown>>;
    units[1].DATABASE_URL = 'postgres://secret';
    units[1].probe = { ...(units[1].probe as object), token: 'secret' };
    (units[1].containers as Array<Record<string, unknown>>)[0].env = 'secret';
    units[0].lastBackup = { ...(units[0].lastBackup as object), path: '/secret' };
    const inv = parsed({ ...base, extra: 'secret' });
    const text = JSON.stringify(inv);
    expect(text).not.toContain('secret');
    expect(Object.keys(inv).sort()).toEqual(['droppedUnits', 'generatedAt', 'schemaVersion', 'server', 'units']);
    expect(Object.keys(inv.units[1]).sort()).toEqual([
      'appPort', 'branch', 'commit', 'containers', 'hostname', 'lastBackup',
      'mode', 'name', 'probe', 'profile', 'role', 'spend', 'status', 'worktree',
    ]);
  });

  it('drops invalid units one by one and keeps the others', async () => {
    const base = await fixtureObject();
    const units = base.units as Array<Record<string, unknown>>;
    const inv = parsed({
      ...base,
      units: [
        units[0],
        { ...units[1], name: 'Open World' },
        { ...units[2], name: '-tutor' },
        { ...units[3], role: 'primary' },
        null,
        'x',
        { ...units[1] },
        { ...units[1], name: 'a'.repeat(64) },
        { ...units[2] },
      ],
    });
    expect(inv.units.map((u) => u.name)).toEqual(['allerac', 'openworld', 'tutor']);
    expect(inv.droppedUnits).toBe(6);
  });

  it('caps the number of units', async () => {
    const base = await fixtureObject();
    const template = (base.units as Array<Record<string, unknown>>)[1];
    const many = Array.from({ length: MAX_UNITS + 5 }, (_, i) => ({ ...template, name: `u${i}` }));
    const inv = parsed({ ...base, units: many });
    expect(inv.units).toHaveLength(MAX_UNITS);
    expect(inv.droppedUnits).toBe(5);
  });

  it('nulls out invalid optional fields instead of dropping the unit', async () => {
    const base = await fixtureObject();
    const unit = (base.units as Array<Record<string, unknown>>)[1];
    const inv = parsed({
      ...base,
      units: [{
        ...unit,
        profile: 'has space',
        appPort: 70000,
        hostname: 'not a host!',
        branch: 'bad branch',
        commit: 'has space',
        status: 'weird',
        worktree: 'relative/path',
        lastBackup: { at: 'nope', source: 'cron', sizeBytes: 1 },
        probe: { reachable: 'yes', release: 'a b', commit: 5, builtAt: 'x'.repeat(65) },
      }],
    });
    expect(inv.units).toHaveLength(1);
    expect(inv.units[0]).toMatchObject({
      profile: null, appPort: null, hostname: null, branch: null, commit: null,
      status: 'unknown', worktree: null, lastBackup: null,
      probe: { reachable: false, release: null, commit: null, builtAt: null },
    });
  });

  it('accepts a null app port and each known status', async () => {
    const base = await fixtureObject();
    const unit = (base.units as Array<Record<string, unknown>>)[1];
    for (const status of ['running', 'degraded', 'stopped', 'unknown']) {
      const inv = parsed({ ...base, units: [{ ...unit, appPort: null, status }] });
      expect(inv.units[0].appPort).toBeNull();
      expect(inv.units[0].status).toBe(status);
    }
    for (const bad of ['8081', 80.5, 0, -1]) {
      expect(parsed({ ...base, units: [{ ...unit, appPort: bad }] }).units[0].appPort).toBeNull();
    }
  });

  it('filters containers: bad service dropped, unknown state becomes unknown, unknown health becomes null, count capped', async () => {
    const base = await fixtureObject();
    const unit = (base.units as Array<Record<string, unknown>>)[1];
    const inv = parsed({
      ...base,
      units: [{
        ...unit,
        containers: [
          { service: 'app', state: 'running', health: 'healthy' },
          { service: 'bad name', state: 'running', health: null },
          { service: 'db', state: 'melting', health: 'sort-of' },
          'junk',
          { service: 'redis', state: 'restarting', health: 'starting' },
        ],
      }],
    });
    expect(inv.units[0].containers).toEqual([
      { service: 'app', state: 'running', health: 'healthy' },
      { service: 'db', state: 'unknown', health: null },
      { service: 'redis', state: 'restarting', health: 'starting' },
    ]);

    const many = Array.from({ length: MAX_CONTAINERS_PER_UNIT + 3 }, (_, i) => ({ service: `s${i}`, state: 'running', health: null }));
    const capped = parsed({ ...base, units: [{ ...unit, containers: many }] });
    expect(capped.units[0].containers).toHaveLength(MAX_CONTAINERS_PER_UNIT);
    expect(parsed({ ...base, units: [{ ...unit, containers: 'nope' }] }).units[0].containers).toEqual([]);
  });

  it('drops a malformed last backup and keeps a valid one', async () => {
    const base = await fixtureObject();
    const unit = (base.units as Array<Record<string, unknown>>)[0];
    for (const bad of [
      { at: '2026-12-11T03:00:06Z', source: 'cron', sizeBytes: -1 },
      { at: '2026-12-11T03:00:06Z', source: 'cron', sizeBytes: '5' },
      { at: '2026-12-11T03:00:06Z', source: 'bad source', sizeBytes: 5 },
      { at: '2026-12-11 03:00', source: 'cron', sizeBytes: 5 },
      'x',
    ]) {
      expect(parsed({ ...base, units: [{ ...unit, lastBackup: bad }] }).units[0].lastBackup).toBeNull();
    }
    expect(parsed({ ...base, units: [{ ...unit, lastBackup: { at: '2026-12-11T03:00:06Z', source: 'cron', sizeBytes: 0 } }] })
      .units[0].lastBackup).toEqual({ at: '2026-12-11T03:00:06Z', source: 'cron', sizeBytes: 0 });
  });

  it('treats a missing or non-object probe as unreachable', async () => {
    const base = await fixtureObject();
    const unit = (base.units as Array<Record<string, unknown>>)[1];
    for (const probe of [undefined, null, 'x', []]) {
      expect(parsed({ ...base, units: [{ ...unit, probe }] }).units[0].probe)
        .toEqual({ reachable: false, release: null, commit: null, builtAt: null });
    }
    expect(parsed({ ...base, units: [{ ...unit, probe: { reachable: false, release: null, commit: null, builtAt: null } }] })
      .units[0].probe.reachable).toBe(false);
  });

  it('reads the LLM spend totals, and null without them (inventory from an older collector)', async () => {
    const base = await fixtureObject();
    expect(parsed(base).units.map((u) => u.spend)).toEqual([null, null, null, null]);

    const unit = (base.units as Array<Record<string, unknown>>)[1];
    const spend = {
      last24hUsd: 0.035908,
      monthUsd: 1.25,
      monthRequests: 42,
      providers: [
        { provider: 'anthropic', monthUsd: 1.2, monthRequests: 30, prompt: 'secret' },
        { provider: 'bad name', monthUsd: 1, monthRequests: 1 },
        { provider: 'openai', monthUsd: -1, monthRequests: 1 },
        { provider: 'gemini', monthUsd: 0.05, monthRequests: 1.5 },
        'x',
        { provider: 'ollama', monthUsd: 0, monthRequests: 1 },
      ],
      userId: 'secret',
    };
    const read = parsed({ ...base, units: [{ ...unit, spend }] }).units[0].spend;
    expect(read).toEqual({
      last24hUsd: 0.035908,
      monthUsd: 1.25,
      monthRequests: 42,
      providers: [
        { provider: 'anthropic', monthUsd: 1.2, monthRequests: 30 },
        { provider: 'ollama', monthUsd: 0, monthRequests: 1 },
      ],
    });
    expect(JSON.stringify(read)).not.toContain('secret');
  });

  it('drops spend with an unusable total and caps the providers', async () => {
    const base = await fixtureObject();
    const unit = (base.units as Array<Record<string, unknown>>)[1];
    const ok = { last24hUsd: 0, monthUsd: 0, monthRequests: 0, providers: [] };
    const spendOf = (spend: unknown) => parsed({ ...base, units: [{ ...unit, spend }] }).units[0].spend;
    for (const spend of [
      null, 'x', [], {},
      { ...ok, last24hUsd: -0.01 },
      { ...ok, monthUsd: '1.25' },
      { ...ok, monthUsd: 2e9 },
      { ...ok, monthRequests: 1.5 },
      { ...ok, monthRequests: -1 },
    ]) {
      expect(spendOf(spend)).toBeNull();
    }
    expect(spendOf({ ...ok, providers: 'x' })).toEqual(ok);
    const many = Array.from({ length: MAX_SPEND_PROVIDERS + 4 }, (_, i) => ({ provider: `p${i}`, monthUsd: 1, monthRequests: 1 }));
    expect(spendOf({ ...ok, providers: many })?.providers).toHaveLength(MAX_SPEND_PROVIDERS);
  });

  it('ignores a server name that is not a plain name', async () => {
    const base = await fixtureObject();
    expect(parsed({ ...base, server: 'bad name!' }).server).toBeNull();
    expect(parsed({ ...base, server: 5 }).server).toBeNull();
  });
});

describe('unitsInventoryPath', () => {
  it('defaults to the mount point and honours the env directory', () => {
    expect(unitsInventoryPath({})).toBe(path.join(DEFAULT_UNITS_INVENTORY_DIR, UNITS_INVENTORY_FILE));
    expect(unitsInventoryPath({ ALLERAC_UNITS_INVENTORY_DIR: '  ' })).toBe(path.join(DEFAULT_UNITS_INVENTORY_DIR, UNITS_INVENTORY_FILE));
    expect(unitsInventoryPath({ ALLERAC_UNITS_INVENTORY_DIR: '/srv/inv' })).toBe(path.join('/srv/inv', UNITS_INVENTORY_FILE));
  });
});

describe('readUnitsInventory', () => {
  let dir: string;
  const file = () => path.join(dir, UNITS_INVENTORY_FILE);

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'units-inv-'));
  });
  afterEach(async () => {
    await fs.chmod(dir, 0o755).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reads and validates the file in the given directory', async () => {
    await fs.writeFile(file(), await fixtureText());
    const result = await readUnitsInventory({ dir });
    expect(result.available).toBe(true);
    if (result.available) expect(result.inventory.units).toHaveLength(4);
    expect(result.path).toBe(file());
  });

  it('uses ALLERAC_UNITS_INVENTORY_DIR', async () => {
    await fs.writeFile(file(), await fixtureText());
    const result = await readUnitsInventory({ env: { ALLERAC_UNITS_INVENTORY_DIR: dir } });
    expect(result.available).toBe(true);
  });

  it('reads fresh on every call, so a replaced file is seen', async () => {
    await fs.writeFile(file(), await fixtureText());
    const first = await readUnitsInventory({ dir });
    const next = await fixtureObject();
    next.server = 'napols';
    // Replace by rename, as the collector does.
    await fs.writeFile(path.join(dir, '.tmp'), JSON.stringify(next));
    await fs.rename(path.join(dir, '.tmp'), file());
    const second = await readUnitsInventory({ dir });
    expect(first.available && first.inventory.server).toBe('edinburgh');
    expect(second.available && second.inventory.server).toBe('napols');
  });

  it('reports a missing file and a missing directory as not_found', async () => {
    expect(await readUnitsInventory({ dir })).toEqual({ available: false, path: file(), reason: 'not_found' });
    expect((await readUnitsInventory({ dir: path.join(dir, 'nope') })).available).toBe(false);
    expect(await readUnitsInventory({ dir: path.join(dir, 'nope') })).toMatchObject({ reason: 'not_found' });
  });

  it('reports a directory in place of the file as unreadable', async () => {
    await fs.mkdir(file());
    expect(await readUnitsInventory({ dir })).toMatchObject({ available: false, reason: 'unreadable' });
  });

  it('reports a file without read permission as unreadable', async () => {
    await fs.writeFile(file(), await fixtureText(), { mode: 0o000 });
    expect(await readUnitsInventory({ dir })).toMatchObject({ available: false, reason: 'unreadable' });
  });

  it('refuses a file over the size cap', async () => {
    const base = await fixtureObject();
    const padded = JSON.stringify({ ...base, pad: 'x'.repeat(MAX_INVENTORY_BYTES) });
    await fs.writeFile(file(), padded);
    expect(await readUnitsInventory({ dir })).toMatchObject({ available: false, reason: 'too_large' });
  });

  it('accepts a file just under the size cap', async () => {
    const text = await fixtureText();
    const pad = MAX_INVENTORY_BYTES - Buffer.byteLength(text) - 20;
    const base = await fixtureObject();
    const padded = JSON.stringify({ ...base, pad: 'x'.repeat(pad) });
    expect(Buffer.byteLength(padded)).toBeLessThanOrEqual(MAX_INVENTORY_BYTES);
    await fs.writeFile(file(), padded);
    expect((await readUnitsInventory({ dir })).available).toBe(true);
  });

  it('reports invalid JSON and an invalid schema', async () => {
    await fs.writeFile(file(), '{nope');
    expect(await readUnitsInventory({ dir })).toMatchObject({ available: false, reason: 'invalid_json' });
    await fs.writeFile(file(), JSON.stringify({ schemaVersion: 9, units: [] }));
    expect(await readUnitsInventory({ dir })).toMatchObject({ available: false, reason: 'invalid_schema' });
  });
});

describe('snapshotAgeMs', () => {
  it('returns the age in milliseconds, never negative', () => {
    const now = new Date('2026-12-11T22:40:00Z');
    expect(snapshotAgeMs('2026-12-11T22:35:00Z', now)).toBe(5 * 60 * 1000);
    expect(snapshotAgeMs('2026-12-11T22:45:00Z', now)).toBe(0);
  });
  it('returns null for an unparseable timestamp', () => {
    expect(snapshotAgeMs('never')).toBeNull();
  });
});

describe('serverDisplayName', () => {
  it('prefers ALLERAC_SERVER_NAME', () => {
    expect(serverDisplayName('edinburgh', { ALLERAC_SERVER_NAME: 'napols' })).toBe('napols');
  });
  it('falls back to the inventory server', () => {
    expect(serverDisplayName('edinburgh', {})).toBe('edinburgh');
    expect(serverDisplayName('edinburgh', { ALLERAC_SERVER_NAME: '  ' })).toBe('edinburgh');
    expect(serverDisplayName('edinburgh', { ALLERAC_SERVER_NAME: 'bad name' })).toBe('edinburgh');
  });
  it('is null when neither is usable', () => {
    expect(serverDisplayName(null, {})).toBeNull();
    expect(serverDisplayName(undefined, { ALLERAC_SERVER_NAME: 'bad name' })).toBeNull();
  });
});

describe('isUnitsViewEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(isUnitsViewEnabled({ ALLERAC_UNITS_VIEW_ENABLED: 'true' })).toBe(true);
    for (const v of [undefined, '', 'false', 'TRUE', 'True', '1', 'yes', ' true']) {
      expect(isUnitsViewEnabled({ ALLERAC_UNITS_VIEW_ENABLED: v })).toBe(false);
    }
  });
});
