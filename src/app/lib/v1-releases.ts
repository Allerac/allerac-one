/**
 * V1 agent configuration: draft, publish, version history and rollback
 * (decisions D5 and D6). Covers instructions, tools, rules, and model settings.
 *
 * Off unless ALLERAC_V1_RELEASES_ENABLED is exactly "true". When off, nothing
 * here reads or writes the database and answers use the skill content as today.
 *
 * When on, a domain with an active release answers with that release's
 * instructions, rules, tool policy, and model instead of the skill file or
 * per-user model preferences. The system skills loader skips the skill file of
 * such a domain, so a restart never reverts a publish.
 */

import { AsyncLocalStorage } from 'async_hooks';
import pool from '@/app/clients/db';

export function isReleasesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_RELEASES_ENABLED === 'true';
}

export interface ReleaseRules {
  forbiddenTopics: string;
  language: string;
  piinoProtection: boolean;
  dontKnowMessage: string;
  ragOnly: boolean;
}

export interface ReleaseModel {
  primaryModelId: string | null;
  temperature: number | null;
  maxTokens: number | null;
}

export interface ReleaseBundleConfig {
  tools: Record<string, boolean>;
  rules: ReleaseRules;
  model: ReleaseModel;
}

export const EMPTY_RELEASE_RULES: ReleaseRules = {
  forbiddenTopics: '',
  language: '',
  piinoProtection: false,
  dontKnowMessage: '',
  ragOnly: false,
};

export const EMPTY_RELEASE_MODEL: ReleaseModel = {
  primaryModelId: null,
  temperature: null,
  maxTokens: null,
};

export function normalizeTools(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export function normalizeRules(raw: unknown): ReleaseRules {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    forbiddenTopics: typeof r.forbiddenTopics === 'string' ? r.forbiddenTopics : '',
    language: typeof r.language === 'string' ? r.language : '',
    piinoProtection: r.piinoProtection === true,
    dontKnowMessage: typeof r.dontKnowMessage === 'string' ? r.dontKnowMessage : '',
    ragOnly: r.ragOnly === true,
  };
}

export function normalizeModel(raw: unknown): ReleaseModel {
  const m = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    primaryModelId: typeof m.primaryModelId === 'string' && m.primaryModelId.trim() ? m.primaryModelId.trim() : null,
    temperature: typeof m.temperature === 'number' && Number.isFinite(m.temperature) ? m.temperature : null,
    maxTokens: typeof m.maxTokens === 'number' && Number.isFinite(m.maxTokens) ? m.maxTokens : null,
  };
}

export type ReleaseChangeOrigin = 'local' | 'control-plane';

export interface ReleaseAttribution {
  changedVia?: ReleaseChangeOrigin;
  actorRef?: string | null;
}

export interface Draft {
  domainSlug: string;
  revision: number;
  instructions: string;
  tools: Record<string, boolean>;
  rules: ReleaseRules;
  model: ReleaseModel;
  updatedAt: string | null;
  changedVia?: ReleaseChangeOrigin;
  actorRef?: string | null;
}

export interface Release {
  id: string;
  domainSlug: string;
  version: number;
  instructions: string;
  tools: Record<string, boolean>;
  rules: ReleaseRules;
  model: ReleaseModel;
  draftRevision: number | null;
  publishedAt: string;
  note: string | null;
  active: boolean;
  changedVia?: ReleaseChangeOrigin;
  actorRef?: string | null;
}

function isUndefinedColumnError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === '42703');
}

function normalizeChangedVia(raw: unknown): ReleaseChangeOrigin {
  return raw === 'control-plane' ? 'control-plane' : 'local';
}

/** A draft cannot be published as it stands (for example, no model selected). */
export class PublishValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublishValidationError';
  }
}

