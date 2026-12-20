/** @jest-environment node */
/**
 * V1 S8: System apps (Spend, Models, Integrations, Allerac API, Server monitor,
 * System) behind ALLERAC_V1_SYSTEM_APPS_ENABLED. Database checks run against
 * the throwaway local PostgreSQL when V1_TEST_DATABASE_URL is set.
 */
import fs from 'fs';
import path from 'path';
import { V1_SYSTEM_APPS, systemAppHref } from '@/app/lib/v1-apps';
import { isSystemAppsEnabled } from '@/app/lib/v1-system-apps';

const dbUrl = process.env.V1_TEST_DATABASE_URL;
const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

describe('system apps flag and desktop wiring', () => {
  it('is off unless exactly "true"', () => {
    expect(isSystemAppsEnabled({})).toBe(false);
    expect(isSystemAppsEnabled({ ALLERAC_V1_SYSTEM_APPS_ENABLED: '1' })).toBe(false);
    expect(isSystemAppsEnabled({ ALLERAC_V1_SYSTEM_APPS_ENABLED: 'true' })).toBe(true);
  });

  it('keeps S1 fallback hrefs while off and opens dedicated pages while on', () => {
    const byId = Object.fromEntries(V1_SYSTEM_APPS.map((a) => [a.id, a]));
    expect(systemAppHref(byId['spend'], false)).toBe('/logs');
    expect(systemAppHref(byId['spend'], true)).toBe('/spend');
    expect(systemAppHref(byId['models'], true)).toBe('/models');
    expect(systemAppHref(byId['integrations'], true)).toBe('/integrations');
    expect(systemAppHref(byId['allerac-api'], true)).toBe('/allerac-api');
    expect(systemAppHref(byId['server-monitor'], true)).toBe('/logs');
    expect(systemAppHref(byId['system'], true)).toBe('/system');
  });

  it('guards every new system app page behind both UI and system-apps flags', () => {
    for (const file of [
      'src/app/spend/page.tsx',
      'src/app/models/page.tsx',
      'src/app/integrations/page.tsx',
      'src/app/allerac-api/page.tsx',
      'src/app/system/page.tsx',
    ]) {
      const src = read(file);
      expect(src).toContain('if (!isV1UiEnabled() || !isSystemAppsEnabled()) notFound();');
      expect(src).toContain('await requireAdmin()');
    }
  });

  it('keeps System backups (SystemTab) and Monitor logs (LogsClient) intact', () => {
    expect(read('src/app/components/v1/V1SystemApp.tsx')).toContain('<SystemTab');
    expect(read('src/app/logs/page.tsx')).toContain('<LogsClient');
  });
});

const describeDb = dbUrl ? describe : describe.skip;

describeDb('system apps on the local database', () => {
  type P = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, string>> }>; end: () => Promise<void> };
  let pool: P;
  let lib: typeof import('@/app/lib/v1-system-apps');
  let user: string;

  const cleanup = async () => {
    await pool.query("DELETE FROM spend_reconciliation_adjustments WHERE note = 's8-test'");
    await pool.query("DELETE FROM v1_server_integrations WHERE provider = 'spotify'");
    await pool.query("DELETE FROM domain_rate_limit_settings WHERE domain_slug = 'openworld'");
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    pool = (await import('@/app/clients/db')).default as never;
    lib = await import('@/app/lib/v1-system-apps');
    user = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
  });

  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  beforeEach(async () => {
    await cleanup();
  });

  it('sets agent monthly budget, records separate reconciliation adjustments and exports CSV', async () => {
    await lib.setAgentMonthlyBudget('openworld', 42.5);
    const adj = await lib.addReconciliationAdjustment({
      periodMonth: '2026-12',
      provider: 'anthropic',
      recordedUsd: 10,
      billedUsd: 11.25,
      note: 's8-test',
      userId: user,
    });
    expect(adj.adjustmentUsd).toBe(1.25);

    const summary = await lib.getSpendSummary({ month: '2026-12' });
    const ow = summary.agents.find((a) => a.domainSlug === 'openworld');
    expect(ow?.budgetUsd).toBe(42.5);
    expect(summary.reconciliation.some((r) => r.id === adj.id && r.adjustmentUsd === 1.25)).toBe(true);

    const exported = await lib.exportSpendCsv('2026-12');
    expect(exported.filename).toBe('allerac-spend-2026-12.csv');
    expect(exported.csv.split('\n')[0]).toContain('estimated_cost_usd');
  });

  it('keeps optional integrations off by default and toggles them per server', async () => {
    const before = await lib.getIntegrationsOverview();
    expect(before.find((i) => i.id === 'spotify')?.enabled).toBe(false);
    expect(before.find((i) => i.id === 'web_search')?.enabled).toBe(true);

    expect(await lib.setOptionalIntegrationEnabled('spotify', true, user)).toBe(true);
    expect(await lib.setOptionalIntegrationEnabled('web_search', false, user)).toBe(false);

    const after = await lib.getIntegrationsOverview();
    expect(after.find((i) => i.id === 'spotify')?.enabled).toBe(true);
  });

  it('loads System overview with admins and 30-day retention', async () => {
    const sys = await lib.getSystemOverview();
    expect(sys.retentionDays).toBe(30);
    expect(sys.admins.length).toBeGreaterThan(0);
  });
});
