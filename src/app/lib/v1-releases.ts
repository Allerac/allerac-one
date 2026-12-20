/**
 * V1 agent configuration: draft, publish, version history and rollback
 * (decision D5). Instructions first.
 *
 * Off unless ALLERAC_V1_RELEASES_ENABLED is exactly "true". When off, nothing
 * here reads or writes the database and answers use the skill content as today.
 *
 * When on, a domain with an active release answers with that release's
 * instructions instead of the skill content. The system skills loader skips
 * the skill file of such a domain, so a restart never reverts a publish.
 */

import { AsyncLocalStorage } from 'async_hooks';
import pool from '@/app/clients/db';

export function isReleasesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_RELEASES_ENABLED === 'true';
}

export interface Draft {
  domainSlug: string;
  revision: number;
  instructions: string;
  updatedAt: string | null;
}

export interface Release {
  id: string;
  domainSlug: string;
  version: number;
  instructions: string;
  draftRevision: number | null;
  publishedAt: string;
  note: string | null;
  active: boolean;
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
    draftRevision: row.draft_revision == null ? null : Number(row.draft_revision),
    publishedAt: iso(row.published_at) ?? '',
    note: row.note == null ? null : String(row.note),
    active: row.active === true,
  };
}

const RELEASE_COLUMNS = `r.id, r.domain_slug, r.version, r.instructions, r.draft_revision, r.published_at, r.note,
  (s.active_release_id = r.id) AS active`;

export async function getActiveRelease(domain: string): Promise<Release | null> {
  const result = await pool.query(
    `SELECT ${RELEASE_COLUMNS} FROM agent_config_state s
     JOIN agent_config_releases r ON r.id = s.active_release_id
     WHERE s.domain_slug = $1`,
    [domain],
  );
  return result.rows[0] ? mapRelease(result.rows[0]) : null;
}

export async function listReleases(domain: string): Promise<Release[]> {
  const result = await pool.query(
    `SELECT ${RELEASE_COLUMNS} FROM agent_config_releases r
     LEFT JOIN agent_config_state s ON s.domain_slug = r.domain_slug
     WHERE r.domain_slug = $1 ORDER BY r.version DESC`,
    [domain],
  );
  return result.rows.map(mapRelease);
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
  const result = await pool.query(
    'SELECT domain_slug, revision, instructions, updated_at FROM agent_config_drafts WHERE domain_slug = $1',
    [domain],
  );
  const row = result.rows[0];
  if (row) {
    return { domainSlug: domain, revision: Number(row.revision), instructions: row.instructions ?? '', updatedAt: iso(row.updated_at) };
  }
  const active = await getActiveRelease(domain);
  return {
    domainSlug: domain,
    revision: 0,
    instructions: active ? active.instructions : await currentSkillInstructions(domain),
    updatedAt: null,
  };
}

/**
 * Saves the draft if baseRevision matches the stored revision. A draft that was
 * never saved has revision 0. Throws DraftConflictError with the newer draft.
 */
export async function saveDraft(domain: string, instructions: string, baseRevision: number, userId: string | null): Promise<Draft> {
  const seed = await getDraft(domain);
  const result = await pool.query(
    `INSERT INTO agent_config_drafts (domain_slug, revision, instructions, updated_by)
     SELECT $1, 1, $2, $4 WHERE $3 = 0
     ON CONFLICT (domain_slug) DO UPDATE
       SET revision = agent_config_drafts.revision + 1, instructions = EXCLUDED.instructions,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()
       WHERE agent_config_drafts.revision = $3
     RETURNING domain_slug, revision, instructions, updated_at`,
    [domain, instructions, baseRevision, userId],
  );
  if (result.rows[0]) {
    const row = result.rows[0];
    return { domainSlug: domain, revision: Number(row.revision), instructions: row.instructions, updatedAt: iso(row.updated_at) };
  }
  if (baseRevision === 0 && seed.revision === 0) {
    // Lost a race to create the first draft.
    throw new DraftConflictError(await getDraft(domain));
  }
  const update = await pool.query(
    `UPDATE agent_config_drafts
     SET revision = revision + 1, instructions = $2, updated_by = $4, updated_at = NOW()
     WHERE domain_slug = $1 AND revision = $3
     RETURNING domain_slug, revision, instructions, updated_at`,
    [domain, instructions, baseRevision, userId],
  );
  if (update.rows[0]) {
    const row = update.rows[0];
    return { domainSlug: domain, revision: Number(row.revision), instructions: row.instructions, updatedAt: iso(row.updated_at) };
  }
  throw new DraftConflictError(await getDraft(domain));
}

/**
 * Publishes the saved draft as a new immutable release and activates it, in one
 * transaction. Idempotent: the same idempotency key returns the same release,
 * and publishing a draft identical to the active release returns that release.
 */
