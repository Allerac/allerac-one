/** @jest-environment node */

// `allerac migrate-check` decrypts the database's secrets with a copy of the
// app's two encryption schemes (scripts/lib/migrate-check-decrypt.cjs), run
// inside the app container. These tests encrypt with the app's own code and
// check that the copy agrees, so the check cannot silently drift from it.
// The snapshot comparison is tested by scripts/lib/migrate-check.test.sh.

import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { encrypt } from '@/app/services/crypto/encryption.service';
import { TelegramBotConfigService } from '@/app/services/telegram/telegram-bot-config.service';

const mockQuery = jest.fn();
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: (...a: unknown[]) => mockQuery(...a) } }));

const ROOT = path.resolve(__dirname, '../../..');
const CHECKER = path.join(ROOT, 'scripts/lib/migrate-check-decrypt.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const checker = require(CHECKER) as {
  gcmKey(raw?: string): Buffer | null;
  cbcKey(raw?: string): Buffer | null;
  decryptsGcm(value: string, key: Buffer | null): boolean;
  decryptsCbc(value: string, key: Buffer | null): boolean;
  tally(lines: string[], env: Record<string, string | undefined>): string[];
};

const BOT_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
const TELEGRAM_KEY = 'telegram-key-0123456789abcdefghijkl';
const OTHER_TELEGRAM_KEY = 'another-telegram-key-0123456789abcd';

const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
  mockQuery.mockReset();
});

async function telegramCiphertext(key: string): Promise<string> {
  process.env.TELEGRAM_TOKEN_ENCRYPTION_KEY = key;
  mockQuery.mockImplementation(async (_sql: string, params: unknown[]) => ({
    rows: [{
      id: 'b1', user_id: 'u1', bot_name: 'bot', bot_token: params[2], bot_username: null,
      allowed_telegram_ids: [], enabled: true, created_at: new Date(), updated_at: new Date(),
    }],
  }));
  await TelegramBotConfigService.createBotConfig('u1', 'bot', BOT_TOKEN, []);
  return mockQuery.mock.calls[0][1][2] as string;
}

describe('AES-GCM values (encryption.service.ts, ENCRYPTION_KEY)', () => {
  test.each([
    ['64-char hex key', 'ab'.repeat(32)],
    ['44-char base64 key', Buffer.alloc(32, 7).toString('base64')],
    ['other key (hashed)', 'a passphrase of another length'],
  ])('%s: decrypts with the same key, not with another', (_label, key) => {
    process.env.ENCRYPTION_KEY = key;
    const value = encrypt('sk-ant-secret');
    expect(checker.decryptsGcm(value, checker.gcmKey(key))).toBe(true);
    expect(checker.decryptsGcm(value, checker.gcmKey('cd'.repeat(32)))).toBe(false);
  });

  test('an empty plaintext still decrypts', () => {
    process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
    expect(checker.decryptsGcm(encrypt(''), checker.gcmKey(process.env.ENCRYPTION_KEY))).toBe(true);
  });

  test('no key fails', () => {
    process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
    expect(checker.decryptsGcm(encrypt('x'), checker.gcmKey(undefined))).toBe(false);
  });
});

describe('Telegram bot tokens (telegram-bot-config.service.ts, AES-CBC)', () => {
  test('decrypts with the same key', async () => {
    const value = await telegramCiphertext(TELEGRAM_KEY);
    expect(checker.decryptsCbc(value, checker.cbcKey(TELEGRAM_KEY))).toBe(true);
  });

  test('fails with another key, every time', async () => {
    // CBC has no auth tag; the token-shape check catches wrong keys whose
    // padding happens to look valid. Many tries make such a case likely.
    process.env.TELEGRAM_TOKEN_ENCRYPTION_KEY = TELEGRAM_KEY;
    for (let i = 0; i < 300; i += 1) {
      const value = await telegramCiphertext(TELEGRAM_KEY);
      mockQuery.mockReset();
      expect(checker.decryptsCbc(value, checker.cbcKey(OTHER_TELEGRAM_KEY))).toBe(false);
    }
  });

  test('a key shorter than 32 characters is no key, as in the app', () => {
    expect(checker.cbcKey('short')).toBeNull();
  });
});

describe('tally', () => {
  test('counts per location and ignores unknown schemes and blank lines', async () => {
    process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
    const good = encrypt('a');
    process.env.ENCRYPTION_KEY = 'cd'.repeat(32);
    const bad = encrypt('b');
    const bot = await telegramCiphertext(TELEGRAM_KEY);
    const lines = [
      `user_settings.anthropic_api_key|gcm|${good}`,
      `user_settings.anthropic_api_key|gcm|${bad}`,
      `telegram_bot_configs.bot_token|cbc|${bot}`,
      `notes.body|rot13|${good}`,
      '',
    ];
    expect(checker.tally(lines, { ENCRYPTION_KEY: 'ab'.repeat(32), TELEGRAM_TOKEN_ENCRYPTION_KEY: TELEGRAM_KEY })).toEqual([
      'telegram_bot_configs.bot_token|1|1|0',
      'user_settings.anthropic_api_key|2|1|1',
    ]);
  });
});

test('run as allerac.sh runs it, it prints counts and never a value', () => {
  process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
  const value = encrypt('sk-ant-secret');
  // allerac.sh: docker exec -i -e ALLERAC_MIGRATE_CHECK_RUN=1 <unit>-app node -e "$(cat …)"
  const result = spawnSync(process.execPath, ['-e', fs.readFileSync(CHECKER, 'utf8')], {
    input: `system_settings.value|gcm|${value}\n`,
    env: { NODE_ENV: 'test', PATH: process.env.PATH, ALLERAC_MIGRATE_CHECK_RUN: '1', ENCRYPTION_KEY: 'ab'.repeat(32), TELEGRAM_TOKEN_ENCRYPTION_KEY: TELEGRAM_KEY },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('system_settings.value|1|1|0\n');
  expect(result.stdout + result.stderr).not.toContain(value);
  expect(result.stdout + result.stderr).not.toContain('sk-ant-secret');
});

test('allerac.sh runs the checker the way this test does', () => {
  const script = fs.readFileSync(path.join(ROOT, 'allerac.sh'), 'utf8');
  expect(script).toContain('migrate-check)     cmd_migrate_check');
  expect(script).toContain('ALLERAC_MIGRATE_CHECK_RUN=1');
  expect(script).toContain('migrate-check-decrypt.cjs');
});

test('the bash test suite passes', () => {
  expect(execFileSync('bash', [path.join(ROOT, 'scripts/lib/migrate-check.test.sh')], { encoding: 'utf8' })).toContain('all passed');
});
