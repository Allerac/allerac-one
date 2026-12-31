import fs from 'fs';
import path from 'path';

const APP_ROOT = path.resolve(__dirname, '../../app');

function walkFiles(dir: string, filename: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, filename, acc);
    } else if (entry.isFile() && entry.name === filename) {
      acc.push(path.relative(APP_ROOT, full).replace(/\\/g, '/'));
    }
  }
  return acc.sort();
}

function listActionFiles(): string[] {
  const actionsDir = path.join(APP_ROOT, 'actions');
  return fs
    .readdirSync(actionsDir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => `actions/${f}`)
    .sort();
}

// Section 2.3: every route blocked in private mode must explicitly guard with privateUnitBlockedResponse
const BLOCKED_API_ROUTE_PREFIXES = [
  '.well-known/allerac/',
  'api/v1/federation/',
  'api/v1/peers/',
  'api/inbox/',
  'api/instagram/',
  'api/strava/',
  'api/spotify/',
  'api/tiktok/',
  'api/auth/google/',
  'api/chat/',
  'api/ollama/api/chat/',
  'api/v1/conversations/',
  'api/v1/documents/',
  'api/v1/knowledge/search/',
  'api/v1/search/',
  'api/v1/memories/',
  'api/v1/crawler/',
  'api/v1/api-keys/',
  'api/v1/manage/agents/[domain]/keys/',
];

const BLOCKED_API_ROUTE_EXACT = new Set([
  '.well-known/allerac/route.ts',
  'api/auth/google/route.ts',
  'api/chat/route.ts',
  'api/ollama/api/chat/route.ts',
  'api/v1/conversations/route.ts',
  'api/v1/documents/route.ts',
  'api/v1/knowledge/search/route.ts',
  'api/v1/search/route.ts',
  'api/v1/memories/route.ts',
  'api/v1/api-keys/route.ts',
  'api/v1/manage/agents/[domain]/keys/route.ts',
  'api/v1/monitor/flags/route.ts',
  'api/v1/monitor/flags/[id]/improvement/route.ts',
]);

// Explicitly classified non-blocked API route prefixes (admin/system/internal/private/domain-scoped).
// Adding a brand-new unclassified API prefix fails this test until reviewed for private mode.
const CLASSIFIED_OTHER_API_PREFIXES = [
  'api/jobs/',
  'api/log-submit/',
  'api/logs/',
  'api/v1/version/',
  'api/v1/manage/',
  'api/v1/clippy/',
  'api/v1/new-unit/',
  'api/v1/monitor/',
  'api/v1/private/',
  'api/v1/system-apps/',
  'api/v1/unit/',
  'api/v1/me/',
  'api/v1/models/',
  'api/v1/domains/',
  'api/v1/capabilities/',
  'api/v1/benchmark/',
  'api/v1/agent-runs/',
  'api/v1/email/',
  'api/v1/health/',
  'api/v1/jobs/',
  'api/v1/music/',
  'api/v1/notes/',
  'api/v1/service-principals/',
  'api/v1/skills/',
  'api/v1/tickets/',
  'api/admin/',
  'api/agents/',
  'api/benchmark/',
  'api/domains/',
  'api/email/',
  'api/github/',
  'api/health/',
  'api/notes-connectors/',
  'api/ollama/pull/',
  'api/search/',
  'api/terminal/',
  'api/tickets/',
  'api/workspace/',
];

const BLOCKED_LEGACY_ACTIONS = [
  'actions/documents.ts',
  'actions/rag.ts',
  'actions/knowledge.ts',
  'actions/memory.ts',
  'actions/chat.ts',
];

const LEGACY_REDIRECT_PAGES = [
  'openworld/page.tsx',
  'academy/page.tsx',
  'career/page.tsx',
  'alleracweb/page.tsx',
  'bridge/page.tsx',
  'cli/page.tsx',
  'chat/page.tsx',
  'join/page.tsx',
];

function isBlockedRoute(relPath: string): boolean {
  if (BLOCKED_API_ROUTE_EXACT.has(relPath)) return true;
  return BLOCKED_API_ROUTE_PREFIXES.some((p) => relPath.startsWith(p));
}

function isClassifiedOtherRoute(relPath: string): boolean {
  return CLASSIFIED_OTHER_API_PREFIXES.some((p) => relPath.startsWith(p));
}

