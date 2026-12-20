/** @jest-environment node */
/**
 * V1 regression fixture (S0): System backups server actions.
 * Runs against a temporary BACKUP_DIR. pg_dump and psql are replaced by fake
 * executables on PATH, so no real database or backup is touched.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

jest.mock('@/app/lib/auth-session', () => ({ requireCurrentAdmin: (...args: unknown[]) => (globalThis as unknown as { __s0RequireAdmin: jest.Mock }).__s0RequireAdmin(...args) }));
(globalThis as unknown as { __s0RequireAdmin: jest.Mock }).__s0RequireAdmin = jest.fn();
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: jest.fn() } }));

// requireCurrentAdmin is mocked through globalThis (see above).

const mockRequireCurrentAdmin: jest.Mock = (globalThis as unknown as { __s0RequireAdmin: jest.Mock }).__s0RequireAdmin;

const DUMP = '--\n-- PostgreSQL database dump\n--\n\nCREATE TABLE example (id integer);\n';

type BackupModule = typeof import('@/app/actions/backup');

let backupDir: string;
let binDir: string;
let originalPath: string | undefined;
let actions: BackupModule;

async function writeFake(name: string, script: string) {
  const file = path.join(binDir, name);
  await fs.writeFile(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

async function seed(filename: string, content = DUMP, mtime?: Date) {
  const file = path.join(backupDir, filename);
  await fs.writeFile(file, content);
  if (mtime) await fs.utimes(file, mtime, mtime);
  return file;
}

beforeAll(async () => {
  originalPath = process.env.PATH;
});

beforeEach(async () => {
  jest.clearAllMocks();
  mockRequireCurrentAdmin.mockResolvedValue({ id: 'admin' } as never);
  backupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'allerac-s0-backups-'));
  binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'allerac-s0-bin-'));
  process.env.BACKUP_DIR = backupDir;
  process.env.PATH = `${binDir}:${originalPath}`;
  jest.resetModules();
  actions = await import('@/app/actions/backup');
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await fs.rm(backupDir, { recursive: true, force: true });
  await fs.rm(binDir, { recursive: true, force: true });
});

describe('backup actions: authorization', () => {
  it.each([
    ['createBackup', () => actions.createBackup()],
    ['listBackups', () => actions.listBackups()],
    ['deleteBackup', () => actions.deleteBackup('allerac-backup-a.sql')],
    ['restoreBackup', () => actions.restoreBackup('allerac-backup-a.sql')],
    ['downloadBackup', () => actions.downloadBackup('allerac-backup-a.sql')],
    ['uploadBackup', () => actions.uploadBackup(Buffer.from(DUMP).toString('base64'), 'a.sql')],
    ['getBackupStats', () => actions.getBackupStats()],
  ])('%s requires an admin before doing anything', async (_name, call) => {
    mockRequireCurrentAdmin.mockRejectedValueOnce(new Error('Unauthorized'));
    await expect(call()).rejects.toThrow('Unauthorized');
    expect(await fs.readdir(backupDir)).toEqual([]);
  });
});

describe('createBackup', () => {
  it('runs pg_dump in plain format and stores allerac-backup-<timestamp>.sql', async () => {
    const argsFile = path.join(binDir, 'pg_dump.args');
    await writeFake('pg_dump', `printf '%s\\n' "$@" > '${argsFile}'\ncat <<'SQL'\n${DUMP}SQL`);

    const result = await actions.createBackup();

    expect(result.success).toBe(true);
    expect(result.backup?.filename).toMatch(/^allerac-backup-\d{4}-\d{2}-\d{2}T[\d-]+Z\.sql$/);
    expect(result.message).toBe(`Backup created successfully: ${result.backup?.filename}`);
    expect(await fs.readFile(path.join(backupDir, result.backup!.filename), 'utf8')).toBe(DUMP);
    expect(await fs.readdir(backupDir)).toEqual([result.backup!.filename]);
    const args = (await fs.readFile(argsFile, 'utf8')).trim().split('\n');
    expect(args).toEqual(['-h', expect.any(String), '-p', expect.any(String), '-U', expect.any(String), '-d', expect.any(String), '-F', 'p']);
    expect(result.backup).toMatchObject({ size: Buffer.byteLength(DUMP), sizeFormatted: `${Buffer.byteLength(DUMP)} B` });
  });

  it('fails and leaves no file when pg_dump fails', async () => {
    await writeFake('pg_dump', `echo 'connection refused' >&2\nexit 1`);
    const result = await actions.createBackup();
    expect(result.success).toBe(false);
    expect(result.message).toContain('pg_dump failed');
    expect(await fs.readdir(backupDir)).toEqual([]);
  });

  it('rejects output that is not a PostgreSQL plain-text dump', async () => {
    await writeFake('pg_dump', `echo 'not a dump'`);
    const result = await actions.createBackup();
    expect(result).toEqual({ success: false, message: 'Backup does not contain a PostgreSQL plain-text dump' });
    expect(await fs.readdir(backupDir)).toEqual([]);
  });
});

describe('listBackups and getBackupStats', () => {
  it('lists allerac-backup-*.sql files newest first and ignores other files', async () => {
    await seed('allerac-backup-old.sql', DUMP, new Date('2026-01-01T00:00:00Z'));
    await seed('allerac-backup-new.sql', DUMP, new Date('2026-06-01T00:00:00Z'));
    await seed('notes.txt', 'x');
    await seed('other-backup.sql', DUMP);

    const list = await actions.listBackups();
    const names = list.map((b) => b.filename);
    // Sorted by file birthtime (creation time), newest first.
    expect(names).toEqual(['allerac-backup-new.sql', 'allerac-backup-old.sql']);
    expect(list[0]).toEqual(expect.objectContaining({
      filename: expect.any(String),
      path: expect.stringContaining(backupDir),
      size: Buffer.byteLength(DUMP),
      sizeFormatted: `${Buffer.byteLength(DUMP)} B`,
      createdAtFormatted: expect.any(String),
    }));
  });

  it('reports totals and the latest backup', async () => {
    expect(await actions.getBackupStats()).toEqual({ totalBackups: 0, totalSize: '0 B', lastBackup: null });
    await seed('allerac-backup-a.sql');
    await seed('allerac-backup-b.sql');
    const stats = await actions.getBackupStats();
    expect(stats.totalBackups).toBe(2);
    expect(stats.totalSize).toBe(`${2 * Buffer.byteLength(DUMP)} B`);
    expect(stats.lastBackup).toEqual(expect.any(String));
  });
});

describe('downloadBackup', () => {
  it('returns the file content as base64', async () => {
    await seed('allerac-backup-a.sql');
    expect(await actions.downloadBackup('allerac-backup-a.sql')).toEqual({
      success: true,
      data: Buffer.from(DUMP).toString('base64'),
    });
  });

  it.each(['../allerac-backup-a.sql', 'allerac-backup-a.sql.tmp', 'notes.txt', 'allerac-backup-a/b.sql'])(
    'rejects invalid filename %s',
    async (filename) => {
      expect(await actions.downloadBackup(filename)).toEqual({ success: false, message: 'Invalid backup filename' });
    },
  );

  it('reports a missing file', async () => {
    const result = await actions.downloadBackup('allerac-backup-missing.sql');
    expect(result.success).toBe(false);
  });
});

describe('uploadBackup (import)', () => {
  it('stores the upload as allerac-backup-<timestamp>-imported.sql', async () => {
    const result = await actions.uploadBackup(Buffer.from(DUMP).toString('base64'), 'anything.sql');
    expect(result.success).toBe(true);
    expect(result.backup?.filename).toMatch(/^allerac-backup-.*-imported\.sql$/);
    expect(result.message).toBe(`Backup imported successfully: ${result.backup?.filename}`);
    expect(await fs.readFile(path.join(backupDir, result.backup!.filename), 'utf8')).toBe(DUMP);
  });

  it.each([
    ['not base64!', 'invalid characters'],
    ['', 'empty content'],
  ])('rejects %s (%s)', async (content) => {
    const result = await actions.uploadBackup(content, 'x.sql');
    expect(result).toEqual({ success: false, message: 'Invalid or oversized backup' });
    expect(await fs.readdir(backupDir)).toEqual([]);
  });
});

describe('restoreBackup', () => {
  it('runs psql with ON_ERROR_STOP against the stored file', async () => {
    await seed('allerac-backup-a.sql');
    const argsFile = path.join(binDir, 'psql.args');
    await writeFake('psql', `printf '%s\\n' "$@" > '${argsFile}'`);

    expect(await actions.restoreBackup('allerac-backup-a.sql')).toEqual({
      success: true,
      message: 'Database restored from: allerac-backup-a.sql',
    });
    const args = (await fs.readFile(argsFile, 'utf8')).trim().split('\n');
    expect(args.slice(0, 2)).toEqual(['-v', 'ON_ERROR_STOP=1']);
    expect(args.slice(-2)).toEqual(['-f', path.join(backupDir, 'allerac-backup-a.sql')]);
  });

  it('reports a failing psql', async () => {
    await seed('allerac-backup-a.sql');
    await writeFake('psql', `echo 'syntax error' >&2\nexit 3`);
    const result = await actions.restoreBackup('allerac-backup-a.sql');
    expect(result.success).toBe(false);
    expect(result.message).toContain('psql failed');
  });

  it('refuses files that are not PostgreSQL dumps', async () => {
    await seed('allerac-backup-bad.sql', 'DROP TABLE users;');
    await writeFake('psql', 'exit 0');
    expect(await actions.restoreBackup('allerac-backup-bad.sql')).toEqual({
      success: false,
      message: 'Backup does not contain a PostgreSQL plain-text dump',
    });
  });

  it('reports a missing file and rejects invalid names', async () => {
    expect(await actions.restoreBackup('allerac-backup-missing.sql')).toEqual({ success: false, message: 'Backup file not found' });
    expect(await actions.restoreBackup('../../etc/passwd')).toEqual({ success: false, message: 'Invalid backup filename' });
  });
});

describe('deleteBackup', () => {
  it('deletes the named backup only', async () => {
    await seed('allerac-backup-a.sql');
    await seed('allerac-backup-b.sql');
    expect(await actions.deleteBackup('allerac-backup-a.sql')).toEqual({ success: true, message: 'Backup deleted: allerac-backup-a.sql' });
    expect(await fs.readdir(backupDir)).toEqual(['allerac-backup-b.sql']);
  });

  it('rejects invalid names and reports missing files', async () => {
    expect(await actions.deleteBackup('../allerac-backup-a.sql')).toEqual({ success: false, message: 'Invalid backup filename' });
    const missing = await actions.deleteBackup('allerac-backup-missing.sql');
    expect(missing.success).toBe(false);
  });
});
