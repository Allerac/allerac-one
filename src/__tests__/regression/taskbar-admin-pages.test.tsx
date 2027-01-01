/**
 * V1 regression fixture (S0): AlleracTaskbar.
 * Records where the taskbar renders today and locks its current content.
 * Today only the hub desktop (/hub) renders it; S1 adds it to every admin page,
 * at which point the placement list below is expected to grow.
 */
import fs from 'fs';
import path from 'path';
import { fireEvent, render, screen } from '@testing-library/react';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }) }));
jest.mock('@/app/context/ThemeContext', () => ({ useTheme: () => ({ isDark: false, toggleDark: jest.fn() }) }));
jest.mock('@/app/actions/user', () => ({ updateLanguage: jest.fn() }));
jest.mock('@/app/actions/credits', () => ({ getMyCreditBalance: jest.fn().mockResolvedValue(null) }));
jest.mock('@/app/hooks/useChatModel', () => ({ useChatModel: () => null }));

import AlleracTaskbar from '@/app/components/layout/AlleracTaskbar';

const SRC = path.join(process.cwd(), 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (/\.(tsx|ts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function taskbarImporters(): string[] {
  return walk(SRC)
    .filter((file) => /from ['"](@\/app\/components\/layout\/AlleracTaskbar|\.\.?\/.*AlleracTaskbar)['"]/.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
    .sort();
}

const baseProps = {
  domainKey: 'hub',
  domainName: 'Hub',
  domainIcon: '🖥️',
  userId: 'admin',
  userName: 'admin',
  userEmail: 'admin@example.com',
  isAdmin: true,
  allowedDomains: ['chat'],
  onLogout: jest.fn(),
};

describe('AlleracTaskbar placement', () => {
  it('is rendered by the hub desktop today (current placement, before S1)', () => {
    expect(taskbarImporters()).toEqual(['app/hub/HubClient.tsx']);
  });

  it('is not mounted by the root layout, so pages other than the hub have no taskbar today', () => {
    const layout = fs.readFileSync(path.join(SRC, 'app/layout.tsx'), 'utf8');
    const shell = fs.readFileSync(path.join(SRC, 'app/components/layout/GlobalShell.tsx'), 'utf8');
    expect(layout).not.toContain('AlleracTaskbar');
    expect(shell).not.toContain('AlleracTaskbar');
  });
});

describe('AlleracTaskbar content', () => {
  it('renders the Start button and a clock', async () => {
    render(<AlleracTaskbar {...baseProps} />);
    expect(screen.getByRole('button', { name: /Start/ })).toBeInTheDocument();
    expect(await screen.findByText(/\d{1,2}:\d{2}\s?(AM|PM)/)).toBeInTheDocument();
  });

  it('opens the Start menu with the admin entries', () => {
    render(<AlleracTaskbar {...baseProps} />);
    fireEvent.click(screen.getByRole('button', { name: /Start/ }));
    for (const label of ['Monitor', 'Configuration', 'Domains', 'Admin', 'Desktop', 'Shut Down...']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });

  it('hides the admin entries for non-admins', () => {
    render(<AlleracTaskbar {...baseProps} isAdmin={false} />);
    fireEvent.click(screen.getByRole('button', { name: /Start/ }));
    expect(screen.queryByText('Monitor')).toBeNull();
    expect(screen.queryByText('Admin')).toBeNull();
    expect(screen.getByText('Shut Down...')).toBeInTheDocument();
  });
});
