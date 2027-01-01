/** @jest-environment node */
/**
 * V1 S5: draft, publish, rollback (decision D5), behind ALLERAC_V1_RELEASES_ENABLED.
 * Runs against the throwaway local PostgreSQL when V1_TEST_DATABASE_URL is set;
 * otherwise only the flag and flag-off checks run.
 */
import {
  DraftConflictError,
  getActiveRelease,
  getDraft,
  isManagedDomain,
  isReleasesEnabled,
  listReleases,
  publishDraft,
  resolveReleaseInstructions,
  rollbackTo,
  runWithReleaseContext,
  saveDraft,
  invalidateActiveReleaseCache,
} from '@/app/lib/v1-releases';

const dbUrl = process.env.V1_TEST_DATABASE_URL;
const original = process.env.ALLERAC_V1_RELEASES_ENABLED;
const DOMAIN = 'openworld';

afterEach(() => {
  if (original === undefined) delete process.env.ALLERAC_V1_RELEASES_ENABLED;
  else process.env.ALLERAC_V1_RELEASES_ENABLED = original;
});

describe('releases flag', () => {
  it('is off unless exactly "true"', () => {
    expect(isReleasesEnabled({})).toBe(false);
    expect(isReleasesEnabled({ ALLERAC_V1_RELEASES_ENABLED: '1' })).toBe(false);
    expect(isReleasesEnabled({ ALLERAC_V1_RELEASES_ENABLED: 'true' })).toBe(true);
  });

  it('keeps skill content and unmanaged domains while off', async () => {
    delete process.env.ALLERAC_V1_RELEASES_ENABLED;
    expect(await resolveReleaseInstructions(DOMAIN)).toBeNull();
    expect(await isManagedDomain(DOMAIN)).toBe(false);
  });
});

const describeDb = dbUrl ? describe : describe.skip;

describeDb('draft, publish, rollback on the local database', () => {
  let pool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>; end: () => Promise<void> };

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    pool = (await import('@/app/clients/db')).default as never;
  });

  beforeEach(async () => {
    process.env.ALLERAC_V1_RELEASES_ENABLED = 'true';
    invalidateActiveReleaseCache();
    await pool.query('DELETE FROM agent_config_release_events WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('DELETE FROM agent_config_state WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('DELETE FROM agent_config_releases WHERE domain_slug = $1', [DOMAIN]);
    await pool.query('DELETE FROM agent_config_drafts WHERE domain_slug = $1', [DOMAIN]);
  });

  afterAll(async () => { await pool.end(); });

  it('saves drafts with revisions and rejects an outdated save', async () => {
    const first = await saveDraft(DOMAIN, 'Draft one', 0, null);
    expect(first.revision).toBe(1);
    const second = await saveDraft(DOMAIN, 'Draft two', 1, null);
    expect(second.revision).toBe(2);
    await expect(saveDraft(DOMAIN, 'Stale', 1, null)).rejects.toBeInstanceOf(DraftConflictError);
    expect((await getDraft(DOMAIN)).instructions).toBe('Draft two');
  });

  it('publishes immutable versions, is idempotent, and answers with the active release', async () => {
    await saveDraft(DOMAIN, 'Published one', 0, null);
    const r1 = await publishDraft(DOMAIN, null, { idempotencyKey: 'k1' });
    expect(r1.version).toBe(1);
    const retry = await publishDraft(DOMAIN, null, { idempotencyKey: 'k1' });
    expect(retry.id).toBe(r1.id);
    const same = await publishDraft(DOMAIN, null, {});
    expect(same.id).toBe(r1.id);

    const d = await getDraft(DOMAIN);
    await saveDraft(DOMAIN, 'Published two', d.revision, null);
    const r2 = await publishDraft(DOMAIN, null, { idempotencyKey: 'k2' });
    expect(r2.version).toBe(2);

    invalidateActiveReleaseCache();
    expect(await runWithReleaseContext({ releaseId: null }, () => resolveReleaseInstructions(DOMAIN))).toBe('Published two');
    expect(await isManagedDomain(DOMAIN)).toBe(true);

    const back = await rollbackTo(DOMAIN, r1.id, null);
    expect(back?.active).toBe(true);
    invalidateActiveReleaseCache();
    expect((await getActiveRelease(DOMAIN))?.instructions).toBe('Published one');
    const history = await listReleases(DOMAIN);
    expect(history.map((r) => r.version)).toEqual([2, 1]);
    expect(await rollbackTo(DOMAIN, '00000000-0000-0000-0000-000000000000', null)).toBeNull();
  });

  it('uses preview instructions instead of the active release', async () => {
    await saveDraft(DOMAIN, 'Live text', 0, null);
    await publishDraft(DOMAIN, null, {});
    const text = await runWithReleaseContext({ previewInstructions: 'Preview text', releaseId: null }, () => resolveReleaseInstructions(DOMAIN));
    expect(text).toBe('Preview text');
  });

  it('rejects publishing an outdated draft revision', async () => {
    await saveDraft(DOMAIN, 'A', 0, null);
    await expect(publishDraft(DOMAIN, null, { expectedRevision: 5 })).rejects.toBeInstanceOf(DraftConflictError);
  });
});
