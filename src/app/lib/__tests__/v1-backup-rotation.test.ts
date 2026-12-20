/** @jest-environment node */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import pool from '@/app/clients/db';
import { isBackupRotationEnabled, runBackupRotation } from '@/app/lib/v1-backup-rotation';

describe('V1 backup rotation flags off', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.ALLERAC_V1_SYSTEM_APPS_ENABLED;
    delete process.env.ALLERAC_V1_TRACES_ENABLED;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  test('rotation is disabled unless flag is exactly "true"', () => {
    expect(isBackupRotationEnabled({})).toBe(false);
    expect(isBackupRotationEnabled({ ALLERAC_V1_SYSTEM_APPS_ENABLED: '1' })).toBe(false);
    expect(isBackupRotationEnabled({ ALLERAC_V1_SYSTEM_APPS_ENABLED: 'true' })).toBe(true);
    expect(isBackupRotationEnabled({ ALLERAC_V1_TRACES_ENABLED: 'true' })).toBe(true);
  });

  test('never deletes backups when flags are off', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'v1-bak-off-'));
    try {
      const oldFile = path.join(dir, 'allerac-backup-2025-01-01.sql');
      await fs.writeFile(oldFile, '-- PostgreSQL database dump\n');
      const oldTime = new Date(Date.now() - 45 * 86_400_000);
      await fs.utimes(oldFile, oldTime, oldTime);

      const res = await runBackupRotation({ backupDir: dir, force: true });
      expect(res.ran).toBe(false);
      expect(res.deleted).toBe(0);
      await expect(fs.stat(oldFile)).resolves.toBeDefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

const DB_URL = process.env.V1_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb('V1 backup rotation DB integration (throwaway directory + local DB)', () => {
  const saved = { ...process.env };
  let dir: string;

  beforeAll(async () => {
    process.env.ALLERAC_V1_SYSTEM_APPS_ENABLED = 'true';
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'v1-bak-on-'));
    await pool.query("DELETE FROM v1_maintenance_jobs WHERE name = 'backup_rotation'");
  });

  afterAll(async () => {
    process.env = { ...saved };
    await fs.rm(dir, { recursive: true, force: true });
    await pool.query("DELETE FROM v1_maintenance_jobs WHERE name = 'backup_rotation'");
    await pool.end();
  });

  test('deletes only backups older than 30 days and skips repeat run within 20h', async () => {
    const oldFile = path.join(dir, 'allerac-backup-2026-10-01.sql');
    const recentFile = path.join(dir, 'allerac-backup-2026-12-18.sql');
    const unrelatedFile = path.join(dir, 'notes.txt');
    await fs.writeFile(oldFile, '-- PostgreSQL database dump\n');
    await fs.writeFile(recentFile, '-- PostgreSQL database dump\n');
    await fs.writeFile(unrelatedFile, 'keep me');

    const now = new Date('2026-12-20T12:00:00Z');
    const oldTime = new Date(now.getTime() - 35 * 86_400_000);
    const recentTime = new Date(now.getTime() - 5 * 86_400_000);
    await fs.utimes(oldFile, oldTime, oldTime);
    await fs.utimes(recentFile, recentTime, recentTime);
    await fs.utimes(unrelatedFile, oldTime, oldTime);

    const first = await runBackupRotation({ backupDir: dir, now });
    expect(first.ran).toBe(true);
    expect(first.deleted).toBe(1);
    expect(first.deletedFiles).toEqual(['allerac-backup-2026-10-01.sql']);

    await expect(fs.stat(oldFile)).rejects.toThrow();
    await expect(fs.stat(recentFile)).resolves.toBeDefined();
    await expect(fs.stat(unrelatedFile)).resolves.toBeDefined();

    // Restart-safe guard: second run within 20h is skipped.
    const second = await runBackupRotation({ backupDir: dir, now: new Date(now.getTime() + 60_000) });
    expect(second.ran).toBe(false);
    expect(second.reason).toBe('already_ran_today');
  });
});
