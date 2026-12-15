import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import UnitsTab, { formatAge, formatUsd, formatVersion, REFRESH_MS, spendTotals } from '@/app/logs/UnitsTab';
import LogsClient from '@/app/logs/LogsClient';
import fixture from '../fixtures/units-inventory-edinburgh.json';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/app/logs/MetricsTab', () => ({ __esModule: true, default: () => null }));
jest.mock('@/app/logs/BotsTab', () => ({ __esModule: true, default: () => null }));
jest.mock('@/app/components/system/BenchmarkPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('@/app/components/agents/AgentRunsTab', () => ({ __esModule: true, default: () => null }));

type Json = Record<string, unknown>;

/** The API shape of #146, built from the collector fixture. */
function apiData(overrides: Json = {}): Json {
  const units = (fixture.units as Json[]).map((u) => {
    const containers = u.containers as Array<{ service: string; state: string; health: string | null }>;
    const probe = u.probe as { reachable: boolean; release: string | null; commit: string | null; builtAt: string | null };
    return {
      name: u.name, role: u.role, profile: u.profile, appPort: u.appPort, hostname: u.hostname,
      branch: u.branch, commit: u.commit, status: u.status,
      version: { release: probe.release, commit: probe.commit, builtAt: probe.builtAt },
      reachability: probe.reachable ? 'online' : 'offline',
      containers: {
        running: containers.filter((c) => c.state === 'running').length,
        total: containers.length,
        unhealthy: containers.filter((c) => c.health === 'unhealthy').length,
        items: containers,
      },
      lastBackup: u.lastBackup,
      spend: null,
    };
  });
  return {
    server: 'edinburgh',
    generatedAt: '2026-12-11T22:40:00Z',
    snapshotAt: '2026-12-11T22:35:00Z',
    snapshotAgeMs: 5 * 60 * 1000,
    inventory: { available: true, droppedUnits: 0 },
    units: [units[0], units[1], units[3], units[2]],
    ...overrides,
  };
}

function respond(status: number, body: unknown = {}) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response);
}