describe('V2 Private Units — route, action, and page enumeration', () => {
  it('classifies every API and .well-known route and verifies all blocked routes enforce privateUnitBlockedResponse', () => {
    const routes = [
      ...walkFiles(path.join(APP_ROOT, 'api'), 'route.ts'),
      ...walkFiles(path.join(APP_ROOT, '.well-known'), 'route.ts'),
    ];
    expect(routes.length).toBeGreaterThan(200);

    const unclassified: string[] = [];
    const missingGuard: string[] = [];

    for (const rel of routes) {
      if (isBlockedRoute(rel)) {
        const src = fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
        // Require an actual call whose result is returned, not just an import or comment.
        if (!/return\s+(?:await\s+)?(?:\w+\s*=\s*)?privateUnitBlockedResponse\(/.test(src) && !/const\s+\w+\s*=\s*privateUnitBlockedResponse\([\s\S]*?if\s*\(\w+\)\s*return\s+\w+/.test(src)) {
          missingGuard.push(rel);
        }
      } else if (!isClassifiedOtherRoute(rel)) {
        unclassified.push(rel);
      }
    }

    expect(unclassified).toEqual([]);
    expect(missingGuard).toEqual([]);
  });

  it('guards all legacy server actions listed in section 2.3', () => {
    const allActions = listActionFiles();
    for (const rel of BLOCKED_LEGACY_ACTIONS) {
      expect(allActions).toContain(rel);
      const src = fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
      expect(src).toContain('assertNotPrivateUnit');
    }
  });

  it('guards legacy pages listed in section 2.3 and keeps /join/private available', () => {
    const pages = walkFiles(APP_ROOT, 'page.tsx');
    expect(pages).toContain('join/private/page.tsx');

    for (const rel of LEGACY_REDIRECT_PAGES) {
      expect(pages).toContain(rel);
      const src = fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
      // Either uses requireDomainAccess (which redirects in private mode) or explicitly checks isPrivateOrMisconfigured
      expect(
        src.includes('requireDomainAccess') || src.includes('isPrivateOrMisconfigured'),
      ).toBe(true);
    }
  });

  it('redirects members away from legacy non-admin pages in private mode', () => {
    const pages = walkFiles(APP_ROOT, 'page.tsx');
    for (const rel of ['config/page.tsx', 'connections/page.tsx', 'terminal/page.tsx']) {
      expect(pages).toContain(rel);
      const src = fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
      expect(src).toContain('redirectPrivateMemberToTeam(user)');
    }
    // /hub/settings only redirects to /config, which applies the member guard.
    expect(pages).toContain('hub/settings/page.tsx');
    expect(fs.readFileSync(path.join(APP_ROOT, 'hub/settings/page.tsx'), 'utf8')).toContain("redirect('/config')");

    const guard = fs.readFileSync(path.join(APP_ROOT, 'lib/domain-access.ts'), 'utf8');
    expect(guard).toMatch(/export function redirectPrivateMemberToTeam[\s\S]*?isPrivateOrMisconfigured\(\) && !user\.is_admin[\s\S]*?redirect\('\/team'\)/);
  });

  it('blocks members on every /api/terminal route in private mode', () => {
    const routes = walkFiles(path.join(APP_ROOT, 'api/terminal'), 'route.ts');
    expect(routes.length).toBeGreaterThanOrEqual(4);
    for (const rel of routes) {
      const src = fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
      expect(src).toContain('isPrivateOrMisconfigured() && !user.is_admin');
    }
  });

  it('guards /team page and all /api/v1/private/conversations routes strictly for private mode', () => {
    const pages = walkFiles(APP_ROOT, 'page.tsx');
    expect(pages).toContain('team/page.tsx');
    const teamSrc = fs.readFileSync(path.join(APP_ROOT, 'team/page.tsx'), 'utf8');
    expect(teamSrc).toContain('isPrivateUnit()');
    expect(teamSrc).toContain('requireAuthenticatedUser()');

    const privateChatRoutes = walkFiles(path.join(APP_ROOT, 'api/v1/private/conversations'), 'route.ts');
    expect(privateChatRoutes.length).toBeGreaterThanOrEqual(4);
    for (const rel of privateChatRoutes) {
      const src = fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
      expect(src).toContain('isPrivateUnit()');
      expect(src).toContain('requireCurrentUser()');
      expect(src).toContain('private-chat-access');
      if (/export async function (POST|PATCH|DELETE)/.test(src)) {
        expect(src).toContain('rejectCrossOriginRequest');
      }
    }
  });

  it('guards /members page, /api/v1/private/knowledge*, and /api/v1/private/members* routes strictly', () => {
    const pages = walkFiles(APP_ROOT, 'page.tsx');
    expect(pages).toContain('members/page.tsx');
    const membersPageSrc = fs.readFileSync(path.join(APP_ROOT, 'members/page.tsx'), 'utf8');
    expect(membersPageSrc).toContain('isPrivateUnit()');
    expect(membersPageSrc).toContain('requireAdmin()');

    const knowledgeRoutes = walkFiles(path.join(APP_ROOT, 'api/v1/private/knowledge'), 'route.ts');
    expect(knowledgeRoutes.length).toBeGreaterThanOrEqual(2);
    for (const rel of knowledgeRoutes) {
      const src = fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
      expect(src).toContain('isPrivateUnit()');
      expect(src).toContain('requireCurrentUser()');
      if (/export async function (POST|PATCH|DELETE)/.test(src)) {
        expect(src).toContain('rejectCrossOriginRequest');
      }
    }

    const membersHelperSrc = fs.readFileSync(path.join(APP_ROOT, 'api/v1/private/members/_helpers.ts'), 'utf8');
    expect(membersHelperSrc).toContain('isPrivateUnit()');
    expect(membersHelperSrc).toContain('rejectCrossOriginRequest');
    expect(membersHelperSrc).toContain('requireCurrentAdmin()');

    const membersRoutes = walkFiles(path.join(APP_ROOT, 'api/v1/private/members'), 'route.ts');
    expect(membersRoutes.length).toBeGreaterThanOrEqual(8);
    for (const rel of membersRoutes) {
      const src = fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
      const usesDirectAdminGuard = src.includes('isPrivateUnit()') && src.includes('requireCurrentAdmin()');
      const usesMutationHelper = src.includes('runPrivateMembersMutation');
      expect(usesDirectAdminGuard || usesMutationHelper).toBe(true);
    }
  });

  it('enforces Bearer API-key rejection inside shared /api/v1/_lib/auth.ts', () => {
    const src = fs.readFileSync(path.join(APP_ROOT, 'api/v1/_lib/auth.ts'), 'utf8');
    expect(src).toContain('assertPrivateUnitAllowsApiKeys');
  });
});
