import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import TerminalApiConnection from '@/app/connections/TerminalApiConnection';
import en from '@/i18n/messages/en.json';

// Like next-intl, one stable translator per namespace: the card's effects depend on it.
jest.mock('next-intl', () => {
  const translators = new Map<string, (key: string, values?: Record<string, string | number>) => string>();
  return {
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

const health = { id: 'health', scopes: ['health:read', 'health:proxy:read'] };
const reply = (data: object, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => data });
const fetchMock = jest.fn();
beforeEach(() => { global.fetch = fetchMock as unknown as typeof fetch; });
afterEach(() => fetchMock.mockReset());

function serve(actingAs: object | null, otherTerminalUsers = 0) {
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => init?.method === 'POST'
    ? reply({ connection: { connected: true, scopes: ['profile:read'], expiresAt: null, actingAs: { kind: 'user', you: true, name: 'Ana', email: 'ana@example.test' } } })
    : reply({ connection: { connected: Boolean(actingAs), scopes: ['profile:read'], expiresAt: null, actingAs }, options: [health], otherTerminalUsers }));
}

test('says who the connected key acts as', async () => {
  serve({ kind: 'service' });
  const { unmount } = render(<TerminalApiConnection provider="claude" />);
  expect(await screen.findByText("Acts as the Unit's service account.")).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: /service account/ })).toBeChecked();
  unmount();
  serve({ kind: 'user', you: false, name: 'Bea', email: 'bea@example.test' });
  render(<TerminalApiConnection provider="claude" />);
  expect(await screen.findByText('Acts as Bea.')).toBeInTheDocument();
});

test('choosing "my account" warns, counts the other terminal users and sends the identity', async () => {
  serve(null, 2);
  render(<TerminalApiConnection provider="claude" />);
  await screen.findByText('API not connected');
  expect(screen.queryByRole('note')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio', { name: /My account/ }));
  expect(screen.getByRole('note')).toHaveTextContent(/will act as you/);
  expect(screen.getByRole('note')).toHaveTextContent('People with terminal access besides you: 2.');
  fireEvent.click(screen.getByRole('button', { name: 'Connect API' }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/terminal/connection?provider=claude', expect.objectContaining({ method: 'POST' })));
  const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
  expect(JSON.parse(post[1].body)).toEqual({ scopes: [], identity: 'self' });
  expect(await screen.findByText('Acts as you.')).toBeInTheDocument();
});

test('a key the admin owns comes back selected as "my account"', async () => {
  serve({ kind: 'user', you: true, name: 'Ana', email: 'ana@example.test' });
  render(<TerminalApiConnection provider="codex" />);
  expect(await screen.findByText('Acts as you.')).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: /My account/ })).toBeChecked();
});
