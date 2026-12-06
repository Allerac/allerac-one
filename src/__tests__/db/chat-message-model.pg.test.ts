/**
 * @jest-environment node
 *
 * Migration 163: each assistant reply records the model that wrote it, and
 * whether that was the fallback; the chat history returns it. Also the
 * per-domain model rows Settings lists. Enabled with RUN_PG_TESTS=1 and
 * DATABASE_URL.
 */
import pool from '@/app/clients/db';
import { ChatService } from '@/app/services/database/chat.service';
import { loadMessagePage } from '@/app/services/chat/chat-history.service';
import { domainModelSettingsService } from '@/app/services/domains/domain-model-settings.service';

const enabled = process.env.RUN_PG_TESTS === '1' && !!process.env.DATABASE_URL;
const describePg = enabled ? describe : describe.skip;

describePg('chat message model against Postgres', () => {
  const chatService = new ChatService();
  let userId: string;
  let conversationId: string;

  beforeAll(async () => {
    userId = (await pool.query(
      `INSERT INTO users (email, name, password_hash) VALUES ($1, 'model', 'x') RETURNING id`,
      [`message-model-${Date.now()}@example.test`],
    )).rows[0].id;
    conversationId = (await pool.query(
      `INSERT INTO chat_conversations (user_id, title, domain_slug) VALUES ($1, 'Models', 'chat') RETURNING id`,
      [userId],
    )).rows[0].id;
  });

  afterAll(async () => {
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.end();
  });

  it('stores the answering model with each reply and returns it with the history', async () => {
    await chatService.saveMessage(conversationId, 'user', 'hi', { userId });
    await chatService.saveMessage(conversationId, 'assistant', 'local answer', { userId, model: { id: 'qwen2.5:3b' } });
    await chatService.saveMessage(conversationId, 'assistant', 'cloud answer', {
      userId, model: { id: 'claude-haiku-4-5-20251001', fallback: true },
    });

    const { messages } = await loadMessagePage(conversationId, userId, { before: null, limit: 10 });
    expect(messages.map((m) => [m.content, m.model_id, m.model_fallback])).toEqual([
      ['hi', null, false],
      ['local answer', 'qwen2.5:3b', false],
      ['cloud answer', 'claude-haiku-4-5-20251001', true],
    ]);
  });

  it("lists the user's own per-domain models", async () => {
    await domainModelSettingsService.set(userId, {
      domainSlug: 'health', inheritGlobal: false, modelId: 'qwen2.5:3b', fallbackModelId: null,
      temperature: null, maxTokens: null, localOnly: true,
    });
    expect(await domainModelSettingsService.listForUser(userId)).toEqual([
      { domainSlug: 'health', modelId: 'qwen2.5:3b', localOnly: true },
    ]);
  });
});
