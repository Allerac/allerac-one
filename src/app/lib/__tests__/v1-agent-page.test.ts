/** @jest-environment node */

import pool from '@/app/clients/db';
import {
  createAgentPublicApiKey,
  getAgentPause,
  isAgentPauseEnabled,
  listAgentPublicApiKeys,
  loadAgentConfigData,
  loadAgentHeaderData,
  loadAgentOverviewData,
  loadAgentPublishData,
  resolveDomainSkillId,
  revokeAgentPublicApiKey,
  setAgentPause,
} from '@/app/lib/v1-agent-page';
import {
  filterToolsByReleasePolicy,
  formatReleaseRulesBlock,
  getActiveRelease,
  getDraft,
  publishDraft,
  resolveReleaseRuntime,
  rollbackTo,
  saveDraft,
  unmanageDomain,
} from '@/app/lib/v1-releases';
import { assertDomainAccess } from '@/app/lib/auth-session';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { GET as getPause, PUT as putPause } from '@/app/api/v1/manage/agents/[domain]/pause/route';
import { POST as postPublishCheck } from '@/app/api/v1/manage/agents/[domain]/publish-check/route';
import { GET as getConfig } from '@/app/api/v1/manage/agents/[domain]/config/route';
import { GET as getKeys, POST as postKey } from '@/app/api/v1/manage/agents/[domain]/keys/route';
import { GET as getMonitorMetrics } from '@/app/api/v1/monitor/metrics/route';

describe('V1 agent page flags off & pure runtime helpers', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.ALLERAC_V1_UI_ENABLED;
    delete process.env.ALLERAC_V1_RELEASES_ENABLED;
    delete process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  test('pause is disabled when flags are off', () => {
    expect(isAgentPauseEnabled({})).toBe(false);
    expect(isAgentPauseEnabled({ ALLERAC_V1_RELEASES_ENABLED: '1' })).toBe(false);
    expect(isAgentPauseEnabled({ ALLERAC_V1_RELEASES_ENABLED: 'true' })).toBe(true);
    expect(isAgentPauseEnabled({ ALLERAC_V1_BUDGET_FALLBACK_ENABLED: 'true' })).toBe(true);
  });

  test('agent page management endpoints return 404 when flags are off', async () => {
    const ctx = { params: Promise.resolve({ domain: 'alleracweb' }) };
    expect((await getPause(new Request('http://localhost/x'), ctx)).status).toBe(404);
    expect((await putPause(new Request('http://localhost/x', { method: 'PUT', body: JSON.stringify({ paused: true }) }), ctx)).status).toBe(404);
    expect((await postPublishCheck(new Request('http://localhost/x', { method: 'POST' }), ctx)).status).toBe(404);
    expect((await getConfig(new Request('http://localhost/x'), ctx)).status).toBe(404);
    expect((await getKeys(new Request('http://localhost/x'), ctx)).status).toBe(404);
    expect((await postKey(new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ name: 'k' }) }), ctx)).status).toBe(404);
    expect((await getMonitorMetrics(new Request('http://localhost/api/v1/monitor/metrics?domain=alleracweb'))).status).toBe(404);
  });

  test('formatReleaseRulesBlock and filterToolsByReleasePolicy enforce configured rules & tools', () => {
    const block = formatReleaseRulesBlock({
      language: 'English',
      forbiddenTopics: 'competitors',
      dontKnowMessage: 'I do not know.',
      ragOnly: true,
      piinoProtection: false,
    });
    expect(block).toContain('Always reply in English');
    expect(block).toContain('competitors');
    expect(block).toContain('Answer ONLY using the provided knowledge base');
    expect(block).toContain('I do not know.');

    const tools = [
      { function: { name: 'get_current_datetime' } },
      { function: { name: 'web_search' } },
    ];
    expect(filterToolsByReleasePolicy(tools, {})).toHaveLength(2);
    expect(filterToolsByReleasePolicy(tools, { get_current_datetime: true, web_search: false })).toEqual([
      { function: { name: 'get_current_datetime' } },
    ]);
  });
});

