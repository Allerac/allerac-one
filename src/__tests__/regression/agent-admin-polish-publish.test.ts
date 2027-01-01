/** @jest-environment node */
/**
 * First publish without a saved draft, and publish without a model.
 * Uses a mocked database so it runs without PostgreSQL.
 */
type Row = Record<string, unknown>;

const state: {
  draft: Row | null;
  active: Row | null;
  skill: string;
  inserted: Array<{ params: unknown[] }>;
  rolledBack: boolean;
} = { draft: null, active: null, skill: 'Skill instructions', inserted: [], rolledBack: false };

function answer(sql: string, params: unknown[] = []): { rows: Row[] } {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('FROM agent_config_drafts')) return { rows: state.draft ? [state.draft] : [] };
  if (text.includes('FROM domain_skill_defaults')) return { rows: [{ content: state.skill }] };
  if (text.includes('JOIN agent_config_releases r ON r.id = s.active_release_id')) {
    return { rows: state.active ? [state.active] : [] };
  }
  if (text.includes('COALESCE(MAX(version), 0) + 1')) return { rows: [{ v: state.active ? 2 : 1 }] };
  if (text.includes('INSERT INTO agent_config_releases')) {
    state.inserted.push({ params });
    return { rows: [{ id: 'rel-new' }] };
  }
  if (text.includes('FROM agent_config_releases r')) {
    if (!state.inserted.length) return { rows: [] };
    const ins = state.inserted[0].params;
    return {
      rows: [{
        id: 'rel-new', domain_slug: params[0], version: ins[1], instructions: ins[2],
        tools_json: {}, rules_json: {}, model_json: JSON.parse(String(ins[5])),
        draft_revision: ins[6], published_at: new Date(), note: null, active: true,
      }],
    };
  }
  if (text === 'ROLLBACK') state.rolledBack = true;
  return { rows: [] };
}

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: {
    query: jest.fn(async (sql: string, params?: unknown[]) => answer(sql, params)),
    connect: jest.fn(async () => ({
      query: jest.fn(async (sql: string, params?: unknown[]) => answer(sql, params)),
      release: jest.fn(),
    })),
  },
}));

import { DraftConflictError, PublishValidationError, getDraft, publishDraft } from '@/app/lib/v1-releases';

const DOMAIN = 'career';
const model = (id: string | null) => ({ primaryModelId: id, temperature: null, maxTokens: null });

beforeEach(() => {
  state.draft = null;
  state.active = null;
  state.inserted = [];
  state.rolledBack = false;
});

describe('first publish with no saved draft', () => {
  it('reports revision 0 for a draft that was never saved', async () => {
    expect((await getDraft(DOMAIN)).revision).toBe(0);
  });

  it('does not report a conflict for baseRevision 0 when no draft row exists', async () => {
    state.active = {
      id: 'rel-1', domain_slug: DOMAIN, version: 1, instructions: 'Live text',
      tools_json: {}, rules_json: {}, model_json: model('claude-x'), draft_revision: 1, published_at: new Date(), active: true,
    };
    // Same content as the active release: publish returns it without inserting.
    const release = await publishDraft(DOMAIN, null, { expectedRevision: 0 });
    expect(release).toMatchObject({ id: 'rel-1' });
    expect(state.rolledBack).toBe(false);
  });

  it('still rejects baseRevision 0 when a draft was saved meanwhile', async () => {
    state.draft = { revision: 1, instructions: 'Hello', tools_json: {}, rules_json: {}, model_json: model('claude-x') };
    await expect(publishDraft(DOMAIN, null, { expectedRevision: 0 })).rejects.toBeInstanceOf(DraftConflictError);
  });
});

describe('publish requires a model', () => {
  it('rejects a saved draft without a model with a validation error', async () => {
    state.draft = { revision: 2, instructions: 'Hello', tools_json: {}, rules_json: {}, model_json: model(null) };
    const attempt = publishDraft(DOMAIN, null, { expectedRevision: 2 });
    await expect(attempt).rejects.toBeInstanceOf(PublishValidationError);
    await expect(publishDraft(DOMAIN, null, { expectedRevision: 2 })).rejects.toThrow(/No model selected/);
    expect(state.inserted).toHaveLength(0);
    expect(state.rolledBack).toBe(true);
  });

  it('rejects a first publish with no draft and no model', async () => {
    await expect(publishDraft(DOMAIN, null, { expectedRevision: 0 })).rejects.toBeInstanceOf(PublishValidationError);
    expect(state.inserted).toHaveLength(0);
  });

  it('checks the revision conflict before the model', async () => {
    state.draft = { revision: 3, instructions: 'Hello', tools_json: {}, rules_json: {}, model_json: model(null) };
    await expect(publishDraft(DOMAIN, null, { expectedRevision: 1 })).rejects.toBeInstanceOf(DraftConflictError);
  });

  it('publishes a draft that has a model', async () => {
    state.draft = { revision: 1, instructions: 'Hello', tools_json: {}, rules_json: {}, model_json: model('claude-x') };
    await expect(publishDraft(DOMAIN, null, { expectedRevision: 1 })).resolves.toMatchObject({ id: 'rel-new' });
    expect(state.inserted).toHaveLength(1);
  });
});

