/**
 * Behavioral check: legacy pages (/config, /connections, /terminal) send
 * members to /team on a private Unit, while admins and public Units pass.
 */
const REDIRECT = 'NEXT_REDIRECT';

jest.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error(REDIRECT), { url }); },
  notFound: () => { throw new Error('NEXT_NOT_FOUND'); },
}));
jest.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
jest.mock('@/app/services/auth/auth.service', () => ({ AuthService: jest.fn().mockImplementation(() => ({})) }));
jest.mock('@/modules/registry', () => ({ isDomainEnabled: () => true }));

import { redirectPrivateMemberToTeam } from '@/app/lib/domain-access';

const savedMode = process.env.ALLERAC_UNIT_MODE;
const savedFlag = process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED;

afterEach(() => {
  if (savedMode === undefined) delete process.env.ALLERAC_UNIT_MODE; else process.env.ALLERAC_UNIT_MODE = savedMode;
  if (savedFlag === undefined) delete process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED; else process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = savedFlag;
});

function redirectedTo(user: { is_admin: boolean }): string | null {
  try {
    redirectPrivateMemberToTeam(user);
    return null;
  } catch (error) {
    const e = error as Error & { url?: string };
    if (e.message === REDIRECT) return e.url!;
    throw error;
  }
}

describe('V2 private mode — legacy page member guard', () => {
  it('redirects members to /team in private mode', () => {
    process.env.ALLERAC_UNIT_MODE = 'private';
    process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = 'true';
    expect(redirectedTo({ is_admin: false })).toBe('/team');
    expect(redirectedTo({ is_admin: true })).toBeNull();
  });

  it('redirects members to /team when the Unit mode is misconfigured', () => {
    process.env.ALLERAC_UNIT_MODE = 'Private';
    expect(redirectedTo({ is_admin: false })).toBe('/team');
  });

  it('does not redirect anyone on a public Unit', () => {
    delete process.env.ALLERAC_UNIT_MODE;
    expect(redirectedTo({ is_admin: false })).toBeNull();
    process.env.ALLERAC_UNIT_MODE = 'public';
    expect(redirectedTo({ is_admin: false })).toBeNull();
  });
});
