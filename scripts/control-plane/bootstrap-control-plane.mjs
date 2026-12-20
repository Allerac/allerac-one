#!/usr/bin/env node
// Owner-run bootstrap for the V1 control plane (decision D2).
//
// Creates the control-plane principal on this Unit and one key for main, with
// manage:* scopes only. Run it on the Unit itself (for example openworld), with
// migration 167 applied and ALLERAC_V1_CONTROL_PLANE_ENABLED=true.
//
//   node scripts/control-plane/bootstrap-control-plane.mjs --name main-control --acting-user <admin email> [--scopes manage:status,manage:logs] [--dry-run]
//
// The key secret is printed once to stdout and never stored in plain text.
// Nothing is written with --dry-run.

import crypto from 'node:crypto';
import pg from 'pg';

const MANAGE_SCOPES = ['manage:draft', 'manage:publish', 'manage:rollback', 'manage:pause', 'manage:keys', 'manage:logs', 'manage:status'];

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  if (process.env.ALLERAC_V1_CONTROL_PLANE_ENABLED !== 'true') {
    throw new Error('ALLERAC_V1_CONTROL_PLANE_ENABLED must be "true".');
  }
  const name = arg('name') ?? 'main-control';
  const actingEmail = arg('acting-user');
  const scopes = (arg('scopes') ?? MANAGE_SCOPES.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  const dryRun = process.argv.includes('--dry-run');
  if (!actingEmail) throw new Error('--acting-user <admin email> is required.');
  const bad = scopes.filter((s) => !MANAGE_SCOPES.includes(s));
  if (scopes.length === 0 || bad.length > 0) throw new Error(`Only manage:* scopes are allowed. Refused: ${bad.join(', ') || '(none given)'}`);
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');

  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const user = await client.query('SELECT id, is_admin FROM users WHERE email = $1', [actingEmail]);
    if (!user.rows[0]) throw new Error('Acting user not found.');
    if (!user.rows[0].is_admin) throw new Error('Acting user must be an admin.');
    const existing = await client.query('SELECT id, kind FROM service_principals WHERE name = $1', [name]);
    if (existing.rows[0] && existing.rows[0].kind !== 'control-plane') {
      throw new Error(`A principal named "${name}" already exists with kind "${existing.rows[0].kind}".`);
    }
    if (dryRun) {
      console.log(`dry-run: would ${existing.rows[0] ? 'reuse' : 'create'} control-plane principal "${name}" and create one key with scopes ${scopes.join(', ')}`);
      return;
    }
    await client.query('BEGIN');
    let principalId = existing.rows[0]?.id;
    if (!principalId) {
      const created = await client.query(
        `INSERT INTO service_principals (kind, name, acting_user_id, created_by)
         VALUES ('control-plane', $1, $2, $2) RETURNING id`,
        [name, user.rows[0].id],
      );
      principalId = created.rows[0].id;
    }
    const secret = `alr_live_${crypto.randomBytes(32).toString('hex')}`;
    const hash = crypto.createHash('sha256').update(secret).digest('hex');
    await client.query(
      `INSERT INTO control_api_keys (user_id, name, token_prefix, token_hash, scopes, principal_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [user.rows[0].id, `${name} key`, secret.slice(0, 24), hash, scopes, principalId],
    );
    await client.query('COMMIT');
    console.log(`control-plane principal: ${principalId}`);
    console.log(`key secret (shown once): ${secret}`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`bootstrap failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
