import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { V1ConfirmButton, V1AppHeader } from '@/app/components/v1/v1-ui';
import V1AgentShell from '@/app/components/v1/V1AgentShell';
import V1AgentPublish from '@/app/components/v1/V1AgentPublish';
import V1Knowledge from '@/app/components/v1/V1Knowledge';
import V1ModelsApp from '@/app/components/v1/V1ModelsApp';

describe('V1 UX screens & binding decisions', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('V1ConfirmButton requires inline confirmation before running onConfirm', async () => {
    const onConfirm = jest.fn();
    render(
      <V1ConfirmButton
        label="Delete"
        confirmPrompt="Delete source?"
        confirmLabel="Confirm delete"
        onConfirm={onConfirm}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Delete source?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
  });

  test('V1AgentShell and V1AppHeader link back to /hub (Desktop)', () => {
    render(
      <>
        <V1AgentShell
          header={{
            unit: 'alleracweb',
            profile: null,
            hostname: null,
            status: 'local',
            reachable: true,
            paused: false,
            publicUrl: null,
            currentModel: 'qwen2.5:3b (ollama)',
            monthUsd: 0,
            budgetUsd: null,
            spendHref: '/spend',
            flags: { releases: true, knowledge: true, traces: true, systemApps: true },
          }}
          activeTab="overview"
        >
          <div>Body</div>
        </V1AgentShell>
        <V1AppHeader title="Spend" subtitle="Server spend" />
      </>,
    );

    const links = screen.getAllByRole('link', { name: /Desktop/i });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute('href', '/hub');
    }
  });

  test('Publish tab has no Publish changes button (Decision 1) and confirms Revoke (Decision 2)', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: {} }),
    } as Response);
    global.fetch = fetchMock as unknown as typeof fetch;

    render(
      <V1AgentPublish
        initial={{
          domain: 'alleracweb',
          publicUrl: null,
          endpointBase: 'http://localhost:3000',
          publishedVersion: 1,
          publishedAt: '2026-12-20T12:00:00Z',
          publishedInstructions: 'Old',
          draftRevision: 2,
          draftInstructions: 'New',
          hasUnpublishedChanges: true,
          configDiffSummary: ['instructions'],
          apiKeys: [{
            id: 'key-1',
            name: 'Website',
            prefix: 'ak_1234',
            scopes: ['chat:read', 'chat:write'],
            lastUsedAt: null,
            revokedAt: null,
            createdAt: '2026-12-20T12:00:00Z',
            domainCalls: 5,
            domainUsd: 0.01,
          }],
          pause: { paused: false, customMessage: null, updatedAt: null },
        }}
      />,
    );

    expect(screen.queryByRole('button', { name: /Publish changes/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Edit in Configure/i })).toHaveAttribute('href', '/agents/alleracweb/configure');

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText('Revoke key?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/manage/agents/alleracweb/keys/key-1',
      { method: 'DELETE' },
    ));
  });

  test.each(['career', 'alleracweb', 'openworld'])('Publish tab sample curl for %s creates a conversation with domainSlug', (domain) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ data: {} }) }) as unknown as typeof fetch;
    const view = render(
      <V1AgentPublish
        initial={{
          domain,
          publicUrl: null,
          endpointBase: 'http://localhost:3000',
          publishedVersion: 1,
          publishedAt: '2026-12-20T12:00:00Z',
          publishedInstructions: 'Old',
          draftRevision: 2,
          draftInstructions: 'New',
          hasUnpublishedChanges: true,
          configDiffSummary: ['instructions'],
          apiKeys: [{
            id: 'key-1',
            name: 'Website',
            prefix: 'ak_1234',
            scopes: ['chat:read', 'chat:write'],
            lastUsedAt: null,
            revokedAt: null,
            createdAt: '2026-12-20T12:00:00Z',
            domainCalls: 5,
            domainUsd: 0.01,
          }],
          pause: { paused: false, customMessage: null, updatedAt: null },
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /Show example curls/i }));
    const samples = Array.from(view.container.querySelectorAll('pre')).map((pre) => pre.textContent ?? '').join('\n');
    expect(samples).toContain(JSON.stringify({ domainSlug: domain, title: 'Website chat' }));
    expect(samples).not.toContain('"domain":');
  });

  test('Knowledge Delete asks for inline confirmation before calling DELETE (Decision 2)', async () => {
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        return { ok: true, json: async () => ({ data: {} }) } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          data: {
            knowledge: {
              managed: true,
              reindex: null,
              sources: [{
                documentId: 'doc-1',
                filename: 'guide.md',
                sourceType: 'upload',
                status: 'completed',
                fileSize: 120,
                uploadedAt: '2026-12-20T10:00:00Z',
                inPublished: false,
                inDraft: true,
                disabledInDraft: false,
                disabledInPublished: false,
                draftChanged: false,
                deleted: false,
              }],
            },
          },
        }),
      } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<V1Knowledge domain="alleracweb" />);
    const deleteBtn = await screen.findByRole('button', { name: 'Delete' });
    fireEvent.click(deleteBtn);

    expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'DELETE')).toBe(false);
    expect(screen.getByText('Delete source?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'DELETE')).toBe(true);
    });
  });

  test('Models app shows single Status badge column and no token price column (Decision 4)', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          models: {
            providers: [{ id: 'ollama', label: 'Ollama (Shared Local)', configured: true, detail: '1 model(s) available' }],
            fallback: { modelId: 'qwen2.5:3b', ollamaConnected: true, loaded: true, note: 'Fallback is short.' },
            llmfit: { note: 'No snapshot yet.', recommendations: [] },
            models: [{ id: 'qwen2.5:3b', name: 'Qwen 2.5 3B', provider: 'ollama', category: 'Fast', monthCalls: 3, monthUsd: 0 }],
          },
        },
      }),
    } as Response) as unknown as typeof fetch;

    render(<V1ModelsApp />);
    await screen.findByText('Qwen 2.5 3B');

    const providerHeaders = screen.getByTestId('v1-models-providers').querySelectorAll('th');
    expect([...providerHeaders].map((h) => h.textContent)).toEqual(['Provider', 'Status']);

    const modelHeaders = screen.getByTestId('v1-models-list').querySelectorAll('th');
    expect([...modelHeaders].map((h) => h.textContent)).toEqual(['Model', 'Provider', 'Category', 'Month calls', 'Month spend']);
  });
});
