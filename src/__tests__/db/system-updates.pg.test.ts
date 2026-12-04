/**
 * @jest-environment node
 *
 * The update history round trip on a migrated Postgres (migration 162): the
 * INSERT update.sh runs (scripts/lib/update-history.sh, through psql) and the
 * list the System tab shows. Enabled with RUN_PG_TESTS=1 and DATABASE_URL.
 */
import { execFileSync } from 'child_process';
import path from 'path';
import pool from '@/app/clients/db';
import { listRecentUpdates } from '@/app/services/system/update-history';

const enabled = process.env.RUN_PG_TESTS === '1' && !!process.env.DATABASE_URL;
const describePg = enabled ? describe : describe.skip;
const ROOT = path.resolve(__dirname, '../../..');

function record(vars: Record<string, string>) {
  const sql = execFileSync('bash', ['-c', `. "${path.join(ROOT, 'scripts/lib/update-history.sh')}"; allerac_update_history_sql`], { encoding: 'utf8' });
  const args = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', process.env.DATABASE_URL!];
  for (const [name, value] of Object.entries(vars)) args.push('-v', `${name}=${value}`);
  execFileSync('psql', args, { input: sql, encoding: 'utf8' });
}

const values = (overrides: Record<string, string>) => ({
  started: '1796356800', from_commit: '', to_commit: '', status: 'succeeded', stage: '',
  release: '', backup: '', trigger: '', changes: '', ...overrides,
});

describePg('update history against Postgres', () => {
  beforeAll(() => pool.query('DELETE FROM system_updates'));
  afterAll(() => pool.query('DELETE FROM system_updates'));

  test('what update.sh records is what the System tab lists', async () => {
    const tricky = `Don't break $$ \\ "quotes"); DELETE FROM system_updates; --`;
    record(values({
      from_commit: '9fcfcd8', to_commit: 'afdb541', release: 'unreleased', backup: 'allerac-pre-update.sql.gz',
      trigger: 'nightly', changes: `afdb541\t\t${tricky}\n1234567\t136\tAdd migration check\n`,
    }));
    record(values({ started: '1796357100', from_commit: 'afdb541', to_commit: 'afdb541', status: 'failed', stage: 'image build', trigger: 'manual' }));

    const [failed, succeeded] = await listRecentUpdates();
    expect(failed).toMatchObject({ status: 'failed', failedStage: 'image build', fromCommit: 'afdb541', release: null, backupFile: null, triggeredBy: 'manual', changes: [] });
    expect(succeeded).toMatchObject({
      status: 'succeeded', failedStage: null, fromCommit: '9fcfcd8', toCommit: 'afdb541', release: 'unreleased',
      backupFile: 'allerac-pre-update.sql.gz', triggeredBy: 'nightly', startedAt: '2026-12-04T04:00:00.000Z',
      changes: [{ sha: 'afdb541', pr: null, title: tricky }, { sha: '1234567', pr: 136, title: 'Add migration check' }],
    });
  });

  test('the table refuses a status that is not succeeded or failed', () => {
    expect(() => record(values({ status: 'bogus' }))).toThrow();
  });
});
