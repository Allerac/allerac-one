import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ModelBadge from '@/app/components/chat/ModelBadge';
import MainModelSetting from '@/app/components/system/MainModelSetting';
import { clearDomainModel, getChatModelOverview, saveSelectedModel } from '@/app/actions/user';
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
jest.mock('next/link', () => {
  const MockLink = ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>;
  MockLink.displayName = 'MockLink';
  return MockLink;
});
jest.mock('@/app/components/chat/ModelSelector', () => {
  const MockModelSelector = ({ selectedModel, onModelChange }: { selectedModel: string; onModelChange: (id: string) => void }) => (
    <select aria-label="model" value={selectedModel} onChange={(event) => onModelChange(event.target.value)}>
      <option value="">—</option>
      <option value="gpt-4o">GPT-4o</option>
      <option value="qwen2.5:3b">Qwen</option>
    </select>
  );
  MockModelSelector.displayName = 'MockModelSelector';
  return MockModelSelector;
});
jest.mock('@/app/actions/user', () => ({
  getChatModelOverview: jest.fn(),
  saveSelectedModel: jest.fn(),
  clearDomainModel: jest.fn(),
}));

const mockOverview = jest.mocked(getChatModelOverview);
const mockSave = jest.mocked(saveSelectedModel);
const mockClear = jest.mocked(clearDomainModel);

describe('ModelBadge', () => {
  it('says which model answered and where it runs', () => {
    render(<ModelBadge model={{ id: 'qwen2.5:3b', name: 'Qwen 2.5 3B', local: true }} isDarkMode={false} />);
    expect(screen.getByText('Qwen 2.5 3B · local')).toBeInTheDocument();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('warns when the fallback answered and when configured models were skipped', () => {
    render(
      <ModelBadge
        isDarkMode={false}
        model={{
          id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku', local: false, fallback: true, failedModel: 'qwen2.5:3b',
          skipped: [{ modelId: 'gpt-5.6-luna', source: 'domain', reason: 'missing_key' }],
        }}
      />,
    );
    expect(screen.getByText('Claude Haiku · cloud')).toBeInTheDocument();
    expect(screen.getByText('⚠ qwen2.5:3b failed; this model took over')).toBeInTheDocument();
    expect(screen.getByText('skipped: gpt-5.6-luna (no API key)')).toBeInTheDocument();
  });
});

describe('MainModelSetting', () => {
  beforeEach(() => {
    mockOverview.mockReset();
    mockSave.mockReset().mockResolvedValue({ success: true });
    mockClear.mockReset().mockResolvedValue({ success: true });
    localStorage.setItem('selected_model', 'stale-browser-choice');
  });

  it('shows the Unit default when no main model is set, and saves a pick on the server', async () => {
    mockOverview.mockResolvedValue({ mainModelId: null, unitModelId: 'qwen2.5:3b', domainModels: [] });
    render(<MainModelSetting isDarkMode={false} />);

    expect(await screen.findByText(/your chats use the Unit's default, Qwen 2\.5 3B/)).toBeInTheDocument();
    expect(localStorage.getItem('selected_model')).toBeNull();

    fireEvent.change(screen.getByLabelText('model'), { target: { value: 'gpt-4o' } });
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith('gpt-4o'));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
  });

  it('clears the main model to go back to the Unit default', async () => {
    mockOverview.mockResolvedValue({ mainModelId: 'gpt-4o', unitModelId: 'qwen2.5:3b', domainModels: [] });
    render(<MainModelSetting isDarkMode={false} />);

    fireEvent.click(await screen.findByRole('button', { name: "Use the Unit's default (Qwen 2.5 3B (Local))" }));
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith(null));
  });

  it('lists domains with their own model; a local-only one is changed on the Domains page', async () => {
    mockOverview
      .mockResolvedValueOnce({
        mainModelId: 'gpt-4o',
        unitModelId: null,
        domainModels: [
          { domainSlug: 'chat', modelId: 'gpt-5.6-luna', localOnly: false },
          { domainSlug: 'health', modelId: 'qwen2.5:3b', localOnly: true },
        ],
      })
      .mockResolvedValueOnce({ mainModelId: 'gpt-4o', unitModelId: null, domainModels: [{ domainSlug: 'health', modelId: 'qwen2.5:3b', localOnly: true }] });
    render(<MainModelSetting isDarkMode={false} />);

    expect(await screen.findByText('chat')).toBeInTheDocument();
    expect(screen.getByText('(local only: change it in Domains)')).toBeInTheDocument();
    const resets = screen.getAllByRole('button', { name: 'use the main model' });
    expect(resets).toHaveLength(1);

    fireEvent.click(resets[0]);
    await waitFor(() => expect(mockClear).toHaveBeenCalledWith('chat'));
    await waitFor(() => expect(screen.queryByText('chat')).not.toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'Open Domains' })).toHaveAttribute('href', '/domains');
  });
});
