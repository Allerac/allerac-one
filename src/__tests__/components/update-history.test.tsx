import { render, screen, within } from '@testing-library/react';
import UpdateHistory from '@/app/components/system/UpdateHistory';
import { getUpdateHistory } from '@/app/actions/updates';
import type { SystemUpdate } from '@/app/services/system/update-history';
import en from '@/i18n/messages/en.json';

// Like next-intl, one stable translator per namespace.
jest.mock('next-intl', () => {
  const translators = new Map<string, (key: string, values?: Record<string, string | number>) => string>();
  return {
    useLocale: () => 'en',
    useTranslations: (namespace: string) => {
      if (!translators.has(namespace)) translators.set(namespace, (key, values = {}) => {
        const path = [...namespace.split('.'), ...key.split('.')];
        const text = path.reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], en);
        return typeof text === 'string' ? text.replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? `{${name}}`)) : key;
      });
      return translators.get(namespace)!;
    },
  };
});
jest.mock('@/app/actions/updates', () => ({ getUpdateHistory: jest.fn() }));
const mockHistory = jest.mocked(getUpdateHistory);

const update = (overrides: Partial<SystemUpdate> = {}): SystemUpdate => ({
  id: '1',
  startedAt: '2026-12-04T04:00:00.000Z',
  finishedAt: '2026-12-04T04:07:00.000Z',
  fromCommit: '9fcfcd8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  toCommit: 'afdb541bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  status: 'succeeded',
  failedStage: null,
  release: 'unreleased',
  backupFile: 'allerac-pre-update.sql.gz',
  triggeredBy: 'nightly',
  changes: [
    { sha: 'afdb541', pr: null, title: 'Terminal API: act as my account' },
    { sha: '1234567', pr: 136, title: 'Add migration check' },
  ],
  ...overrides,
});

afterEach(() => mockHistory.mockReset());

test('lists each update with its result, commits and changes linked to GitHub', async () => {
  mockHistory.mockResolvedValue([
    update(),
    update({ id: '2', status: 'failed', failedStage: 'image build', fromCommit: '1111111', toCommit: '1111111', triggeredBy: 'manual', changes: [] }),
  ]);
  render(<UpdateHistory isDarkMode={false} />);

  const items = await screen.findAllByRole('listitem');
  const [latest] = items;
  expect(within(latest).getByRole('img', { name: 'Succeeded' })).toBeInTheDocument();
  expect(within(latest).getByText('9fcfcd8 → afdb541')).toBeInTheDocument();
  expect(within(latest).getByText('nightly · 7 min')).toBeInTheDocument();
  expect(within(latest).getByText('Changes: 2')).toBeInTheDocument();
  expect(within(latest).getByRole('link', { name: '#136' })).toHaveAttribute('href', 'https://github.com/Allerac/allerac-one/pull/136');
  expect(within(latest).getByRole('link', { name: 'afdb541' })).toHaveAttribute('href', 'https://github.com/Allerac/allerac-one/commit/afdb541');
  expect(within(latest).getByRole('link', { name: 'See every change on GitHub' })).toHaveAttribute(
    'href', 'https://github.com/Allerac/allerac-one/compare/9fcfcd8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa...afdb541bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  // The newest is open; the others start folded.
  expect(latest.querySelector('details')).toHaveAttribute('open');

  const failed = items.find((item) => within(item).queryByRole('img', { name: 'Failed' }))!;
  expect(failed.querySelector('details')).not.toHaveAttribute('open');
  expect(within(failed).getByText('failed at: image build')).toBeInTheDocument();
  expect(within(failed).getByText('No code changes in this update.')).toBeInTheDocument();
  expect(within(failed).getByText('Pre-update backup: allerac-pre-update.sql.gz')).toBeInTheDocument();
  expect(within(failed).queryByRole('link', { name: 'See every change on GitHub' })).toBeNull();
});

test('says when nothing was recorded yet', async () => {
  mockHistory.mockResolvedValue([]);
  render(<UpdateHistory isDarkMode />);
  expect(await screen.findByText('No updates recorded yet. The next ones will show up here.')).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Recent updates' })).toBeInTheDocument();
});

test('says when the history could not be loaded', async () => {
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  mockHistory.mockRejectedValue(new Error('Unauthorized'));
  render(<UpdateHistory isDarkMode={false} />);
  expect(await screen.findByText('Could not load the update history')).toBeInTheDocument();
  consoleError.mockRestore();
});

test('loads again when refreshKey changes', async () => {
  mockHistory.mockResolvedValue([]);
  const { rerender } = render(<UpdateHistory isDarkMode={false} refreshKey={0} />);
  await screen.findByText('No updates recorded yet. The next ones will show up here.');
  mockHistory.mockResolvedValue([update()]);
  rerender(<UpdateHistory isDarkMode={false} refreshKey={1} />);
  expect(await screen.findByText('9fcfcd8 → afdb541')).toBeInTheDocument();
  expect(mockHistory).toHaveBeenCalledTimes(2);
});

test('an unknown trigger is shown as recorded', async () => {
  mockHistory.mockResolvedValue([update({ triggeredBy: 'ci-runner', release: 'v1.4.0' })]);
  render(<UpdateHistory isDarkMode={false} />);
  expect(await screen.findByText('ci-runner · 7 min')).toBeInTheDocument();
  expect(screen.getByText('v1.4.0')).toBeInTheDocument();
});
