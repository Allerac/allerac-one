/** @jest-environment node */

import {
  PUBLIC_DOMAINS,
  TEXT_ONLY_PUBLIC_DOMAINS,
  isPublicDomain,
  isTextOnlyPublicDomain,
} from '@/app/services/chat/public-domains';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NON_AGENT_DOMAINS } from '@/app/services/chat/chat-history.service';

jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: jest.fn() } }));

describe('public domains', () => {
  test('lists the website-facing domains, academy included', () => {
    expect(PUBLIC_DOMAINS).toEqual(expect.arrayContaining(['alleracweb', 'openworld', 'academy']));
    expect(isPublicDomain('academy')).toBe(true);
    expect(isPublicDomain('chat')).toBe(false);
    expect(isPublicDomain(null)).toBe(false);
  });

  test('career is a public, text-only domain in both registries', async () => {
    const registry = await import('@/app/services/chat/chat-tool-registry');
    expect(PUBLIC_DOMAINS).toContain('career');
    expect(TEXT_ONLY_PUBLIC_DOMAINS).toContain('career');
    expect(registry.PUBLIC_DOMAINS).toContain('career');
    expect(isPublicDomain('career')).toBe(true);
    expect(isTextOnlyPublicDomain('career')).toBe(true);
  });

  test('career skill is bound to the career domain and speaks about Gianclaudio in the third person', () => {
    const skill = readFileSync(join(process.cwd(), 'skills', 'career.md'), 'utf8');
    expect(skill).toMatch(/^domain: career$/m);
    expect(skill).toContain('third person');
    expect(skill).not.toContain('{{');
  });

  test('text-only domains are public domains', () => {
    for (const domain of TEXT_ONLY_PUBLIC_DOMAINS) expect(PUBLIC_DOMAINS).toContain(domain);
    expect(isTextOnlyPublicDomain('academy')).toBe(true);
    expect(isTextOnlyPublicDomain('alleracweb')).toBe(true);
    expect(isTextOnlyPublicDomain('openworld')).toBe(false);
  });

  test('public domain conversations stay out of the agent chat history', () => {
    for (const domain of PUBLIC_DOMAINS) expect(NON_AGENT_DOMAINS).toContain(domain);
  });

  test('the academy skill is bound to the academy domain and has no unresolved placeholders', () => {
    const skill = readFileSync(join(process.cwd(), 'skills', 'academy.md'), 'utf8');
    expect(skill).toMatch(/^domain: academy$/m);
    expect(skill).not.toContain('{{');
  });
});