export async function publishDraft(
  domain: string,
  userId: string | null,
  options: { idempotencyKey?: string | null; expectedRevision?: number | null; note?: string | null } = {},
): Promise<Release> {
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
      'SELECT revision, instructions FROM agent_config_drafts WHERE domain_slug = $1 FOR UPDATE',
      [domain],
    )).rows[0];
    const activeRow = (await client.query(
      `SELECT ${RELEASE_COLUMNS} FROM agent_config_state s
       JOIN agent_config_releases r ON r.id = s.active_release_id WHERE s.domain_slug = $1`,
      [domain],
    )).rows[0];
    const instructions: string = draftRow ? draftRow.instructions : (activeRow ? activeRow.instructions : await currentSkillInstructions(domain));
    const revision: number | null = draftRow ? Number(draftRow.revision) : null;
    if (options.expectedRevision != null && revision !== options.expectedRevision) {
      await client.query('ROLLBACK');
      throw new DraftConflictError(await getDraft(domain));
    }
    if (!instructions.trim()) {
      await client.query('ROLLBACK');
      throw new Error('The draft has no instructions to publish.');
    }
    if (activeRow && activeRow.instructions === instructions) {
      // V1 knowledge: unchanged instructions still publish when the draft knowledge changed.
      if (!(await (await import('@/app/lib/v1-knowledge')).draftKnowledgeChanged(client, domain))) {
        await client.query('COMMIT');
        return mapRelease(activeRow);
      }
    }
    const next = Number((await client.query(
      'SELECT COALESCE(MAX(version), 0) + 1 AS v FROM agent_config_releases WHERE domain_slug = $1',
      [domain],
    )).rows[0].v);
    const inserted = (await client.query(
      `INSERT INTO agent_config_releases (domain_slug, version, instructions, draft_revision, idempotency_key, published_by, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [domain, next, instructions, revision, options.idempotencyKey ?? null, userId, options.note ?? null],
    )).rows[0];
    await client.query(
      `INSERT INTO agent_config_state (domain_slug, active_release_id, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (domain_slug) DO UPDATE SET active_release_id = EXCLUDED.active_release_id, updated_at = NOW()`,
      [domain, inserted.id],
    );
    await client.query(
      `INSERT INTO agent_config_release_events (domain_slug, release_id, action, actor_id) VALUES ($1, $2, 'publish', $3)`,
      [domain, inserted.id, userId],
    );
    // V1 knowledge: the release takes the draft knowledge revision. No-op while off.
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
export async function rollbackTo(domain: string, releaseId: string, userId: string | null): Promise<Release | null> {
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
    await client.query(
      `INSERT INTO agent_config_release_events (domain_slug, release_id, action, actor_id) VALUES ($1, $2, 'rollback', $3)`,
      [domain, releaseId, userId],
    );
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

/**
 * Instructions that replace the skill content for this answer, or null to keep
 * today's behavior. Records the release id in the request context.
 */
export async function resolveReleaseInstructions(domain: string): Promise<string | null> {
  if (!isReleasesEnabled()) return null;
  const context = runtime.getStore();
  if (context && typeof context.previewInstructions === 'string') return context.previewInstructions;
  try {
    const release = await cachedActiveRelease(domain);
    if (!release) return null;
    if (context) context.releaseId = release.id;
    return release.instructions;
  } catch (error) {
    console.error('[v1-releases] Could not read the active release of "%s":', domain, error);
    return null;
  }
}

/** Stores the release that produced an assistant message. Best effort. */
export async function recordMessageRelease(conversationId: string, releaseId: string | null): Promise<void> {
  if (!isReleasesEnabled() || !releaseId) return;
  try {
    await pool.query(
      `UPDATE chat_messages SET release_id = $2
       WHERE id = (SELECT id FROM chat_messages WHERE conversation_id = $1 AND role = 'assistant' ORDER BY created_at DESC LIMIT 1)`,
      [conversationId, releaseId],
    );
  } catch (error) {
    console.error('[v1-releases] Could not record the release of a message:', error);
  }
}

/** True when the system skill file of this domain must not overwrite the database. */
export async function isManagedDomain(domain: string | null | undefined): Promise<boolean> {
  if (!isReleasesEnabled() || !domain) return false;
  try {
    return (await getActiveRelease(domain)) !== null;
  } catch (error) {
    console.error('[v1-releases] Could not check whether "%s" is managed:', domain, error);
    return false;
  }
}

/**
 * Imports the domain's current skill text as release 1 and marks the domain
 * managed (decision D5). Idempotent: if the domain already has an active
 * release, returns it unchanged; if it has prior releases from an earlier
 * migration, reactivates the latest release.
 */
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