const DB_URL = process.env.V1_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb('V1 agent page DB integration (throwaway PostgreSQL)', () => {
  const domain = 'alleracweb';
  let adminUserId: string;
  let createdKeyId: string | null = null;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    process.env.ALLERAC_V1_RELEASES_ENABLED = 'true';
    const u = await pool.query('SELECT id FROM users WHERE is_admin = TRUE ORDER BY created_at ASC LIMIT 1');
    adminUserId = String(u.rows[0].id);
    await pool.query('DELETE FROM agent_pause_state WHERE domain_slug = $1', [domain]);
  });

  afterAll(async () => {
    process.env = { ...savedEnv };
    if (createdKeyId) {
      await pool.query('DELETE FROM control_api_keys WHERE id = $1', [createdKeyId]);
    }
    await pool.query('DELETE FROM agent_pause_state WHERE domain_slug = $1', [domain]);
    await unmanageDomain(domain, adminUserId).catch(() => {});
    await pool.end();
  });

  test('pause state round-trips and surfaces an alert in Overview', async () => {
    const initial = await getAgentPause(domain);
    expect(initial.paused).toBe(false);

    const paused = await setAgentPause(domain, true, 'Offline for maintenance', adminUserId);
    expect(paused.paused).toBe(true);
    expect(paused.customMessage).toBe('Offline for maintenance');

    const overview = await loadAgentOverviewData(domain);
    expect(overview.pause.paused).toBe(true);
    expect(overview.alerts.some((a) => a.toLowerCase().includes('paused'))).toBe(true);

    const resumed = await setAgentPause(domain, false, null, adminUserId);
    expect(resumed.paused).toBe(false);
  });

  test('resolveDomainSkillId finds alleracweb skill for both "alleracweb" and "allerac-web"', async () => {
    const direct = await resolveDomainSkillId('alleracweb');
    const hyphenated = await resolveDomainSkillId('allerac-web');
    expect(direct.skillId).toBeTruthy();
    expect(hyphenated.skillId).toBe(direct.skillId);
    expect(hyphenated.domainSlug).toBe('alleracweb');
  });

  test('Publish API keys exclude control-plane & admin keys and mint domain-scoped non-admin keys', async () => {
    const cpRows = (await pool.query(
      `SELECT id FROM control_api_keys WHERE principal_id IS NOT NULL LIMIT 1`,
    )).rows;
    const before = await listAgentPublicApiKeys(domain);
    if (cpRows[0]) {
      const cpId = String(cpRows[0].id);
      expect(before.some((k) => k.id === cpId)).toBe(false);
      // Attempting to revoke a control-plane key via the agent Publish endpoint must fail (false).
      expect(await revokeAgentPublicApiKey(domain, cpId)).toBe(false);
    }

    const created = await createAgentPublicApiKey(domain, 'jest-alleracweb-widget');
    createdKeyId = created.apiKey.id;
    expect(created.apiKey.scopes).toEqual(['chat:read', 'chat:write']);

    const listed = await listAgentPublicApiKeys(domain);
    expect(listed.some((k) => k.id === created.apiKey.id)).toBe(true);

    // Validate bearer token: works for alleracweb, denied for openworld, and is NOT admin.
    const authed = await apiKeyService.validateBearerToken(created.secret, 'chat:write');
    expect(authed).toBeTruthy();
    expect(authed!.is_admin).toBe(false);
    await expect(assertDomainAccess(authed!, 'alleracweb')).resolves.toBeUndefined();
    await expect(assertDomainAccess(authed!, 'openworld')).rejects.toThrow();

    expect(await revokeAgentPublicApiKey(domain, created.apiKey.id)).toBe(true);
  });

  test('Decision 6: tools, rules, and model are versioned in draft -> publish -> rollback and resolved at runtime', async () => {
    const d0 = await getDraft(domain);
    const d1 = await saveDraft(domain, 'Release v1 instructions', d0.revision, adminUserId, {
      tools: { get_current_datetime: true },
      rules: { language: 'English', ragOnly: true, forbiddenTopics: 'politics', dontKnowMessage: 'Not in docs.' },
      model: { primaryModelId: 'llama3.2', temperature: 0.2, maxTokens: 1024 },
    });
    const rel1 = await publishDraft(domain, adminUserId, { expectedRevision: d1.revision });
    expect(rel1.tools.get_current_datetime).toBe(true);
    expect(rel1.rules.language).toBe('English');
    expect(rel1.rules.ragOnly).toBe(true);
    expect(rel1.model.primaryModelId).toBe('llama3.2');

    // Editing draft does NOT change the live release until published.
    const d2 = await saveDraft(domain, 'Release v2 instructions', d1.revision, adminUserId, {
      tools: { get_current_datetime: false },
      rules: { language: 'Portuguese', ragOnly: false },
      model: { primaryModelId: 'gpt-4o-mini', temperature: 0.5, maxTokens: 2048 },
    });
    const rtBeforePublish = await resolveReleaseRuntime(domain);
    expect(rtBeforePublish?.model.primaryModelId).toBe('llama3.2');
    expect(rtBeforePublish?.rules.language).toBe('English');

    // Publish v2, then roll back to v1 and confirm runtime returns to v1's model/rules/tools!
    const rel2 = await publishDraft(domain, adminUserId, { expectedRevision: d2.revision });
    expect(rel2.model.primaryModelId).toBe('gpt-4o-mini');
    const rtV2 = await resolveReleaseRuntime(domain);
    expect(rtV2?.model.primaryModelId).toBe('gpt-4o-mini');
    expect(rtV2?.rules.language).toBe('Portuguese');

    await rollbackTo(domain, rel1.id, adminUserId);
    const rtRolledBack = await resolveReleaseRuntime(domain);
    expect(rtRolledBack?.model.primaryModelId).toBe('llama3.2');
    expect(rtRolledBack?.rules.language).toBe('English');
    expect(rtRolledBack?.tools.get_current_datetime).toBe(true);

    const active = await getActiveRelease(domain);
    expect(active?.id).toBe(rel1.id);

    const cfg = await loadAgentConfigData(domain, adminUserId);
    expect(cfg.skillId).toBeTruthy();

    const header = await loadAgentHeaderData(domain, adminUserId);
    expect(header.unit).toBe(domain);

    const pub = await loadAgentPublishData(domain);
    expect(pub.domain).toBe(domain);
    expect(Array.isArray(pub.apiKeys)).toBe(true);
  });
});
