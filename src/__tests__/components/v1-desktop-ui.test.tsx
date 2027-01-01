import { fireEvent, render, screen } from '@testing-library/react';
import V1Desktop from '@/app/components/v1/V1Desktop';
import V1Taskbar from '@/app/components/v1/V1Taskbar';
import type { V1DesktopData, V1Agent } from '@/app/lib/v1-desktop';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));

const agent = (name: string, extra: Partial<V1Agent> = {}): V1Agent => ({
  name, role: 'unit', profile: name, hostname: `${name}.allerac.ai`, status: 'running', reachable: true,
  monthUsd: null, last24hUsd: null, ...extra,
});

const data = (extra: Partial<V1DesktopData> = {}): V1DesktopData => ({
  server: 'edinburgh',
  snapshotAt: '2026-12-11T22:35:00Z',
  snapshotAgeMs: 5 * 60_000,
  inventory: { available: true, droppedUnits: 0 },
  agents: [agent('openworld', { monthUsd: 4, last24hUsd: 1 }), agent('web', { status: 'degraded', monthUsd: 2 })],
  main: null,
  last24hUsd: 1,
  alerts: [],
  ...extra,
});

let openSpy: jest.SpyInstance;
beforeEach(() => {
  openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);
});
afterEach(() => openSpy.mockRestore());

describe('V1 desktop', () => {
  it('shows agent icons with status badge and spend bar, plus the six system apps, and no domain icons', () => {
    render(<V1Desktop data={data()} />);
    expect(screen.getByTestId('v1-agent-openworld')).toBeInTheDocument();
    expect(screen.getByTestId('v1-agent-badge-openworld')).toHaveAttribute('data-badge', 'running');
    expect(screen.getByTestId('v1-agent-badge-web')).toHaveAttribute('data-badge', 'degraded');
    expect(screen.getByTestId('v1-agent-spend-openworld')).toHaveAttribute('title', 'Month spend: $4.00');
    for (const id of ['spend', 'models', 'integrations', 'allerac-api', 'server-monitor', 'system']) {
      expect(screen.getByTestId(`v1-app-${id}`)).toBeInTheDocument();
    }
    for (const domain of ['Chat', 'Health', 'Notes', 'Email', 'Music']) {
      expect(screen.queryByText(domain)).toBeNull();
    }
    expect(screen.getByText('Inventory snapshot: 5 min ago')).toBeInTheDocument();
  });

  it('lays out icons vertically in columns, like the previous hub desktop', () => {
    render(<V1Desktop data={data()} />);
    const area = screen.getByTestId('v1-agent-openworld').parentElement!;
    expect(area.style.flexDirection).toBe('column');
    expect(area.style.flexWrap).toBe('wrap');
  });

  it('opens agents and apps in a separate browser tab on a single click', () => {
    render(<V1Desktop data={data()} />);
    fireEvent.click(screen.getByTestId('v1-agent-openworld'));
    expect(openSpy).toHaveBeenLastCalledWith('/agents/openworld', '_blank', 'noopener');
    fireEvent.click(screen.getByTestId('v1-app-server-monitor'));
    expect(openSpy).toHaveBeenLastCalledWith('/logs', '_blank', 'noopener');
  });

  it('explains when the inventory is unavailable', () => {
    render(<V1Desktop data={data({ inventory: { available: false, reason: 'not_found' }, agents: [] })} />);
    expect(screen.getByText('No Units inventory found on this server.')).toBeInTheDocument();
  });
});

  it('hides Clippy unless the Clippy flag is passed, and opens the helper above the desktop', () => {
    const { rerender } = render(<V1Desktop data={data()} />);
    expect(screen.queryByTestId('v1-clippy')).toBeNull();
    rerender(<V1Desktop data={data()} clippyEnabled />);
    expect(screen.getByTestId('v1-clippy')).toBeInTheDocument();
    expect(screen.getByTestId('v1-clippy').querySelector('svg')).not.toBeNull();
    expect(screen.getByTestId('v1-clippy').textContent).not.toContain('📎');
    expect(screen.queryByTestId('v1-clippy-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('v1-clippy-toggle'));
    expect(screen.getByTestId('v1-clippy-panel')).toBeInTheDocument();
    expect(screen.getByText('How many units?')).toBeInTheDocument();
    expect(screen.getByText('Units status')).toBeInTheDocument();
    expect(screen.getByText('Server health')).toBeInTheDocument();
  });

describe('V1 taskbar', () => {
  it('shows Start and the tray: server, spend, alerts, clock', () => {
    render(<V1Taskbar data={data({ alerts: [{ unit: 'web', reason: 'status degraded' }] })} onLogout={jest.fn()} />);
    expect(screen.getByRole('button', { name: /Start/ })).toBeInTheDocument();
    expect(screen.getByTestId('v1-tray-server')).toHaveTextContent('edinburgh');
    expect(screen.getByTestId('v1-tray-spend')).toHaveTextContent('$1.00 / 24h');
    expect(screen.getByTestId('v1-tray-alerts')).toHaveTextContent('1');
    expect(screen.getByTestId('v1-tray-clock')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('v1-tray-alerts'));
    expect(screen.getByTestId('v1-alerts-panel')).toHaveTextContent('web: status degraded');
  });

  it('lists agents and system apps in Start, without domains or personal pages', () => {
    render(<V1Taskbar data={data()} onLogout={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Start/ }));
    const menu = screen.getByTestId('v1-start-menu');
    expect(menu).toHaveTextContent('openworld');
    expect(menu).toHaveTextContent('Server monitor');
    expect(menu).toHaveTextContent('Shut Down...');
    for (const label of ['Monitor', 'Configuration', 'Domains', 'Admin', 'Health', 'Notes']) {
      expect(screen.queryByText(label)).toBeNull();
    }
    fireEvent.click(screen.getByText('openworld'));
    expect(openSpy).toHaveBeenLastCalledWith('/agents/openworld', '_blank', 'noopener');
  });
});

describe('V1 Start menu style', () => {
  it('uses plain Win95 rows like the hub Start menu: no border, hover highlight', () => {
    render(<V1Taskbar data={data()} onLogout={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Start/ }));
    const item = screen.getByText('openworld').closest('button')!;
    expect(item.style.borderStyle).toBe('none');
    expect(item.style.borderWidth).toBe('0px');
    expect(item.style.backgroundColor).toBe('transparent');
    fireEvent.mouseEnter(item);
    expect(item.style.backgroundColor).toBe('rgb(76, 29, 149)');
    expect(item.style.color).toBe('rgb(255, 255, 255)');
    fireEvent.mouseLeave(item);
    expect(item.style.backgroundColor).toBe('transparent');
  });
});
