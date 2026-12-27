/**
 * V1 regression fixture (S0): backups in the System tab.
 * Locks the current UI behavior: list on open, create, restore and delete
 * (both confirmed), download, and import/upload of a .sql file.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/messages/en.json';

jest.mock('next-intl', () => {
  const translators = new Map<string, (key: string) => string>();
  return {
    useLocale: () => 'en',
    useTranslations: (namespace: string) => {
      if (!translators.has(namespace)) translators.set(namespace, (key) => {
        const node = [...namespace.split('.'), ...key.split('.')]
          .reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], en);
        return typeof node === 'string' ? node : key;
      });
      return translators.get(namespace)!;
    },
  };
});

jest.mock('@/app/actions/backup', () => ({
  listBackups: jest.fn(),
  createBackup: jest.fn(),
  restoreBackup: jest.fn(),
  deleteBackup: jest.fn(),
  downloadBackup: jest.fn(),
  // Public Unit: downloads allowed once the server answers.
  isBackupDownloadAllowed: jest.fn(async () => true),
  uploadBackup: jest.fn(),
}));
jest.mock('@/app/actions/system', () => ({ getSystemDashboard: jest.fn() }));
jest.mock('@/app/actions/updates', () => ({ checkForUpdates: jest.fn(), applyUpdate: jest.fn() }));
jest.mock('@/app/components/system/UpdateHistory', () => () => null);

import * as backupActions from '@/app/actions/backup';
import { getSystemDashboard } from '@/app/actions/system';
import { checkForUpdates } from '@/app/actions/updates';
import SystemTab from '@/app/components/system/SystemTab';

const t = en.backup as Record<string, string>;
const mocks = jest.mocked(backupActions);

const backup = (filename: string) => ({
  filename,
  path: `/app/backups/${filename}`,
  size: 2048,
  sizeFormatted: '2 KB',
  createdAt: new Date('2026-12-01T10:00:00Z'),
  createdAtFormatted: 'Dec 01, 2026, 10:00 AM',
});

const FILE_A = 'allerac-backup-2026-12-01T10-00-00-000Z.sql';

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getSystemDashboard).mockResolvedValue({
    system: { hostname: 'test-host', platform: 'linux', arch: 'x64', uptime: 60, nodeVersion: 'v20' },
    memory: { total: 1024, free: 512, used: 512, usedPercent: 50 },
    cpu: { cores: 2, model: 'cpu', loadAvg: 0 },
    aiModels: { github: { configured: false, connected: false, models: [] }, ollama: { connected: false, models: [] } },
    embeddings: { healthy: true, provider: 'ollama', model: 'm', dimensions: 768, version: '1', runtimeCompatible: true, modelInstalled: true, latencyMs: 1, queue: { active: 0, queuedInteractive: 0, queuedBackground: 0, maxConcurrent: 1 } },
    database: { connected: true, tables: { conversations: 0, messages: 0, memories: 0, documents: 0, backups: 1 } },
    timestamp: '2026-12-01T10:00:00Z',
  } as never);
  jest.mocked(checkForUpdates).mockRejectedValue(new Error('unavailable in tests'));
  mocks.listBackups.mockResolvedValue([backup(FILE_A)]);
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function renderTab() {
  const view = render(<SystemTab isDarkMode={false} userId="admin" />);
  await screen.findByText(FILE_A);
  return view;
}

describe('System tab backups', () => {
  it('lists backups when the tab opens', async () => {
    await renderTab();
    expect(mocks.listBackups).toHaveBeenCalled();
    expect(screen.getByText(t.title)).toBeInTheDocument();
    expect(screen.getByText('2 KB • Dec 01, 2026, 10:00 AM')).toBeInTheDocument();
  });

  it('shows the empty state when there are no backups', async () => {
    mocks.listBackups.mockResolvedValue([]);
    render(<SystemTab isDarkMode={false} userId="admin" />);
    expect(await screen.findByText(t.noBackups)).toBeInTheDocument();
  });

  it('creates a backup and reloads the list', async () => {
    mocks.createBackup.mockResolvedValue({ success: true, message: 'ok' });
    await renderTab();
    fireEvent.click(screen.getByRole('button', { name: /^Create Backup/ }));
    expect(await screen.findByText(t.backupCreated)).toBeInTheDocument();
    await waitFor(() => expect(mocks.listBackups).toHaveBeenCalledTimes(2));
  });

  it('shows the server message when creation fails', async () => {
    mocks.createBackup.mockResolvedValue({ success: false, message: 'pg_dump failed' });
    await renderTab();
    fireEvent.click(screen.getByRole('button', { name: /^Create Backup/ }));
    expect(await screen.findByText('pg_dump failed')).toBeInTheDocument();
  });

  it('restores a backup only after confirmation', async () => {
    mocks.restoreBackup.mockResolvedValue({ success: true, message: 'ok' });
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false);
    await renderTab();
    fireEvent.click(screen.getByTitle(t.restore));
    expect(confirmSpy).toHaveBeenCalledWith(t.confirmRestore);
    expect(mocks.restoreBackup).not.toHaveBeenCalled();

    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByTitle(t.restore));
    await waitFor(() => expect(mocks.restoreBackup).toHaveBeenCalledWith(FILE_A));
    expect(await screen.findByText(t.backupRestored)).toBeInTheDocument();
  });

  it('deletes a backup only after confirmation and reloads the list', async () => {
    mocks.deleteBackup.mockResolvedValue({ success: true, message: 'ok' });
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false);
    await renderTab();
    fireEvent.click(screen.getByTitle(t.delete));
    expect(confirmSpy).toHaveBeenCalledWith(t.confirmDelete);
    expect(mocks.deleteBackup).not.toHaveBeenCalled();

    confirmSpy.mockReturnValue(true);
    mocks.listBackups.mockResolvedValue([]);
    fireEvent.click(screen.getByTitle(t.delete));
    await waitFor(() => expect(mocks.deleteBackup).toHaveBeenCalledWith(FILE_A));
    expect(await screen.findByText(t.backupDeleted)).toBeInTheDocument();
    expect(await screen.findByText(t.noBackups)).toBeInTheDocument();
  });

  it('downloads a backup as a file named after the backup', async () => {
    const content = '-- PostgreSQL database dump\n';
    mocks.downloadBackup.mockResolvedValue({ success: true, data: Buffer.from(content).toString('base64') });
    const createObjectURL = jest.fn<string, [Blob]>(() => "blob:backup");
    const revokeObjectURL = jest.fn();
    Object.assign(window.URL, { createObjectURL, revokeObjectURL });
    const clicked: Array<{ download: string; href: string }> = [];
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ download: this.download, href: this.href });
    });

    await renderTab();
    fireEvent.click(screen.getByTitle(t.download));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(mocks.downloadBackup).toHaveBeenCalledWith(FILE_A);
    expect(clicked[0].download).toBe(FILE_A);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blob = createObjectURL.mock.calls[0][0] as unknown as Blob;
    expect(blob.type).toBe('application/sql');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:backup');
  });

  it('imports an uploaded .sql file as base64 and reloads the list', async () => {
    const content = '-- PostgreSQL database dump\n';
    mocks.uploadBackup.mockResolvedValue({ success: true, message: 'ok' });
    const { container } = await renderTab();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.accept).toBe('.sql');

    const file = new File([content], 'from-laptop.sql', { type: 'application/sql' });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(mocks.uploadBackup).toHaveBeenCalledWith(Buffer.from(content).toString('base64'), 'from-laptop.sql'));
    expect(await screen.findByText(t.backupImported)).toBeInTheDocument();
    await waitFor(() => expect(mocks.listBackups).toHaveBeenCalledTimes(2));
  });
});
