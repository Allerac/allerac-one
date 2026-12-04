/** @jest-environment node */

import { requireCurrentAdmin } from '@/app/lib/auth-session';
import { getUpdateHistory } from '@/app/actions/updates';
import { listRecentUpdates } from '@/app/services/system/update-history';

const mockQuery = jest.fn();
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: (...a: unknown[]) => mockQuery(...a) } }));
jest.mock('@/app/lib/auth-session', () => ({ requireCurrentAdmin: jest.fn() }));
const mockRequireCurrentAdmin = jest.mocked(requireCurrentAdmin);

const row = (overrides: Record<string, unknown> = {}) => ({
  id: '7',
  started_at: new Date('2026-12-04T04:00:05Z'),
  finished_at: new Date('2026-12-04T04:07:40Z'),
  from_commit: '9fcfcd8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  to_commit: 'afdb541bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  status: 'succeeded',
  failed_stage: null,
  release: 'unreleased',
  backup_file: 'allerac-pre-update.sql.gz',
  triggered_by: 'nightly',
  changes: [{ sha: 'afdb541', pr: null, title: 'Terminal API: act as my account' }, { sha: '1234567', pr: 136, title: 'Add migration check' }],
  ...overrides,
});

beforeEach(() => {
  mockQuery.mockReset();
  mockRequireCurrentAdmin.mockReset();
});

describe('listRecentUpdates', () => {
  test('maps rows newest first, as recorded', async () => {
    mockQuery.mockResolvedValue({ rows: [row()] });
    await expect(listRecentUpdates()).resolves.toEqual([{
      id: '7',
      startedAt: '2026-12-04T04:00:05.000Z',
      finishedAt: '2026-12-04T04:07:40.000Z',
      fromCommit: '9fcfcd8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      toCommit: 'afdb541bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      status: 'succeeded',
      failedStage: null,
      release: 'unreleased',
      backupFile: 'allerac-pre-update.sql.gz',
      triggeredBy: 'nightly',
      changes: [{ sha: 'afdb541', pr: null, title: 'Terminal API: act as my account' }, { sha: '1234567', pr: 136, title: 'Add migration check' }],
    }]);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/FROM system_updates\s+ORDER BY finished_at DESC, id DESC\s+LIMIT \$1/);
    expect(params).toEqual([10]);
  });

  test('bounds the limit to 1..50', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await listRecentUpdates(0);
    await listRecentUpdates(500);
    await listRecentUpdates(Number.NaN);
    expect(mockQuery.mock.calls.map(([, params]) => params[0])).toEqual([1, 50, 1]);
  });

  test('keeps only well-formed changes and unknown statuses read as failed', async () => {
    mockQuery.mockResolvedValue({ rows: [row({
      status: 'weird',
      changes: [{ sha: 'a1', pr: '12', title: 'pr as text' }, { sha: 'b2', pr: 1.5, title: 'pr not an integer' }, { title: 'no sha' }, null, 'text'],
    })] });
    const [update] = await listRecentUpdates();
    expect(update.status).toBe('failed');
    expect(update.changes).toEqual([{ sha: 'a1', pr: null, title: 'pr as text' }, { sha: 'b2', pr: null, title: 'pr not an integer' }]);
  });

  test('before migration 162 there is no history, not an error', async () => {
    mockQuery.mockRejectedValue(Object.assign(new Error('relation "system_updates" does not exist'), { code: '42P01' }));
    await expect(listRecentUpdates()).resolves.toEqual([]);
  });

  test('other database errors are not hidden', async () => {
    mockQuery.mockRejectedValue(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
    await expect(listRecentUpdates()).rejects.toThrow('connection refused');
  });
});

describe('getUpdateHistory', () => {
  test('authorizes before reading the history', async () => {
    mockRequireCurrentAdmin.mockRejectedValueOnce(new Error('Unauthorized'));
    await expect(getUpdateHistory()).rejects.toThrow('Unauthorized');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('returns the latest 10 to an admin', async () => {
    mockQuery.mockResolvedValue({ rows: [row()] });
    await expect(getUpdateHistory()).resolves.toHaveLength(1);
    expect(mockQuery.mock.calls[0][1]).toEqual([10]);
  });
});
