import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import V1Desktop from '@/app/components/v1/V1Desktop';
import V1Taskbar from '@/app/components/v1/V1Taskbar';
import V1NewUnit from '@/app/components/v1/V1NewUnit';
import type { V1DesktopData } from '@/app/lib/v1-desktop';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));

const desktopData = (extra: Partial<V1DesktopData> = {}): V1DesktopData => ({
  server: 'edinburgh',
  snapshotAt: '2026-12-26T12:00:00Z',
  snapshotAgeMs: 2 * 60_000,
  inventory: { available: true, droppedUnits: 0 },
  agents: [],
  main: null,
  last24hUsd: 0,
  alerts: [],
  ...extra,
});

describe('V1 desktop and Start menu New unit entry points', () => {
  let openSpy: jest.SpyInstance;
  beforeEach(() => {
    openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);
  });
  afterEach(() => openSpy.mockRestore());

  it('hides New unit on desktop and Start menu when newUnitEnabled is false', () => {
    render(<V1Desktop data={desktopData({ newUnitEnabled: false })} />);
    expect(screen.queryByTestId('v1-app-new-unit')).toBeNull();

    render(<V1Taskbar data={desktopData({ newUnitEnabled: false })} onLogout={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Start/ }));
    expect(screen.getByTestId('v1-start-menu')).not.toHaveTextContent('New unit');
  });

  it('shows New unit on desktop and Start menu when newUnitEnabled is true and opens /new-unit', () => {
    render(<V1Desktop data={desktopData({ newUnitEnabled: true })} />);
    const icon = screen.getByTestId('v1-app-new-unit');
    expect(icon).toHaveTextContent('New unit');
    fireEvent.click(icon);
    expect(openSpy).toHaveBeenLastCalledWith('/new-unit', '_blank', 'noopener');

    render(<V1Taskbar data={desktopData({ newUnitEnabled: true })} onLogout={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Start/ }));
    const menu = screen.getByTestId('v1-start-menu');
    expect(menu).toHaveTextContent('New unit');
    fireEvent.click(screen.getAllByText('New unit')[1]);
    expect(openSpy).toHaveBeenLastCalledWith('/new-unit', '_blank', 'noopener');
  });
});

describe('V1NewUnit 4-section flow', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  const renderApp = (overrides: Partial<React.ComponentProps<typeof V1NewUnit>> = {}) =>
    render(
      <V1NewUnit
        serverName="edinburgh"
        snapshotAvailable={true}
        snapshotAgeLabel="2 min ago"
        existingSlugs={['openworld', 'academy']}
        existingHostnames={['openworld.allerac.ai', 'academy.allerac.ai']}
        usedPorts={[8081, 8082]}
        defaultDomain="allerac.ai"
        {...overrides}
      />,
    );

  it('validates details, generates .v1-pre commands, detects online, and unlocks handoff', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          status: 'online',
          httpStatus: 200,
          latencyMs: 48,
          checkedUrl: 'https://website.allerac.ai/api/v1/version',
          checkedAt: '2026-12-26T12:15:00Z',
          inInventorySnapshot: false,
          snapshotAgeLabel: '2 min ago',
        },
      }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    renderApp();

    expect(screen.getByTestId('v1-app-new-unit-page')).toBeInTheDocument();
    expect(screen.getByLabelText('Suggested local port')).toHaveValue('8083');

    // Reserved allerac prefix shows inline error
    const slugInput = screen.getByLabelText('Unit slug');
    fireEvent.change(slugInput, { target: { value: 'allerac2' } });
    expect(screen.getByText('"allerac" names are reserved for the primary Unit.')).toBeInTheDocument();

    // Valid slug auto-fills hostname
    fireEvent.change(slugInput, { target: { value: 'website' } });
    expect(screen.getByLabelText('Hostname')).toHaveValue('website.allerac.ai');

    // Port already in snapshot warns without blocking
    fireEvent.change(screen.getByLabelText('Suggested local port'), { target: { value: '8081' } });
    expect(screen.getByText(/Port 8081 is already listed in the inventory snapshot/)).toBeInTheDocument();

    // Switch back to free port and generate commands
    fireEvent.change(screen.getByLabelText('Suggested local port'), { target: { value: '8083' } });
    fireEvent.change(screen.getByLabelText('Profile'), { target: { value: 'alleracweb' } });
    fireEvent.click(screen.getByTestId('v1-new-unit-generate'));

    const hostPre = screen.getByTestId('v1-new-unit-host-pre');
    expect(hostPre).toHaveClass('v1-pre');
    expect(hostPre).not.toHaveClass('v1-log-box');
    expect(hostPre).toHaveTextContent(
      'scripts/units/new-unit.sh website --profile alleracweb --hostname website.allerac.ai --port-offset 3 --with-ollama --dry-run',
    );
    expect(screen.getByTestId('v1-new-unit-cloudflare-pre')).toHaveTextContent('http://localhost:8083');

    // Detect unit
    fireEvent.click(screen.getByTestId('v1-new-unit-detect-btn'));
    await waitFor(() => {
      expect(screen.getByText('Online / Verified')).toBeInTheDocument();
    });
    expect(screen.getByTestId('v1-new-unit-detect-status')).toHaveTextContent('HTTP 200 · 48 ms');
    expect(screen.getByTestId('v1-new-unit-inventory-note')).toHaveTextContent(
      'Not in the inventory snapshot yet',
    );

    // Handoff unlocked
    expect(screen.getByText('Open agent page')).toHaveAttribute('href', '/agents/website');
    expect(screen.getByText('Open Publish on the Unit ↗')).toHaveAttribute(
      'href',
      'https://website.allerac.ai/agents/website/publish',
    );
    expect(screen.getByText('Open Publish in Allerac One')).toHaveAttribute(
      'href',
      '/agents/website/publish',
    );

    // Reset works cleanly
    fireEvent.click(screen.getByTestId('v1-new-unit-reset'));
    expect(screen.getByLabelText('Unit slug')).toHaveValue('');
    expect(screen.getByLabelText('Suggested local port')).toHaveValue('8083');
  });

  it('allows manual handoff unlock via Continue anyway when unit is unreachable', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          status: 'timeout',
          httpStatus: null,
          latencyMs: 8001,
          checkedUrl: 'https://demo.allerac.ai/api/v1/version',
          checkedAt: '2026-12-26T12:15:00Z',
          inInventorySnapshot: false,
          snapshotAgeLabel: null,
        },
      }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    renderApp({ serverName: 'glasgow', snapshotAvailable: false, snapshotAgeLabel: null });
    expect(screen.getByText('A. Start the Unit on glasgow')).toBeInTheDocument();
    expect(screen.getByText(/run them yourself on glasgow\./)).toBeInTheDocument();
    expect(screen.getByText(/Inventory snapshot is unavailable/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Unit slug'), { target: { value: 'demo' } });
    fireEvent.click(screen.getByTestId('v1-new-unit-generate'));
    fireEvent.click(screen.getByTestId('v1-new-unit-detect-btn'));

    await waitFor(() => {
      expect(screen.getByText('Timeout')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('v1-new-unit-continue-anyway'));
    expect(screen.getByText('Open agent page')).toHaveAttribute('href', '/agents/demo');
  });
});