const fetchMock = jest.fn();
beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe('UnitsTab', () => {
  it('renders the header, the snapshot age and one row per unit with status, health, version, branch and backup', async () => {
    const data = apiData();
    const units = data.units as Json[];
    units[1] = { ...units[1], status: 'degraded', containers: { running: 5, total: 7, unhealthy: 1, items: [] } };
    units[2] = { ...units[2], status: 'stopped', reachability: 'offline', version: { release: null, commit: null, builtAt: null } };
    units[3] = { ...units[3], status: 'unknown', containers: null, lastBackup: null };
    fetchMock.mockReturnValue(respond(200, { data }));
    render(<UnitsTab />);

    expect(await screen.findByText('UNITS ON THIS SERVER · edinburgh')).toBeInTheDocument();
    expect(screen.getByTestId('units-snapshot-age')).toHaveTextContent('snapshot 5 min ago');
    expect(screen.getByTestId('units-snapshot-age')).toHaveAttribute('data-stale', 'false');
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/units', expect.objectContaining({ cache: 'no-store' }));

    const main = screen.getByTestId('unit-row-allerac');
    expect(within(main).getAllByText('main').length).toBeGreaterThan(0); // role (and branch)
    expect(within(main).getByText('personal')).toBeInTheDocument();
    expect(within(main).getByText('8080')).toBeInTheDocument();
    expect(screen.getByTestId('unit-status-allerac')).toHaveTextContent('running');
    expect(screen.getByTestId('unit-reach-allerac')).toHaveTextContent('online');
    expect(main).toHaveTextContent('17/19');
    // Real probe values: a full sha is shortened, "unreleased" kept.
    expect(main).toHaveTextContent('unreleased · 07f0176');
    expect(main).toHaveTextContent('main @ a09e89f');
    expect(main).toHaveTextContent('(pre-update)');

    const openworld = screen.getByTestId('unit-row-openworld');
    expect(openworld).toHaveTextContent('openworld.allerac.ai');
    expect(screen.getByTestId('unit-status-openworld')).toHaveTextContent('degraded');
    expect(openworld).toHaveTextContent('5/7');
    expect(openworld).toHaveTextContent('1 unhealthy');
    // The collector's literal "unknown" is not shown as a version.
    expect(openworld).toHaveTextContent('unreleased');
    expect(openworld).not.toHaveTextContent('unknown ·');
    expect(openworld).toHaveTextContent('none found');

    expect(screen.getByTestId('unit-status-web')).toHaveTextContent('stopped');
    expect(screen.getByTestId('unit-reach-web')).toHaveTextContent('offline');
    expect(screen.getByTestId('unit-row-web')).toHaveTextContent('—');

    expect(screen.getByTestId('unit-status-tutor')).toHaveTextContent('unknown');
    expect(screen.getByTestId('unit-row-tutor')).toHaveTextContent('—');

    // Order from the API is kept: main first, then by port.
    const names = screen.getAllByTestId(/^unit-row-/).map((r) => r.getAttribute('data-testid'));
    expect(names).toEqual(['unit-row-allerac', 'unit-row-openworld', 'unit-row-web', 'unit-row-tutor']);
  });

  it('shows hostnames as plain text, never as links', async () => {
    fetchMock.mockReturnValue(respond(200, { data: apiData() }));
    render(<UnitsTab />);
    await screen.findByTestId('unit-row-openworld');
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  it('expands a row to list its containers', async () => {
    fetchMock.mockReturnValue(respond(200, { data: apiData() }));
    render(<UnitsTab />);
    await screen.findByTestId('unit-row-openworld');
    expect(screen.queryByTestId('unit-containers-openworld')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'openworld containers' }));
    const panel = screen.getByTestId('unit-containers-openworld');
    expect(panel).toHaveTextContent('agent-worker');
    expect(panel).toHaveTextContent('migrations');
    expect(panel).toHaveTextContent('exited');
    expect(panel).toHaveTextContent('running · healthy');
    fireEvent.click(screen.getByRole('button', { name: 'openworld containers' }));
    expect(screen.queryByTestId('unit-containers-openworld')).not.toBeInTheDocument();
  });

  it('shows each unit\'s LLM spend, the total of all units and the providers of an expanded unit', async () => {
    const data = apiData();
    const units = data.units as Json[];
    units[0].spend = {
      last24hUsd: 0.035908, monthUsd: 1.25, monthRequests: 42,
      providers: [
        { provider: 'anthropic', monthUsd: 1.2, monthRequests: 30 },
        { provider: 'ollama', monthUsd: 0, monthRequests: 12 },
      ],
    };
    units[1].spend = { last24hUsd: 0, monthUsd: 0.266, monthRequests: 75, providers: [] };
    fetchMock.mockReturnValue(respond(200, { data }));
    render(<UnitsTab />);

    const total = await screen.findByTestId('units-spend-total');
    expect(total).toHaveTextContent('$1.52 this month');
    expect(total).toHaveTextContent('$0.0359 last 24 h');
    expect(total).toHaveTextContent('(2 of 4 units reporting)');

    expect(screen.getByTestId('unit-spend-allerac')).toHaveTextContent('$1.25 month');
    expect(screen.getByTestId('unit-spend-allerac')).toHaveTextContent('$0.0359 last 24 h');
    expect(screen.getByTestId('unit-spend-openworld')).toHaveTextContent('$0.2660 month');
    expect(screen.queryByTestId('unit-spend-web')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'allerac containers' }));
    const providers = screen.getByTestId('unit-spend-providers-allerac');
    expect(providers).toHaveTextContent('LLM spend this month (42 calls)');
    expect(providers).toHaveTextContent('anthropic $1.20 · 30');
    expect(providers).toHaveTextContent('ollama $0.00 · 12');
    fireEvent.click(screen.getByRole('button', { name: 'openworld containers' }));
    expect(screen.getByTestId('unit-spend-providers-openworld')).toHaveTextContent('none');
  });

  it('shows no spend total when no unit reports spend', async () => {
    fetchMock.mockReturnValue(respond(200, { data: apiData() }));
    render(<UnitsTab />);
    await screen.findByTestId('unit-row-allerac');
    expect(screen.queryByTestId('units-spend-total')).not.toBeInTheDocument();
    expect(screen.queryByTestId(/^unit-spend-/)).not.toBeInTheDocument();
  });

  it('says so when a row has no container data', async () => {
    const data = apiData();
    (data.units as Json[])[0].containers = null;
    fetchMock.mockReturnValue(respond(200, { data }));
    render(<UnitsTab />);
    await screen.findByTestId('unit-row-allerac');
    fireEvent.click(screen.getByRole('button', { name: 'allerac containers' }));
    expect(screen.getByTestId('unit-containers-allerac')).toHaveTextContent('No container data in the snapshot.');
  });

  it('warns when the snapshot is older than 15 minutes', async () => {
    fetchMock.mockReturnValue(respond(200, { data: apiData({ snapshotAgeMs: 16 * 60 * 1000 }) }));
    render(<UnitsTab />);
    const age = await screen.findByTestId('units-snapshot-age');
    expect(age).toHaveAttribute('data-stale', 'true');
    expect(age).toHaveTextContent('snapshot 16 min ago');
    expect(screen.getByText(/The snapshot is old/)).toBeInTheDocument();
  });

  it.each([
    ['not_found', /No units inventory found on this server\. Run scripts\/units\/units-inventory\.sh/],
    ['unreadable', /cannot be read by the app/],
    ['too_large', /larger than the app accepts/],
    ['invalid_json', /not valid JSON/],
    ['invalid_schema', /unsupported format/],
  ])('shows a notice and the main row when the inventory is unavailable (%s)', async (reason, text) => {
    const main = (apiData().units as Json[])[0];
    fetchMock.mockReturnValue(respond(200, { data: apiData({
      inventory: { available: false, reason }, snapshotAt: null, snapshotAgeMs: null, server: null,
      units: [{ ...main, status: 'unknown', reachability: 'unknown', containers: null, lastBackup: null, branch: null, commit: null }],
    }) }));
    render(<UnitsTab />);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByTestId('unit-row-allerac')).toBeInTheDocument();
    expect(screen.getByText('UNITS ON THIS SERVER')).toBeInTheDocument();
    expect(screen.getByTestId('units-snapshot-age')).toHaveTextContent('no snapshot');
    expect(screen.getAllByTestId(/^unit-row-/)).toHaveLength(1);
  });

  it('mentions entries the reader had to skip', async () => {
    fetchMock.mockReturnValue(respond(200, { data: apiData({ inventory: { available: true, droppedUnits: 2 } }) }));
    render(<UnitsTab />);
    expect(await screen.findByText(/2 entries in the inventory could not be read and were skipped/)).toBeInTheDocument();
  });

  it('shows "Units view is disabled" on a 404', async () => {
    fetchMock.mockReturnValue(respond(404, { error: { code: 'not_found' } }));
    render(<UnitsTab />);
    expect(await screen.findByText('Units view is disabled on this server.')).toBeInTheDocument();
    expect(screen.queryByTestId(/^unit-row-/)).not.toBeInTheDocument();
  });

  it('shows a retry message on a network error and recovers on retry', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    render(<UnitsTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the units (network down).');
    fetchMock.mockReturnValue(respond(200, { data: apiData() }));
    fireEvent.click(screen.getByRole('button', { name: /RETRY/ }));
    expect(await screen.findByTestId('unit-row-allerac')).toBeInTheDocument();
  });

  it('treats a server error and a malformed body as an error, not as data', async () => {
    fetchMock.mockReturnValueOnce(respond(500, {}));
    const { unmount } = render(<UnitsTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 500');
    unmount();
    fetchMock.mockReturnValueOnce(respond(200, { data: { units: 'nope' } }));
    render(<UnitsTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('unexpected response');
  });

  it('refreshes with the button and keeps the last data if a refresh fails', async () => {
    fetchMock.mockReturnValue(respond(200, { data: apiData() }));
    render(<UnitsTab />);
    await screen.findByTestId('unit-row-allerac');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /REFRESH/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fetchMock.mockRejectedValue(new Error('boom'));
    fireEvent.click(await screen.findByRole('button', { name: /REFRESH/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(await screen.findByTestId('unit-row-allerac')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  describe('auto refresh', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('refreshes every 30 s while the window is visible, and stops when the tab unmounts', async () => {
      fetchMock.mockReturnValue(respond(200, { data: apiData() }));
      const { unmount } = render(<UnitsTab />);
      await act(async () => { await Promise.resolve(); });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await act(async () => { jest.advanceTimersByTime(REFRESH_MS); });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await act(async () => { jest.advanceTimersByTime(REFRESH_MS); });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      unmount();
      await act(async () => { jest.advanceTimersByTime(REFRESH_MS * 3); });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('skips the refresh while the document is hidden', async () => {
      fetchMock.mockReturnValue(respond(200, { data: apiData() }));
      render(<UnitsTab />);
      await act(async () => { await Promise.resolve(); });
      const spy = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      await act(async () => { jest.advanceTimersByTime(REFRESH_MS); });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      spy.mockReturnValue('visible');
      await act(async () => { jest.advanceTimersByTime(REFRESH_MS); });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      spy.mockRestore();
    });

    it('ages the snapshot while waiting between refreshes', async () => {
      fetchMock.mockReturnValue(respond(200, { data: apiData({ snapshotAgeMs: 14 * 60 * 1000 }) }));
      render(<UnitsTab />);
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId('units-snapshot-age')).toHaveTextContent('snapshot 14 min ago');
      fetchMock.mockReturnValue(new Promise(() => undefined)); // the next refresh never answers
      await act(async () => { jest.advanceTimersByTime(REFRESH_MS * 3); });
      expect(screen.getByTestId('units-snapshot-age')).toHaveAttribute('data-stale', 'true');
    });
  });
});

describe('format helpers', () => {
  it('formats ages', () => {
    expect(formatAge(10_000)).toBe('just now');
    expect(formatAge(5 * 60_000)).toBe('5 min ago');
    expect(formatAge(3 * 3600_000)).toBe('3 h ago');
    expect(formatAge(72 * 3600_000)).toBe('3 d ago');
  });
  it('formats versions and treats unknown/null gracefully', () => {
    const v = (release: string | null, commit: string | null) => formatVersion({ version: { release, commit, builtAt: null } });
    expect(v('v1.2.3', 'abcdef0123456789abcdef0123456789abcdef01')).toBe('v1.2.3 · abcdef0');
    expect(v('unreleased', 'unknown')).toBe('unreleased');
    expect(v('unknown', 'f9066ab')).toBe('f9066ab');
    expect(v(null, null)).toBe('—');
  });
  it('formats USD: cents from a dollar up, four decimals below', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.0004)).toBe('<$0.001');
    expect(formatUsd(0.266)).toBe('$0.2660');
    expect(formatUsd(1.25)).toBe('$1.25');
    expect(formatUsd(1234.567)).toBe('$1234.57');
  });
  it('sums the spend of the units that report it', () => {
    const spend = (last24hUsd: number, monthUsd: number) => ({ spend: { last24hUsd, monthUsd, monthRequests: 1, providers: [] } });
    expect(spendTotals([spend(0.5, 2), { spend: null }, spend(0.25, 1)]))
      .toEqual({ last24hUsd: 0.75, monthUsd: 3, reporting: 2, total: 3 });
    expect(spendTotals([])).toEqual({ last24hUsd: 0, monthUsd: 0, reporting: 0, total: 0 });
  });
});

describe('LogsClient UNITS tab', () => {
  class FakeEventSource {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: (() => void) | null = null;
    close() {}
  }
  beforeEach(() => {
    (global as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
    Element.prototype.scrollIntoView = jest.fn();
  });
  const renderLogs = (props: { showUnitsTab?: boolean } = {}) =>
    render(<LogsClient userId="1" MODELS={[]} defaultModel="m" showBotsTab={false} {...props} />);

  it('has no UNITS tab by default and never calls the API', () => {
    renderLogs();
    expect(screen.queryByText(/UNITS/)).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('has no UNITS tab when showUnitsTab is false', () => {
    renderLogs({ showUnitsTab: false });
    expect(screen.queryByRole('button', { name: /UNITS/ })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the tab when enabled and loads the Units only after it is opened', async () => {
    fetchMock.mockReturnValue(respond(200, { data: apiData() }));
    renderLogs({ showUnitsTab: true });
    const tab = screen.getByRole('button', { name: /UNITS/ });
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(tab);
    expect(await screen.findByText('UNITS ON THIS SERVER · edinburgh')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
