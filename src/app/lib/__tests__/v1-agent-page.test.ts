/** @jest-environment node */

import pool from '@/app/clients/db';
import {
  getAgentPause,
  isAgentPauseEnabled,
  loadAgentConfigData,
  loadAgentHeaderData,
  loadAgentOverviewData,
  loadAgentPublishData,
  saveAgentConfigData,
  setAgentPause,
} from '@/app/lib/v1-agent-page';
import { GET as getPause, PUT as putPause } from '@/app/api/v1/manage/agents/[domain]/pause/route';
import { POST as postPublishCheck } from '@/app/api/v1/manage/agents/[domain]/publish-check/route';
import { GET as getConfig } from '@/app/api/v1/manage/agents/[domain]/config/route';

describe('V1 agent page flags off', () => {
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
    const ctx = { params: Promise.resolve({ domain: 'allerac-web' }) };
    const r1 = await getPause(new Request('http://localhost/api/v1/manage/agents/allerac-web/pause'), ctx);
    expect(r1.status).toBe(404);
    const r2 = await putPause(new Request('http://localhost/api/v1/manage/agents/allerac-web/pause', { method: 'PUT', body: JSON.stringify({ paused: true }) }), ctx);
    expect(r2.status).toBe(404);
    const r3 = await postPublishCheck(new Request('http://localhost/api/v1/manage/agents/allerac-web/publish-check', { method: 'POST' }), ctx);
    expect(r3.status).toBe(404);
    const r4 = await getConfig(new Request('http://localhost/api/v1/manage/agents/allerac-web/config'), ctx);
    expect(r4.status).toBe(404);
  });
});

const DB_URL = process.env.V1_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb('V1 agent page DB integration (throwaway PostgreSQL)', () => {
  const domain = 'allerac-web';
  let adminUserId: string;

  beforeAll(async () => {
    const u = await pool.query('SELECT id FROM users ORDER BY created_at ASC LIMIT 1');
    adminUserId = String(u.rows[0].id);
    await pool.query('DELETE FROM agent_pause_state WHERE domain_slug = $1', [domain]);
    await pool.query('DELETE FROM agent_v1_config WHERE domain_slug = $1', [domain]);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM agent_pause_state WHERE domain_slug = $1', [domain]);
    await pool.query('DELETE FROM agent_v1_config WHERE domain_slug = $1', [domain]);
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

  test('tools and rules config round-trips via agent_v1_config', async () => {
    const before = await loadAgentConfigData(domain, adminUserId);
    const firstTool = before.toolCatalog[0].name;
    const saved = await saveAgentConfigData(domain, adminUserId, {
      tools: { [firstTool]: true },
      rules: {
        forbiddenTopics: 'competitors',
        language: 'en',
        ragOnly: true,
        dontKnowMessage: 'I do not know.',
      },
    });
    expect(saved.tools[firstTool]).toBe(true);
    expect(saved.rules.forbiddenTopics).toBe('competitors');
    expect(saved.rules.ragOnly).toBe(true);

    const loaded = await loadAgentConfigData(domain, adminUserId);
    expect(loaded.rules.dontKnowMessage).toBe('I do not know.');
    expect(loaded.toolCatalog.length).toBeGreaterThan(0);
  });

  test('header and publish data load cleanly for allerac-web', async () => {
    const header = await loadAgentHeaderData(domain, adminUserId);
    expect(header.unit).toBe(domain);
    expect(typeof header.monthUsd).toBe('number');

    const pub = await loadAgentPublishData(domain, adminUserId);
    expect(pub.domain).toBe(domain);
    expect(Array.isArray(pub.apiKeys)).toBe(true);
  });
});
