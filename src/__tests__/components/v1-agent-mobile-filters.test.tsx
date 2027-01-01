import React from 'react';
import fs from 'fs';
import path from 'path';
import { render, screen } from '@testing-library/react';
import V1MonitorConversations from '@/app/components/v1/V1MonitorConversations';
import V1AgentPublish from '@/app/components/v1/V1AgentPublish';

const originalFetch = global.fetch;
let style: HTMLStyleElement;

beforeEach(() => {
  style = document.createElement('style');
  style.textContent = fs.readFileSync(path.join(process.cwd(), 'src/app/components/v1/v1-ui.css'), 'utf8');
  document.head.appendChild(style);
  global.fetch = jest.fn(async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => {
      if (url.includes('/keys')) {
        return { data: { keys: [{ id: 'key-1', name: 'gianclaudiocarella.com website chatbot' }] } };
      }
      if (url.includes('/monitor/conversations')) return { data: { conversations: [] } };
      return { data: null };
    },
  })) as unknown as typeof fetch;
});

afterEach(() => {
  style.remove();
  global.fetch = originalFetch;
});

function mobileRules(): CSSStyleRule[] {
  const sheet = style.sheet as CSSStyleSheet;
  return Array.from(sheet.cssRules).flatMap((rule) => {
    const media = rule as CSSMediaRule;
    return media.media?.mediaText === '(max-width: 760px)'
      ? Array.from(media.cssRules).filter((r): r is CSSStyleRule => 'selectorText' in r)
      : [];
  });
}

function declaration(element: Element, property: string): string {
  const matching = mobileRules().filter((r) => element.matches(r.selectorText) && r.style.getPropertyValue(property));
  return matching.length ? matching[matching.length - 1].style.getPropertyValue(property) : '';
}

test('stacks the Monitor API key filter on narrow screens and keeps its label horizontal', async () => {
  render(
    <div data-testid="v1-agent-shell">
      <div className="v1-main">
        <V1MonitorConversations domain="career" />
      </div>
    </div>,
  );
  await screen.findByRole('option', { name: 'gianclaudiocarella.com website chatbot' });
  const select = screen.getByLabelText('API key filter');
  const label = select.closest('label') as HTMLElement;
  const text = screen.getByText('API key');
  const group = label.parentElement as HTMLElement;

  expect(declaration(group, 'width')).toBe('100%');
  expect(declaration(group, 'min-width')).toBe('0');
  expect(declaration(label, 'display')).toBe('flex');
  expect(declaration(label, 'flex-direction')).toBe('column');
  expect(declaration(label, 'width')).toBe('100%');
  expect(declaration(text, 'white-space')).toBe('nowrap');
  expect(declaration(select, 'width')).toBe('100%');
  expect(declaration(select, 'max-width')).toBe('100%');

  const main = document.querySelector('.v1-main') as HTMLElement;
  expect(declaration(main, 'overflow-wrap')).toBe('');
  expect(declaration(document.querySelector('[data-testid="v1-monitor"]') as HTMLElement, 'overflow-wrap')).toBe('');
});

test('keeps Publish key names readable and lets long code wrap on narrow screens', async () => {
  render(
    <div data-testid="v1-agent-shell">
      <div className="v1-main">
        <V1AgentPublish
          initial={{
            domain: 'career',
            publicUrl: 'https://career.allerac.ai',
            endpointBase: 'https://career.allerac.ai',
            publishedVersion: 1,
            publishedAt: '2027-01-01T12:00:00Z',
            publishedInstructions: 'Instructions',
            draftRevision: 1,
            draftInstructions: 'Instructions',
            hasUnpublishedChanges: false,
            configDiffSummary: [],
            apiKeys: [{
              id: 'key-1',
              name: 'gianclaudiocarella.com website chatbot',
              prefix: 'ak_1234',
              scopes: ['chat:read'],
              lastUsedAt: null,
              revokedAt: null,
              createdAt: '2027-01-01T12:00:00Z',
              domainCalls: 0,
              domainUsd: 0,
            }],
            pause: { paused: false, customMessage: null, updatedAt: null },
          }}
        />
      </div>
    </div>,
  );
  const name = screen.getByRole('cell', { name: 'gianclaudiocarella.com website chatbot' });
  expect(declaration(name, 'min-width')).toBe('160px');
  expect(declaration(name, 'overflow-wrap')).toBe('normal');

  const code = document.querySelector('code.v1-code') as HTMLElement;
  expect(declaration(code, 'overflow-wrap')).toBe('anywhere');
  expect(declaration(screen.getByRole('link', { name: 'https://career.allerac.ai' }), 'overflow-wrap')).toBe('anywhere');
});
