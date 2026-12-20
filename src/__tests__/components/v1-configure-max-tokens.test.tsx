import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import V1Configure from '@/app/components/v1/V1Configure';

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

const draft = {
  domainSlug: 'openworld',
  revision: 3,
  instructions: 'Be helpful.',
  tools: {},
  rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
  model: { primaryModelId: null, temperature: null, maxTokens: null },
  updatedAt: null,
};

describe('V1 Configure: Max tokens validation message', () => {
  let mockFetch: jest.Mock;
  beforeEach(() => {
    mockFetch = jest.fn(async (url: string) => {
      if (url.endsWith('/releases')) return jsonResponse({ data: { draft, releases: [] } });
      if (url.endsWith('/config')) return jsonResponse({ data: { config: null } }, 500);
      return jsonResponse({}, 404);
    });
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  test('shows the allowed range and blocks saving Max tokens = 40 with a clear reason', async () => {
    render(<V1Configure domain="openworld" />);
    const input = await screen.findByLabelText('Max tokens');
    await screen.findByText(/Draft revision 3/);
    expect(screen.getByText(/Whole number from 64 to 128000/)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '40' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Max tokens must be a whole number between 64 and 128000.');

    fireEvent.click(screen.getByTestId('v1-save-draft'));
    await waitFor(() => expect(screen.getByText(/Save failed: Max tokens must be a whole number between 64 and 128000\./)).toBeInTheDocument());
    expect(mockFetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  test('shows the API validation reason when the draft save returns 400', async () => {
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/releases')) return jsonResponse({ data: { draft, releases: [] } });
      if (url.endsWith('/config')) return jsonResponse({ data: { config: null } }, 500);
      if (init?.method === 'PUT') {
        return jsonResponse({ error: { code: 'validation_error', message: 'Invalid draft payload', details: { formErrors: [], fieldErrors: { model: ['Number must be less than or equal to 128000'] } } } }, 400);
      }
      return jsonResponse({}, 404);
    });
    render(<V1Configure domain="openworld" />);
    await screen.findByLabelText('Max tokens');
    await screen.findByText(/Draft revision 3/);
    fireEvent.click(screen.getByTestId('v1-save-draft'));
    await waitFor(() => expect(screen.getByText('Save failed (400): Model settings: Number must be less than or equal to 128000.')).toBeInTheDocument());
  });
});