export class DraftConflictError extends Error {
  constructor(readonly current: Draft) {
    super('The draft was changed by someone else. Reload it before saving.');
    this.name = 'DraftConflictError';
  }
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

function mapRelease(row: Record<string, unknown>): Release {
  return {
    id: String(row.id),
    domainSlug: String(row.domain_slug),
    version: Number(row.version),
    instructions: String(row.instructions ?? ''),
    tools: normalizeTools(row.tools_json),
    rules: normalizeRules(row.rules_json),
    model: normalizeModel(row.model_json),
    draftRevision: row.draft_revision == null ? null : Number(row.draft_revision),
    publishedAt: iso(row.published_at) ?? '',
    note: row.note == null ? null : String(row.note),
    active: row.active === true,
    changedVia: normalizeChangedVia(row.changed_via),
    actorRef: row.actor_ref == null ? null : String(row.actor_ref),
  };
}

const RELEASE_COLUMNS = `r.id, r.domain_slug, r.version, r.instructions, r.tools_json, r.rules_json, r.model_json, r.draft_revision, r.published_at, r.note,
  (s.active_release_id = r.id) AS active`;
const RELEASE_COLUMNS_WITH_ATTR = `${RELEASE_COLUMNS}, r.changed_via, r.actor_ref`;

export async function getActiveRelease(domain: string): Promise<Release | null> {
  try {
    const result = await pool.query(
      `SELECT ${RELEASE_COLUMNS_WITH_ATTR} FROM agent_config_state s
       JOIN agent_config_releases r ON r.id = s.active_release_id
       WHERE s.domain_slug = $1`,
      [domain],
    );
    return result.rows[0] ? mapRelease(result.rows[0]) : null;
  } catch (error) {
    if (!isUndefinedColumnError(error)) throw error;
    const result = await pool.query(
      `SELECT ${RELEASE_COLUMNS} FROM agent_config_state s
       JOIN agent_config_releases r ON r.id = s.active_release_id
       WHERE s.domain_slug = $1`,
      [domain],
    );
    return result.rows[0] ? mapRelease(result.rows[0]) : null;
  }
}

const DEFAULT_PRIVATE_UNIT_INSTRUCTIONS =
  'You are a helpful team assistant for this private workspace.';

/**
 * Private Units V2: ensures the Unit's domain has an active configuration
 * release so collaborative knowledge uploads never fail with 409 when no
 * release was published yet. No-op when V1 releases are disabled or an active
 * release already exists.
 */
export async function ensureInitialPrivateRelease(
  domain: string,
  actorId: string | null = null,
): Promise<boolean> {
  if (!isReleasesEnabled() || !domain) return false;
  const existing = await getActiveRelease(domain);
  if (existing) return false;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agent_config:${domain}`]);
    const activeRow = (await client.query(
      'SELECT active_release_id FROM agent_config_state WHERE domain_slug = $1',
      [domain],
    )).rows[0];
    if (activeRow?.active_release_id) {
      await client.query('COMMIT');
      return false;
    }

    const skillInstructions = (await currentSkillInstructions(domain)).trim();
    const instructions = skillInstructions || DEFAULT_PRIVATE_UNIT_INSTRUCTIONS;
    const next = Number((await client.query(
      'SELECT COALESCE(MAX(version), 0) + 1 AS v FROM agent_config_releases WHERE domain_slug = $1',
      [domain],
    )).rows[0].v);

    const inserted = (await client.query(
      `INSERT INTO agent_config_releases
         (domain_slug, version, instructions, tools_json, rules_json, model_json, draft_revision, idempotency_key, published_by, note)
       VALUES ($1, $2, $3, '{}'::jsonb, $4::jsonb, $5::jsonb, NULL, NULL, $6, 'Initial private workspace release')
       RETURNING id`,
      [domain, next, instructions, JSON.stringify(EMPTY_RELEASE_RULES), JSON.stringify(EMPTY_RELEASE_MODEL), actorId],
    )).rows[0];

    await client.query(
      `INSERT INTO agent_config_state (domain_slug, active_release_id, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (domain_slug) DO UPDATE SET active_release_id = EXCLUDED.active_release_id, updated_at = NOW()`,
      [domain, inserted.id],
    );
    await client.query(
      `INSERT INTO agent_config_release_events (domain_slug, release_id, action, actor_id) VALUES ($1, $2, 'publish', $3)`,
      [domain, inserted.id, actorId],
    );
    await (await import('@/app/lib/v1-knowledge')).attachKnowledgeOnPublish(client, domain, String(inserted.id));
    await client.query('COMMIT');
    invalidateActiveReleaseCache(domain);
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function listReleases(domain: string): Promise<Release[]> {
  try {
    const result = await pool.query(
      `SELECT ${RELEASE_COLUMNS_WITH_ATTR} FROM agent_config_releases r
       LEFT JOIN agent_config_state s ON s.domain_slug = r.domain_slug
       WHERE r.domain_slug = $1 ORDER BY r.version DESC`,
      [domain],
    );
    return result.rows.map(mapRelease);
  } catch (error) {
    if (!isUndefinedColumnError(error)) throw error;
    const result = await pool.query(
      `SELECT ${RELEASE_COLUMNS} FROM agent_config_releases r
       LEFT JOIN agent_config_state s ON s.domain_slug = r.domain_slug
       WHERE r.domain_slug = $1 ORDER BY r.version DESC`,
      [domain],
    );
    return result.rows.map(mapRelease);
  }
}

/** Current skill text of a domain, used to seed the draft before the first release. */
export async function currentSkillInstructions(domain: string): Promise<string> {
  const result = await pool.query(
    `SELECT sk.content FROM domain_skill_defaults d JOIN skills sk ON sk.id = d.skill_id WHERE d.domain_slug = $1`,
    [domain],
  );
  return result.rows[0]?.content ?? '';
}

export async function getDraft(domain: string): Promise<Draft> {
  let row: Record<string, unknown> | undefined;
  try {
    const result = await pool.query(
      'SELECT domain_slug, revision, instructions, tools_json, rules_json, model_json, updated_at, changed_via, actor_ref FROM agent_config_drafts WHERE domain_slug = $1',
      [domain],
    );
    row = result.rows[0];
  } catch (error) {
    if (!isUndefinedColumnError(error)) throw error;
    const result = await pool.query(
      'SELECT domain_slug, revision, instructions, tools_json, rules_json, model_json, updated_at FROM agent_config_drafts WHERE domain_slug = $1',
      [domain],
    );
    row = result.rows[0];
  }
  if (row) {
    return {
      domainSlug: domain,
      revision: Number(row.revision),
      instructions: String(row.instructions ?? ''),
      tools: normalizeTools(row.tools_json),
      rules: normalizeRules(row.rules_json),
      model: normalizeModel(row.model_json),
      updatedAt: iso(row.updated_at),
      changedVia: normalizeChangedVia(row.changed_via),
      actorRef: row.actor_ref == null ? null : String(row.actor_ref),
    };
  }
  const active = await getActiveRelease(domain);
  return {
    domainSlug: domain,
    revision: 0,
    instructions: active ? active.instructions : await currentSkillInstructions(domain),
    tools: active ? active.tools : {},
    rules: active ? active.rules : { ...EMPTY_RELEASE_RULES },
    model: active ? active.model : { ...EMPTY_RELEASE_MODEL },
    updatedAt: null,
  };
}

/**
 * Saves the draft if baseRevision matches the stored revision. A draft that was
 * never saved has revision 0. Throws DraftConflictError with the newer draft.
 */
export async function saveDraft(
  domain: string,
  instructions: string,
  baseRevision: number,
  userId: string | null,
  config?: {
    tools?: Record<string, boolean>;
    rules?: Partial<ReleaseRules>;
    model?: Partial<ReleaseModel>;
    changedVia?: ReleaseChangeOrigin;
    actorRef?: string | null;
  },
): Promise<Draft> {
  const seed = await getDraft(domain);
  const nextTools = config?.tools !== undefined ? normalizeTools(config.tools) : seed.tools;
  const nextRules = config?.rules !== undefined ? normalizeRules({ ...seed.rules, ...config.rules }) : seed.rules;
  const nextModel = config?.model !== undefined ? normalizeModel({ ...seed.model, ...config.model }) : seed.model;
  const changedVia: ReleaseChangeOrigin = config?.changedVia === 'control-plane' ? 'control-plane' : 'local';
  const actorRef = config?.actorRef ?? null;

  const mapSavedRow = (row: Record<string, unknown>): Draft => ({
    domainSlug: domain,
    revision: Number(row.revision),
    instructions: String(row.instructions ?? ''),
    tools: normalizeTools(row.tools_json),
    rules: normalizeRules(row.rules_json),
    model: normalizeModel(row.model_json),
    updatedAt: iso(row.updated_at),
    changedVia: normalizeChangedVia(row.changed_via ?? changedVia),
    actorRef: row.actor_ref === undefined ? actorRef : (row.actor_ref == null ? null : String(row.actor_ref)),
  });

  let upsertRow: Record<string, unknown> | undefined;
  try {
    const result = await pool.query(
      `INSERT INTO agent_config_drafts
         (domain_slug, revision, instructions, tools_json, rules_json, model_json, updated_by, changed_via, actor_ref)
       SELECT $1, 1, $2, $5::jsonb, $6::jsonb, $7::jsonb, $4, $8, $9 WHERE $3 = 0
       ON CONFLICT (domain_slug) DO UPDATE
         SET revision = agent_config_drafts.revision + 1,
             instructions = EXCLUDED.instructions,
             tools_json = EXCLUDED.tools_json,
             rules_json = EXCLUDED.rules_json,
             model_json = EXCLUDED.model_json,
             updated_by = EXCLUDED.updated_by,
             changed_via = EXCLUDED.changed_via,
             actor_ref = EXCLUDED.actor_ref,
             updated_at = NOW()
         WHERE agent_config_drafts.revision = $3
       RETURNING domain_slug, revision, instructions, tools_json, rules_json, model_json, updated_at, changed_via, actor_ref`,
      [domain, instructions, baseRevision, userId, JSON.stringify(nextTools), JSON.stringify(nextRules), JSON.stringify(nextModel), changedVia, actorRef],
    );
    upsertRow = result.rows[0];
  } catch (error) {
    if (!isUndefinedColumnError(error)) throw error;
    const result = await pool.query(
      `INSERT INTO agent_config_drafts (domain_slug, revision, instructions, tools_json, rules_json, model_json, updated_by)
       SELECT $1, 1, $2, $5::jsonb, $6::jsonb, $7::jsonb, $4 WHERE $3 = 0
       ON CONFLICT (domain_slug) DO UPDATE
         SET revision = agent_config_drafts.revision + 1,
             instructions = EXCLUDED.instructions,
             tools_json = EXCLUDED.tools_json,
             rules_json = EXCLUDED.rules_json,
             model_json = EXCLUDED.model_json,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()
         WHERE agent_config_drafts.revision = $3
       RETURNING domain_slug, revision, instructions, tools_json, rules_json, model_json, updated_at`,
      [domain, instructions, baseRevision, userId, JSON.stringify(nextTools), JSON.stringify(nextRules), JSON.stringify(nextModel)],
    );
    upsertRow = result.rows[0];
  }
  if (upsertRow) return mapSavedRow(upsertRow);

  if (baseRevision === 0 && seed.revision === 0) {
    throw new DraftConflictError(await getDraft(domain));
  }

  let updateRow: Record<string, unknown> | undefined;
  try {
    const update = await pool.query(
      `UPDATE agent_config_drafts
       SET revision = revision + 1,
           instructions = $2,
           tools_json = $5::jsonb,
           rules_json = $6::jsonb,
           model_json = $7::jsonb,
           updated_by = $4,
           changed_via = $8,
           actor_ref = $9,
           updated_at = NOW()
       WHERE domain_slug = $1 AND revision = $3
       RETURNING domain_slug, revision, instructions, tools_json, rules_json, model_json, updated_at, changed_via, actor_ref`,
      [domain, instructions, baseRevision, userId, JSON.stringify(nextTools), JSON.stringify(nextRules), JSON.stringify(nextModel), changedVia, actorRef],
    );
    updateRow = update.rows[0];
  } catch (error) {
    if (!isUndefinedColumnError(error)) throw error;
    const update = await pool.query(
      `UPDATE agent_config_drafts
       SET revision = revision + 1,
           instructions = $2,
           tools_json = $5::jsonb,
           rules_json = $6::jsonb,
           model_json = $7::jsonb,
           updated_by = $4,
           updated_at = NOW()
       WHERE domain_slug = $1 AND revision = $3
       RETURNING domain_slug, revision, instructions, tools_json, rules_json, model_json, updated_at`,
      [domain, instructions, baseRevision, userId, JSON.stringify(nextTools), JSON.stringify(nextRules), JSON.stringify(nextModel)],
    );
    updateRow = update.rows[0];
  }
  if (updateRow) return mapSavedRow(updateRow);
  throw new DraftConflictError(await getDraft(domain));
}

function stableJson(v: unknown): string {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify(Object.fromEntries(entries));
  }
  return JSON.stringify(v);
}

/**
 * Publishes the saved draft (instructions, tools, rules, model) as a new
 * immutable release and activates it, in one transaction.
 */
export async function publishDraft(
  domain: string,
  userId: string | null,
  options: {
    idempotencyKey?: string | null;
    expectedRevision?: number | null;
    note?: string | null;
    changedVia?: ReleaseChangeOrigin;
    actorRef?: string | null;
  } = {},
): Promise<Release> {
  const changedVia: ReleaseChangeOrigin = options.changedVia === 'control-plane' ? 'control-plane' : 'local';
  const actorRef = options.actorRef ?? null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agent_config:${domain}`]);
    if (options.idempotencyKey) {
      const prior = await client.query(
        `SELECT ${RELEASE_COLUMNS} FROM agent_config_releases r
         LEFT JOIN agent_config_state s ON s.domain_slug = r.domain_slug
         WHERE r.domain_slug = $1 AND r.idempotency_key = $2`,
        [domain, options.idempotencyKey],
      );
      if (prior.rows[0]) {
        await client.query('COMMIT');
        return mapRelease(prior.rows[0]);
      }
    }
    const draftRow = (await client.query(
      'SELECT revision, instructions, tools_json, rules_json, model_json FROM agent_config_drafts WHERE domain_slug = $1 FOR UPDATE',
      [domain],
    )).rows[0];
    const activeRow = (await client.query(
      `SELECT ${RELEASE_COLUMNS} FROM agent_config_state s
       JOIN agent_config_releases r ON r.id = s.active_release_id WHERE s.domain_slug = $1`,
      [domain],
    )).rows[0];
    const instructions: string = draftRow ? draftRow.instructions : (activeRow ? activeRow.instructions : await currentSkillInstructions(domain));
    const tools = normalizeTools(draftRow ? draftRow.tools_json : activeRow?.tools_json);
    const rules = normalizeRules(draftRow ? draftRow.rules_json : activeRow?.rules_json);
    const model = normalizeModel(draftRow ? draftRow.model_json : activeRow?.model_json);
    // A draft that was never saved is revision 0, the same value getDraft reports.
    const revision: number = draftRow ? Number(draftRow.revision) : 0;
    if (options.expectedRevision != null && revision !== options.expectedRevision) {
      await client.query('ROLLBACK');
      throw new DraftConflictError(await getDraft(domain));
    }
    if (!instructions.trim()) {
      await client.query('ROLLBACK');
      throw new Error('The draft has no instructions to publish.');
    }
    if (!model.primaryModelId) {
      await client.query('ROLLBACK');
      throw new PublishValidationError('No model selected. Choose a primary model in Configure, save the draft, and publish again.');
    }
    if (
      activeRow
      && activeRow.instructions === instructions
      && stableJson(normalizeTools(activeRow.tools_json)) === stableJson(tools)
      && stableJson(normalizeRules(activeRow.rules_json)) === stableJson(rules)
      && stableJson(normalizeModel(activeRow.model_json)) === stableJson(model)
    ) {
      if (!(await (await import('@/app/lib/v1-knowledge')).draftKnowledgeChanged(client, domain))) {
        await client.query('COMMIT');
        return mapRelease(activeRow);
      }
    }
    const next = Number((await client.query(
      'SELECT COALESCE(MAX(version), 0) + 1 AS v FROM agent_config_releases WHERE domain_slug = $1',
      [domain],
    )).rows[0].v);
    let inserted: { id: string };
    await client.query('SAVEPOINT sp_publish_attr');
    try {
      inserted = (await client.query(
        `INSERT INTO agent_config_releases
           (domain_slug, version, instructions, tools_json, rules_json, model_json, draft_revision, idempotency_key, published_by, note, changed_via, actor_ref)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [domain, next, instructions, JSON.stringify(tools), JSON.stringify(rules), JSON.stringify(model), revision, options.idempotencyKey ?? null, userId, options.note ?? null, changedVia, actorRef],
      )).rows[0];
      await client.query('RELEASE SAVEPOINT sp_publish_attr');
    } catch (error) {
      if (!isUndefinedColumnError(error)) throw error;
      await client.query('ROLLBACK TO SAVEPOINT sp_publish_attr');
      inserted = (await client.query(
        `INSERT INTO agent_config_releases
           (domain_slug, version, instructions, tools_json, rules_json, model_json, draft_revision, idempotency_key, published_by, note)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10) RETURNING id`,
        [domain, next, instructions, JSON.stringify(tools), JSON.stringify(rules), JSON.stringify(model), revision, options.idempotencyKey ?? null, userId, options.note ?? null],
      )).rows[0];
    }
    await client.query(
      `INSERT INTO agent_config_state (domain_slug, active_release_id, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (domain_slug) DO UPDATE SET active_release_id = EXCLUDED.active_release_id, updated_at = NOW()`,
      [domain, inserted.id],
    );
    await client.query('SAVEPOINT sp_publish_event_attr');
    try {
      await client.query(
        `INSERT INTO agent_config_release_events (domain_slug, release_id, action, actor_id, changed_via, actor_ref)
         VALUES ($1, $2, 'publish', $3, $4, $5)`,
        [domain, inserted.id, userId, changedVia, actorRef],
      );
      await client.query('RELEASE SAVEPOINT sp_publish_event_attr');
    } catch (error) {
      if (!isUndefinedColumnError(error)) throw error;
      await client.query('ROLLBACK TO SAVEPOINT sp_publish_event_attr');
      await client.query(
        `INSERT INTO agent_config_release_events (domain_slug, release_id, action, actor_id) VALUES ($1, $2, 'publish', $3)`,
        [domain, inserted.id, userId],
      );
    }
    await (await import('@/app/lib/v1-knowledge')).attachKnowledgeOnPublish(client, domain, inserted.id);
    await client.query('COMMIT');
    invalidateActiveReleaseCache(domain);
    return (await listReleases(domain)).find((r) => r.id === inserted.id)!;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Makes an earlier release active again. Creates no new release; records a rollback event. */
export async function rollbackTo(
  domain: string,
  releaseId: string,
  userId: string | null,
  attribution?: ReleaseAttribution,
): Promise<Release | null> {
  const changedVia: ReleaseChangeOrigin = attribution?.changedVia === 'control-plane' ? 'control-plane' : 'local';
  const actorRef = attribution?.actorRef ?? null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM agent_config_releases WHERE id = $1 AND domain_slug = $2',
      [releaseId, domain],
    );
    if (!target.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query(
      `INSERT INTO agent_config_state (domain_slug, active_release_id, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (domain_slug) DO UPDATE SET active_release_id = EXCLUDED.active_release_id, updated_at = NOW()`,
      [domain, releaseId],
    );
    await client.query('SAVEPOINT sp_rollback_event_attr');
    try {
      await client.query(
        `INSERT INTO agent_config_release_events (domain_slug, release_id, action, actor_id, changed_via, actor_ref)
         VALUES ($1, $2, 'rollback', $3, $4, $5)`,
        [domain, releaseId, userId, changedVia, actorRef],
      );
      await client.query('RELEASE SAVEPOINT sp_rollback_event_attr');
    } catch (error) {
      if (!isUndefinedColumnError(error)) throw error;
      await client.query('ROLLBACK TO SAVEPOINT sp_rollback_event_attr');
      await client.query(
        `INSERT INTO agent_config_release_events (domain_slug, release_id, action, actor_id) VALUES ($1, $2, 'rollback', $3)`,
        [domain, releaseId, userId],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  invalidateActiveReleaseCache(domain);
  return (await listReleases(domain)).find((r) => r.id === releaseId) ?? null;
}

// Runtime: the release used by an answer.

export interface ReleaseContext {
  /** Preview instructions for an admin test; never set for public requests. */
  previewInstructions?: string | null;
  /** Preview tools/rules/model for an admin draft test; never set for public requests. */
  previewConfig?: Partial<ReleaseBundleConfig> | null;
  releaseId: string | null;
}

const runtime = new AsyncLocalStorage<ReleaseContext>();

export function runWithReleaseContext<T>(context: ReleaseContext, fn: () => Promise<T>): Promise<T> {
  if (!isReleasesEnabled()) return fn();
  return runtime.run(context, fn);
}

export function currentReleaseContext(): ReleaseContext | undefined {
  return runtime.getStore();
}

const cache = new Map<string, { at: number; release: Release | null }>();
const CACHE_MS = 5_000;

export function invalidateActiveReleaseCache(domain?: string): void {
  if (domain) cache.delete(domain);
  else cache.clear();
}

async function cachedActiveRelease(domain: string): Promise<Release | null> {
  const hit = cache.get(domain);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.release;
  const release = await getActiveRelease(domain);
  cache.set(domain, { at: Date.now(), release });
  return release;
}

export interface ResolvedReleaseRuntime {
  instructions: string;
  tools: Record<string, boolean>;
  rules: ReleaseRules;
  model: ReleaseModel;
  releaseId: string | null;
}

/**
 * Resolves the full active release (or admin draft preview) for a managed
 * domain. Returns null while ALLERAC_V1_RELEASES_ENABLED is off or for
 * unmanaged domains so existing behavior is unchanged.
 */
export async function resolveReleaseRuntime(domain: string): Promise<ResolvedReleaseRuntime | null> {
  if (!isReleasesEnabled()) return null;
  const context = runtime.getStore();
  if (context && typeof context.previewInstructions === 'string') {
    return {
      instructions: context.previewInstructions,
      tools: normalizeTools(context.previewConfig?.tools),
      rules: normalizeRules(context.previewConfig?.rules),
      model: normalizeModel(context.previewConfig?.model),
      releaseId: null,
    };
  }
  try {
    const release = await cachedActiveRelease(domain);
    if (!release) return null;
    if (context) context.releaseId = release.id;
    return {
      instructions: release.instructions,
      tools: release.tools,
      rules: release.rules,
      model: release.model,
      releaseId: release.id,
    };
  } catch (error) {
    console.error('[v1-releases] Could not read the active release of "%s":', domain, error);
    return null;
  }
}

/**
 * Instructions that replace the skill content for this answer, or null to keep
 * today's behavior. Records the release id in the request context.
 */
export async function resolveReleaseInstructions(domain: string): Promise<string | null> {
  const rt = await resolveReleaseRuntime(domain);
  return rt ? rt.instructions : null;
}

/** Builds a prompt rules block from release rules. Empty string when no rules are configured. */
export function formatReleaseRulesBlock(rules: ReleaseRules): string {
  const lines: string[] = [];
  if (rules.language.trim()) {
    lines.push(`- Language: Always reply in ${rules.language.trim()}.`);
  }
  if (rules.forbiddenTopics.trim()) {
    lines.push(`- Forbidden topics (refuse politely if asked): ${rules.forbiddenTopics.trim()}`);
  }
  if (rules.ragOnly) {
    lines.push('- Knowledge boundary: Answer ONLY using the provided knowledge base / RAG context. Do not invent facts outside the provided context.');
  }
  if (rules.dontKnowMessage.trim()) {
    lines.push(`- When you do not know the answer or it is outside your knowledge base, reply with: "${rules.dontKnowMessage.trim()}"`);
  }
  if (lines.length === 0) return '';
  return `\n\n## Agent Rules\n${lines.join('\n')}`;
}

/**
 * Enforces a release's tool policy against the resolved tool list.
 * Only filters when the policy explicitly names at least one tool; never adds
 * tools outside the domain's allowed set.
 */
export function filterToolsByReleasePolicy<T extends { function?: { name?: string }; name?: string }>(
  activeTools: T[],
  toolsPolicy: Record<string, boolean>,
): T[] {
  const entries = Object.entries(toolsPolicy);
  if (entries.length === 0) return activeTools;
  const enabled = new Set(entries.filter(([, on]) => on === true).map(([k]) => k));
  return activeTools.filter((t) => {
    const name = t.function?.name ?? t.name ?? '';
    return name ? enabled.has(name) : false;
  });
}

/** True when a domain has an active release (so the skill file should not overwrite it). */
export async function isManagedDomain(domain: string): Promise<boolean> {
  if (!isReleasesEnabled()) return false;
  try {
    return (await cachedActiveRelease(domain)) !== null;
  } catch {
    return false;
  }
}

/** Stamps the active release id on the latest saved assistant message of a conversation. */
export async function recordMessageRelease(conversationId: string, releaseId: string | null): Promise<void> {
  if (!isReleasesEnabled() || !releaseId) return;
  try {
    await pool.query(
      `UPDATE chat_messages SET release_id = $2
       WHERE id = (
         SELECT id FROM chat_messages
         WHERE conversation_id = $1 AND role = 'assistant'
         ORDER BY created_at DESC LIMIT 1
       )`,
      [conversationId, releaseId],
    );
  } catch (error) {
    console.error('[v1-releases] Could not record release_id on assistant message:', error);
  }
}

export async function importSkillAsRelease(domain: string, userId: string | null): Promise<Release> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agent_config:${domain}`]);
    const active = (await client.query(
      `SELECT ${RELEASE_COLUMNS} FROM agent_config_state s
       JOIN agent_config_releases r ON r.id = s.active_release_id WHERE s.domain_slug = $1`,
      [domain],
    )).rows[0];
    if (active) {
      await client.query('COMMIT');
      return mapRelease(active);
    }
    const instructions = await currentSkillInstructions(domain);
    if (!instructions.trim()) {
      await client.query('ROLLBACK');
      throw new Error(`No skill instructions found for domain "${domain}" to import.`);
    }
    const next = Number((await client.query(
      'SELECT COALESCE(MAX(version), 0) + 1 AS v FROM agent_config_releases WHERE domain_slug = $1',
      [domain],
    )).rows[0].v);
    const inserted = (await client.query(
      `INSERT INTO agent_config_releases (domain_slug, version, instructions, draft_revision, published_by, note)
       VALUES ($1, $2, $3, 0, $4, 'Imported from system skill') RETURNING id`,
      [domain, next, instructions, userId],
    )).rows[0];
    await client.query(
      `INSERT INTO agent_config_drafts (domain_slug, revision, instructions, updated_by, updated_at)
       VALUES ($1, 1, $2, $3, NOW())
       ON CONFLICT (domain_slug) DO NOTHING`,
      [domain, instructions, userId],
    );
    await client.query(
      `INSERT INTO agent_config_state (domain_slug, active_release_id, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (domain_slug) DO UPDATE SET active_release_id = EXCLUDED.active_release_id, updated_at = NOW()`,
      [domain, inserted.id],
    );
    await client.query(
      `INSERT INTO agent_config_release_events (domain_slug, release_id, action, actor_id) VALUES ($1, $2, 'import', $3)`,
      [domain, inserted.id, userId],
    );
    await (await import('@/app/lib/v1-knowledge')).attachKnowledgeOnPublish(client, domain, inserted.id);
    await client.query('COMMIT');
    invalidateActiveReleaseCache(domain);
    return (await listReleases(domain)).find((r) => r.id === inserted.id)!;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Rolls back a Unit migration by disabling managed releases for this domain.
 * Keeps immutable release history intact, clears active_release_id so answers
 * and the skills loader return to the skill file, and records a rollback event.
 */
export async function unmanageDomain(domain: string, userId: string | null): Promise<{ unmanaged: boolean }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agent_config:${domain}`]);
    const current = (await client.query(
      'SELECT active_release_id FROM agent_config_state WHERE domain_slug = $1 FOR UPDATE',
      [domain],
    )).rows[0];
    if (!current?.active_release_id) {
      await client.query('COMMIT');
      invalidateActiveReleaseCache(domain);
      return { unmanaged: false };
    }
    await client.query(
      'UPDATE agent_config_state SET active_release_id = NULL, updated_at = NOW() WHERE domain_slug = $1',
      [domain],
    );
    await client.query(
      `INSERT INTO agent_config_release_events (domain_slug, release_id, action, actor_id) VALUES ($1, NULL, 'rollback', $2)`,
      [domain, userId],
    );
    await client.query('COMMIT');
    invalidateActiveReleaseCache(domain);
    return { unmanaged: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
