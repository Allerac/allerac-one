/** @jest-environment node */
/**
 * V1 S6: traces, Monitor conversations, flags and 30-day purge (decision D8),
 * behind ALLERAC_V1_TRACES_ENABLED. Database checks run against the throwaway
 * local PostgreSQL when V1_TEST_DATABASE_URL is set.
 */
import {
  currentTrace,
  isTracesEnabled,
  observeTraceEvent,
  runWithTrace,
} from '@/app/lib/v1-traces';

const dbUrl = process.env.V1_TEST_DATABASE_URL;
const original = process.env.ALLERAC_V1_TRACES_ENABLED;

afterEach(() => {
  if (original === undefined) delete process.env.ALLERAC_V1_TRACES_ENABLED;
  else process.env.ALLERAC_V1_TRACES_ENABLED = original;
});

describe('traces flag', () => {
  it('is off unless exactly "true"', () => {
    expect(isTracesEnabled({})).toBe(false);
    expect(isTracesEnabled({ ALLERAC_V1_TRACES_ENABLED: '1' })).toBe(false);
    expect(isTracesEnabled({ ALLERAC_V1_TRACES_ENABLED: 'true' })).toBe(true);
  });

  it('collects nothing while off', async () => {
    delete process.env.ALLERAC_V1_TRACES_ENABLED;
    const seen = await runWithTrace('openworld', async () => {
      observeTraceEvent({ type: 'tool_call', name: 'search_knowledge' });
      return currentTrace();
    });
    expect(seen).toBeUndefined();
  });

  it('collects tool steps and model attempts while on', async () => {
    process.env.ALLERAC_V1_TRACES_ENABLED = 'true';
    const trace = await runWithTrace('openworld', async () => {
      observeTraceEvent({ type: 'tool_call', name: 'search_knowledge' });
      observeTraceEvent({ type: 'tool_result', name: 'search_knowledge', success: true });
      observeTraceEvent({ type: 'model_fallback', model: 'qwen2.5:3b', failedModel: 'gpt', reason: 'monthly_budget' });
      return currentTrace();
    });
    expect(trace?.toolSteps).toEqual([{ name: 'search_knowledge', ok: true, ms: null }]);
    expect(trace?.modelAttempts).toEqual([{ model: 'qwen2.5:3b', reason: 'monthly_budget', failedModel: 'gpt' }]);
    expect(trace?.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

const describeDb = dbUrl ? describe : describe.skip;

describeDb('purge and flags on the local database', () => {
  type P = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, string>> }> ; end: () => Promise<void> };
  let pool: P;
  let lib: typeof import('@/app/lib/v1-traces');
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    pool = (await import('@/app/clients/db')).default as never;
    lib = await import('@/app/lib/v1-traces');
  });
  afterAll(async () => { await pool.end(); });

  async function conversation(title: string, domain: string, ageDays: number): Promise<string> {
    const user = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
    const c = (await pool.query(
      `INSERT INTO chat_conversations (user_id, title, domain_slug) VALUES ($1, $2, $3) RETURNING id`,
      [user, title, domain],
    )).rows[0].id;
    await pool.query(
      `INSERT INTO chat_messages (conversation_id, role, content, created_at) VALUES ($1, 'user', 'q', NOW() - ($2 || ' days')::interval), ($1, 'assistant', 'a', NOW() - ($2 || ' days')::interval)`,
      [c, String(ageDays)],
    );
    return c;
  }

  beforeEach(async () => {
    process.env.ALLERAC_V1_TRACES_ENABLED = 'true';
    await pool.query(`DELETE FROM chat_conversations WHERE title LIKE 's6-test-%'`);
    await pool.query(`DELETE FROM v1_maintenance_jobs WHERE name = 'conversation_purge'`);
    ids.old = await conversation('s6-test-old', 'openworld', 31);
    ids.recent = await conversation('s6-test-recent', 'openworld', 5);
    ids.private = await conversation('s6-test-private', 'chat', 60);
  });

  const exists = async (id: string) => (await pool.query('SELECT 1 FROM chat_conversations WHERE id = $1', [id])).rows.length === 1;

  it('purges only public conversations whose last message is older than 30 days, keeps usage rows, and runs once a day', async () => {
    await pool.query(
      `INSERT INTO tokens_usage (model, provider, conversation_id, domain_slug, estimated_cost_usd) VALUES ('m', 'ollama', $1, 'openworld', 0)`,
      [ids.old],
    );
    const first = await lib.runConversationPurge();
    expect(first.ran).toBe(true);
    expect(await exists(ids.old)).toBe(false);
    expect(await exists(ids.recent)).toBe(true);
    expect(await exists(ids.private)).toBe(true);
    const usage = await pool.query(`SELECT conversation_id FROM tokens_usage WHERE model = 'm' AND provider = 'ollama' AND domain_slug = 'openworld' ORDER BY timestamp DESC LIMIT 1`);
    expect(usage.rows[0].conversation_id).toBeNull();
    const second = await lib.runConversationPurge();
    expect(second).toMatchObject({ ran: false, reason: 'already_ran_today' });
  });

  it('does nothing while the flag is off', async () => {
    delete process.env.ALLERAC_V1_TRACES_ENABLED;
    expect(await lib.runConversationPurge({ force: true })).toMatchObject({ ran: false, reason: 'disabled' });
    expect(await exists(ids.old)).toBe(true);
  });

  it('flags an answer, sends it to the improvement chat, and the purge removes the quoted text', async () => {
    const msg = (await pool.query(`SELECT id FROM chat_messages WHERE conversation_id = $1 AND role = 'assistant'`, [ids.old])).rows[0].id;
    const flag = await lib.flagMessage(msg, 'wrong answer', null);
    expect(flag).not.toBeNull();
    const user = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
    const sent = await lib.sendFlagToImprovementChat(flag!.id, user);
    expect(sent).not.toBeNull();
    const quoted = async () => (await pool.query(`SELECT 1 FROM skill_chat_messages WHERE content LIKE $1`, [`%[flag:${flag!.id}]%`])).rows.length;
    expect(await quoted()).toBe(1);
    const detail = await lib.getMonitorConversation(ids.old);
    expect(detail?.messages.find((m) => m.role === 'assistant')?.flagId).toBe(flag!.id);
    const flaggedList = await lib.listMonitorConversations({ domain: 'openworld', flaggedOnly: true });
    expect(flaggedList.some((c) => c.id === ids.old)).toBe(true);
    await lib.runConversationPurge({ force: true });
    expect(await quoted()).toBe(0);
    expect(await exists(ids.old)).toBe(false);
  });
});
