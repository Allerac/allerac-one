import React from 'react';
import fs from 'fs';
import path from 'path';
import { render, screen } from '@testing-library/react';
import V1Configure from '@/app/components/v1/V1Configure';

const draft = {
  domainSlug: 'career',
  revision: 1,
  instructions: 'Answer in the third person.',
  tools: {},
  rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
  model: { primaryModelId: null, temperature: null, maxTokens: null },
  updatedAt: null,
};

const release = {
  id: 'release-1',
  version: 1,
  instructions: draft.instructions,
  tools: {},
  rules: draft.rules,
  model: draft.model,
  publishedAt: '2027-01-01T12:00:00.000Z',
  active: true,
};

let style: HTMLStyleElement;
beforeEach(() => {
  style = document.createElement('style');
  style.textContent = fs.readFileSync(path.join(process.cwd(), 'src/app/components/v1/v1-ui.css'), 'utf8');
  document.head.appendChild(style);
  global.fetch = jest.fn(async (url: string) => ({
    ok: url.endsWith('/releases'),
    status: 200,
    json: async () => url.endsWith('/releases')
      ? { data: { draft, releases: [release] } }
      : { data: { config: null } },
  })) as unknown as typeof fetch;
});
afterEach(() => style.remove());

test('uses responsive grids without inline column rules and scrolls version history on mobile', async () => {
  render(<V1Configure domain="career" />);
  const instructions = await screen.findByTestId('v1-configure-instructions');
  const prompts = instructions.closest('.v1-configure-prompts') as HTMLElement;
  const settings = screen.getByTestId('v1-configure-tools').parentElement as HTMLElement;
  expect(prompts).toBeInTheDocument();
  expect(prompts.style.gridTemplateColumns).toBe('');
  expect(settings).toHaveClass('v1-configure-settings');
  expect(settings.style.gridTemplateColumns).toBe('');

  const history = await screen.findByTestId('v1-configure-history');
  expect(history.parentElement).toHaveClass('v1-mobile-table-scroll');

  const css = (style.textContent || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const mobile = css.slice(css.indexOf('@media (max-width: 760px) {\n  [data-testid="v1-agent-shell"]'));
  expect(mobile).toMatch(/\.v1-configure-prompts,\s*\.v1-configure-settings\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\);/);
  expect(mobile).toMatch(/\.v1-mobile-table-scroll,\s*\.v1-publish-keys-scroll\s*\{[^}]*overflow-x:\s*auto;/);

  const actions = screen.getByTestId('v1-save-draft').parentElement as HTMLElement;
  expect(actions).toHaveClass('v1-configure-actions');
  expect(actions.style.flexWrap).toBe('wrap');
});
