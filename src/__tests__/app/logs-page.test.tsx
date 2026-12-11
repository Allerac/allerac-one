/** @jest-environment node */
import LogsPage from '@/app/logs/page';
import { requireAdmin } from '@/app/lib/domain-access';

jest.mock('@/app/lib/domain-access', () => ({ requireAdmin: jest.fn() }));
jest.mock('@/app/services/llm/models', () => ({ MODELS: [{ id: 'm1' }] }));
jest.mock('@/app/services/chat/chat-tool-registry', () => ({ PUBLIC_DOMAINS: [] }));
jest.mock('@/modules/registry', () => ({ filterEnabledDomainSlugs: () => [] }));
jest.mock('@/app/logs/LogsClient', () => ({ __esModule: true, default: () => null }));

const saved = process.env.ALLERAC_UNITS_VIEW_ENABLED;
afterEach(() => {
  if (saved === undefined) delete process.env.ALLERAC_UNITS_VIEW_ENABLED;
  else process.env.ALLERAC_UNITS_VIEW_ENABLED = saved;
});

async function showUnitsTab(): Promise<unknown> {
  jest.mocked(requireAdmin).mockResolvedValue({ id: 'admin-1', is_admin: true } as never);
  const element = await LogsPage();
  return (element as { props: Record<string, unknown> }).props.showUnitsTab;
}

describe('/logs page: showUnitsTab', () => {
  it('is off unless ALLERAC_UNITS_VIEW_ENABLED is exactly "true"', async () => {
    delete process.env.ALLERAC_UNITS_VIEW_ENABLED;
    expect(await showUnitsTab()).toBe(false);
    for (const v of ['', 'false', 'TRUE', '1', 'yes']) {
      process.env.ALLERAC_UNITS_VIEW_ENABLED = v;
      expect(await showUnitsTab()).toBe(false);
    }
  });

  it('is on when the flag is "true"', async () => {
    process.env.ALLERAC_UNITS_VIEW_ENABLED = 'true';
    expect(await showUnitsTab()).toBe(true);
  });

  it('keeps the admin requirement: a non-admin never gets the page', async () => {
    process.env.ALLERAC_UNITS_VIEW_ENABLED = 'true';
    jest.mocked(requireAdmin).mockRejectedValue(new Error('NEXT_REDIRECT'));
    await expect(LogsPage()).rejects.toThrow('NEXT_REDIRECT');
  });
});
