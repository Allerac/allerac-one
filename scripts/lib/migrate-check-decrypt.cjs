// Decryption check for `allerac migrate-check` (allerac.sh).
//
// Input (stdin), one encrypted value per line, as found in the database:
//   <table.column>|<scheme>|<value>
// Output (stdout), one line per location:
//   <table.column>|<total>|<ok>|<failed>
// It never prints a value, encrypted or decrypted.
//
// The schemes mirror the app's code. src/__tests__/scripts/migrate-check.test.ts
// encrypts with that code and checks that these functions agree:
//   gcm  src/app/services/crypto/encryption.service.ts             ENCRYPTION_KEY
//   cbc  src/app/services/telegram/telegram-bot-config.service.ts  TELEGRAM_TOKEN_ENCRYPTION_KEY
//
// It runs inside the app container, which holds this install's keys:
//   ... | docker exec -i -e ALLERAC_MIGRATE_CHECK_RUN=1 <unit>-app node -e "$(cat migrate-check-decrypt.cjs)"
'use strict';

const crypto = require('crypto'); // eslint-disable-line @typescript-eslint/no-require-imports

// Same derivation as getEncryptionKey() in encryption.service.ts.
function gcmKey(raw) {
  if (!raw) return null;
  if (raw.length === 64) return Buffer.from(raw, 'hex');
  if (raw.length === 44) return Buffer.from(raw, 'base64');
  return crypto.createHash('sha256').update(raw).digest();
}

// Same derivation as getEncryptionKey() in telegram-bot-config.service.ts.
function cbcKey(raw) {
  if (!raw || raw.length < 32) return null;
  return Buffer.from(raw.padEnd(32, '0').slice(0, 32));
}

// iv:authTag:data, hex. The auth tag makes a wrong key fail every time.
function decryptsGcm(value, key) {
  if (!key) return false;
  const parts = value.split(':');
  if (parts.length !== 3) return false;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'hex'));
    decipher.setAuthTag(Buffer.from(parts[1], 'hex'));
    decipher.update(parts[2], 'hex', 'utf8');
    decipher.final('utf8');
    return true;
  } catch {
    return false;
  }
}

// iv:data, hex. AES-CBC has no auth tag: a wrong key usually fails the
// padding check, but not always. A Telegram bot token has a fixed shape
// (<bot id>:<secret>), so the plaintext is checked as well.
const TELEGRAM_TOKEN = /^\d+:[A-Za-z0-9_-]+$/;
function decryptsCbc(value, key) {
  if (!key) return false;
  const parts = value.split(':');
  if (parts.length !== 2) return false;
  try {
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(parts[0], 'hex'));
    let plain = decipher.update(parts[1], 'hex', 'utf8');
    plain += decipher.final('utf8');
    return TELEGRAM_TOKEN.test(plain);
  } catch {
    return false;
  }
}

function tally(lines, env) {
  const keys = { gcm: gcmKey(env.ENCRYPTION_KEY), cbc: cbcKey(env.TELEGRAM_TOKEN_ENCRYPTION_KEY) };
  const checks = { gcm: decryptsGcm, cbc: decryptsCbc };
  const counts = new Map();
  for (const line of lines) {
    const first = line.indexOf('|');
    const second = line.indexOf('|', first + 1);
    if (first < 1 || second < 0) continue;
    const location = line.slice(0, first);
    const scheme = line.slice(first + 1, second);
    const value = line.slice(second + 1).trim();
    if (!checks[scheme]) continue;
    const row = counts.get(location) || { total: 0, ok: 0, failed: 0 };
    row.total += 1;
    if (checks[scheme](value, keys[scheme])) row.ok += 1;
    else row.failed += 1;
    counts.set(location, row);
  }
  return [...counts.keys()].sort().map((location) => {
    const row = counts.get(location);
    return `${location}|${row.total}|${row.ok}|${row.failed}`;
  });
}

function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    for (const name of ['ENCRYPTION_KEY', 'TELEGRAM_TOKEN_ENCRYPTION_KEY']) {
      if (!process.env[name]) process.stderr.write(`${name} is not set in the app container\n`);
    }
    const lines = tally(input.split('\n'), process.env);
    if (lines.length) process.stdout.write(`${lines.join('\n')}\n`);
  });
}

module.exports = { gcmKey, cbcKey, decryptsGcm, decryptsCbc, tally };

if (require.main === module || process.env.ALLERAC_MIGRATE_CHECK_RUN === '1') main();
