/** @jest-environment node */

// update.sh records every update in the system_updates table (migration 162)
// through scripts/lib/update-history.sh. Recording must never change the
// outcome of an update. The library itself is tested by
// scripts/lib/update-history.test.sh; the INSERT runs against Postgres in
// src/__tests__/db/system-updates.pg.test.ts.

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../../..');
const update = fs.readFileSync(path.join(ROOT, 'update.sh'), 'utf8');

test('the bash test suite passes', () => {
  expect(execFileSync('bash', [path.join(ROOT, 'scripts/lib/update-history.test.sh')], { encoding: 'utf8' })).toContain('all passed');
});

test('update.sh loads the library and records a success after the health check', () => {
  expect(update).toContain('. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scripts/lib/update-history.sh"');
  const verified = update.lastIndexOf('\nverify_deployment\n');
  const recorded = update.indexOf('\nrecord_update succeeded');
  expect(verified).toBeGreaterThan(0);
  expect(recorded).toBeGreaterThan(verified);
  // A failed recording only warns.
  expect(update.slice(recorded, recorded + 160)).toContain('|| echo');
});

test('update.sh records failures on exit, with the phase fail_update named', () => {
  expect(update).toContain("trap 'finish_update $?' EXIT");
  expect(update).toMatch(/fail_update\(\) \{[^}]*UPDATE_FAILED_STAGE="\$phase"/);
  expect(update).toMatch(/record_update failed "\$\{UPDATE_FAILED_STAGE:-unexpected\}" \|\| true/);
  // Nothing is recorded before the update starts (e.g. a wrong directory).
  expect(update.indexOf('UPDATE_STARTED_AT="$(date +%s)"')).toBeGreaterThan(update.indexOf('PREVIOUS_COMMIT="$(git rev-parse HEAD)"'));
});

test('the recording passes every value to psql as a variable, never inside the SQL', () => {
  const body = update.slice(update.indexOf('record_update() {'), update.indexOf('\n}\n', update.indexOf('record_update() {')));
  expect(body).toContain('allerac_update_history_sql |');
  expect(body).toContain('exec -T');
  for (const name of ['started', 'from_commit', 'to_commit', 'status', 'stage', 'release', 'backup', 'trigger', 'changes']) {
    expect(body).toContain(`-v ${name}="$UH_`);
  }
  expect(body).toContain('|| return 1');
});
