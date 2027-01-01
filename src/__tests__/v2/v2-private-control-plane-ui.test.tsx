import { render, screen, fireEvent } from '@testing-library/react';
import V1Desktop from '@/app/components/v1/V1Desktop';
import V1NewUnit from '@/app/components/v1/V1NewUnit';
import { NEW_UNIT_MODE_DESCRIPTIONS } from '@/app/lib/v1-new-unit';
import type { V1Agent, V1DesktopData } from '@/app/lib/v1-desktop';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));

describe('/hub private badge', () => {
  const agent = (name: string, unitMode?: V1Agent['unitMode']): V1Agent => ({
    name, role: 'unit', profile: 'personal', hostname: null, status: 'running',
    reachable: true, monthUsd: 1, last24hUsd: 1, unitMode,
  });
  const data: V1DesktopData = {
    server: 'testhost',
    snapshotAt: '2026-12-27T12:00:00Z',
    snapshotAgeMs: 1000,
    inventory: { available: true, droppedUnits: 0 },
    agents: [agent('team', 'private'), agent('site', 'public'), agent('typo', 'invalid'), agent('legacy')],
    main: null,
    last24hUsd: 1,
    alerts: [],
  };

  it('shows the lock and Private pill only for private units, within the 96px icon', () => {
    render(<V1Desktop data={data} />);
    expect(screen.getByTestId('v1-agent-private-lock-team')).toBeInTheDocument();
    const pill = screen.getByTestId('v1-agent-private-pill-team');
    expect(pill).toHaveTextContent('Private');
    expect(pill).toHaveStyle({ background: '#4c1d95', color: '#fff' });
    expect(screen.getByTestId('v1-agent-team')).toHaveStyle({ width: '96px' });
    for (const name of ['site', 'typo', 'legacy']) {
      expect(screen.queryByTestId(`v1-agent-private-lock-${name}`)).toBeNull();
      expect(screen.queryByTestId(`v1-agent-private-pill-${name}`)).toBeNull();
      expect(screen.getByTestId(`v1-agent-${name}`)).not.toHaveTextContent('Private');
    }
  });
});

describe('/new-unit mode selector UI', () => {
  const props = {
    serverName: 'testhost',
    snapshotAvailable: true,
    snapshotAgeLabel: '1 min ago',
    existingSlugs: [],
    existingHostnames: [],
    usedPorts: [],
    defaultDomain: 'allerac.ai',
  };

  function fillAndGenerate() {
    fireEvent.change(screen.getByLabelText('Unit slug'), { target: { value: 'team' } });
    fireEvent.click(screen.getByTestId('v1-new-unit-generate'));
  }

  it('is hidden when the V2 flag is off', () => {
    render(<V1NewUnit {...props} />);
    expect(screen.queryByTestId('v1-new-unit-mode')).toBeNull();
  });

  it('defaults to Public with the spec description, before Profile', () => {
    render(<V1NewUnit {...props} privateUnitsEnabled />);
    const selector = screen.getByTestId('v1-new-unit-mode');
    expect(screen.getByTestId('v1-new-unit-mode-public')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('v1-new-unit-mode-description')).toHaveTextContent(
      'Open to visitors through an API key or embedded widget (e.g. website chat).',
    );
    const profile = screen.getByLabelText('Profile');
    expect(selector.compareDocumentPosition(profile) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(NEW_UNIT_MODE_DESCRIPTIONS.private).toBe(
      'Login-only workspace for your team. Invited members get private chats, team chats, and shared files.',
    );
  });

  it('generates private commands and adapts the handoff when Private is selected', () => {
    render(<V1NewUnit {...props} privateUnitsEnabled />);
    fireEvent.click(screen.getByTestId('v1-new-unit-mode-private'));
    expect(screen.getByTestId('v1-new-unit-mode-description')).toHaveTextContent(
      'Login-only workspace for your team. Invited members get private chats, team chats, and shared files.',
    );
    expect(screen.getByTestId('v1-new-unit-profile-help')).toHaveTextContent('personal');
    fillAndGenerate();
    const host = screen.getByTestId('v1-new-unit-host-pre').textContent ?? '';
    expect(host).toContain('--with-ollama');
    expect(host).toContain('ALLERAC_UNIT_MODE=private');
    expect(host).toContain('ALLERAC_V2_PRIVATE_UNITS_ENABLED=true');
    fireEvent.click(screen.getByTestId('v1-new-unit-continue-anyway'));
    expect(screen.getByTestId('v1-new-unit-private-handoff')).toHaveTextContent('Invite the first teammates');
    expect(screen.getByTestId('v1-new-unit-handoff-section')).not.toHaveTextContent('First API key');
  });

  it('keeps the Public handoff with the first API key step', () => {
    render(<V1NewUnit {...props} privateUnitsEnabled />);
    fillAndGenerate();
    const host = screen.getByTestId('v1-new-unit-host-pre').textContent ?? '';
    expect(host).not.toContain('ALLERAC_UNIT_MODE');
    expect(host).not.toContain('--with-ollama');
    fireEvent.click(screen.getByTestId('v1-new-unit-continue-anyway'));
    expect(screen.getByTestId('v1-new-unit-handoff-section')).toHaveTextContent('First API key');
    expect(screen.queryByTestId('v1-new-unit-private-handoff')).toBeNull();
  });
});
