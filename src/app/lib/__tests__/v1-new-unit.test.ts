import { isV1NewUnitEnabled } from '@/app/lib/v1-ui';
import {
  ALLOWED_UNIT_PROFILES,
  buildCloudflareInstructions,
  buildHostUnitCommands,
  isAllowedDetectHostname,
  isForbiddenIpAddress,
  parseAllowedDetectDomains,
  portOffsetForSuggestedPort,
  suggestNextPort,
  validateUnitHostname,
  validateUnitPort,
  validateUnitSlug,
} from '@/app/lib/v1-new-unit';

describe('isV1NewUnitEnabled', () => {
  it('defaults to false and turns on only for exact "true"', () => {
    expect(isV1NewUnitEnabled({})).toBe(false);
    expect(isV1NewUnitEnabled({ ALLERAC_V1_NEW_UNIT_ENABLED: 'false' })).toBe(false);
    expect(isV1NewUnitEnabled({ ALLERAC_V1_NEW_UNIT_ENABLED: '1' })).toBe(false);
    expect(isV1NewUnitEnabled({ ALLERAC_V1_NEW_UNIT_ENABLED: 'true' })).toBe(true);
  });
});

describe('validateUnitSlug', () => {
  it('accepts valid slugs matching scripts/units/new-unit.sh', () => {
    expect(validateUnitSlug('website')).toBeNull();
    expect(validateUnitSlug('my_unit-01')).toBeNull();
    expect(validateUnitSlug('a')).toBeNull();
    expect(validateUnitSlug('a'.repeat(31))).toBeNull();
  });

  it('rejects empty, malformed, oversized, reserved, and duplicate slugs', () => {
    expect(validateUnitSlug('')).toBe('Enter a unit slug.');
    expect(validateUnitSlug('   ')).toBe('Enter a unit slug.');
    expect(validateUnitSlug('Website')).toContain('lowercase letters');
    expect(validateUnitSlug('-bad')).toContain('starting with a letter or digit');
    expect(validateUnitSlug('bad slug')).toContain('lowercase letters');
    expect(validateUnitSlug('a'.repeat(32))).toContain('max 31 characters');
    expect(validateUnitSlug('allerac')).toContain('reserved for the primary Unit');
    expect(validateUnitSlug('alleracweb')).toContain('reserved for the primary Unit');
    expect(validateUnitSlug('openworld', ['openworld', 'academy'])).toBe(
      'A Unit named "openworld" already exists on this server.',
    );
  });
});

describe('validateUnitHostname', () => {
  it('accepts valid public DNS FQDNs', () => {
    expect(validateUnitHostname('website.allerac.ai')).toBeNull();
    expect(validateUnitHostname('sub-1.unit2.allerac.ai')).toBeNull();
  });

  it('rejects schemes, paths, ports, whitespace, IPs, local domains, and duplicates', () => {
    expect(validateUnitHostname('')).toBe('Enter a public hostname.');
    expect(validateUnitHostname('https://website.allerac.ai')).not.toBeNull();
    expect(validateUnitHostname('website.allerac.ai/path')).not.toBeNull();
    expect(validateUnitHostname('website.allerac.ai:8081')).not.toBeNull();
    expect(validateUnitHostname('user@website.allerac.ai')).not.toBeNull();
    expect(validateUnitHostname('Website.allerac.ai')).not.toBeNull();
    expect(validateUnitHostname('127.0.0.1')).not.toBeNull();
    expect(validateUnitHostname('104.21.10.5')).not.toBeNull();
    expect(validateUnitHostname('localhost')).not.toBeNull();
    expect(validateUnitHostname('foo.localhost')).not.toBeNull();
    expect(validateUnitHostname('foo.local')).not.toBeNull();
    expect(validateUnitHostname('foo.internal')).not.toBeNull();
    expect(validateUnitHostname('singlelabel')).not.toBeNull();
    expect(validateUnitHostname('-bad.allerac.ai')).not.toBeNull();
    expect(validateUnitHostname('bad-.allerac.ai')).not.toBeNull();
    expect(validateUnitHostname('openworld.allerac.ai', ['openworld.allerac.ai'])).toContain(
      'already exists on this server',
    );
  });
});

describe('ports', () => {
  it('validates integer ports in 1024..65535', () => {
    expect(validateUnitPort(8081)).toEqual({ port: 8081, error: null });
    expect(validateUnitPort('8085')).toEqual({ port: 8085, error: null });
    expect(validateUnitPort(80).error).not.toBeNull();
    expect(validateUnitPort(70000).error).not.toBeNull();
    expect(validateUnitPort('abc').error).not.toBeNull();
  });

  it('suggests the lowest free port starting at 8081', () => {
    expect(suggestNextPort([])).toBe(8081);
    expect(suggestNextPort([8080, 8081, 8082])).toBe(8083);
    expect(suggestNextPort([8081, 8083])).toBe(8082);
  });
});

describe('SSRF domain allowlist and IP filter', () => {
  it('defaults allowed detect domains to allerac.ai and parses env overrides', () => {
    expect(parseAllowedDetectDomains({})).toEqual(['allerac.ai']);
    expect(
      parseAllowedDetectDomains({ ALLERAC_V1_NEW_UNIT_ALLOWED_DOMAINS: 'allerac.ai, example.org' }),
    ).toEqual(['allerac.ai', 'example.org']);
  });

  it('only allows subdomains of allowed domains (blocks apex and suffix spoofing)', () => {
    expect(isAllowedDetectHostname('website.allerac.ai', ['allerac.ai'])).toBe(true);
    expect(isAllowedDetectHostname('a.b.allerac.ai', ['allerac.ai'])).toBe(true);
    expect(isAllowedDetectHostname('allerac.ai', ['allerac.ai'])).toBe(false);
    expect(isAllowedDetectHostname('evilallerac.ai', ['allerac.ai'])).toBe(false);
    expect(isAllowedDetectHostname('website.example.com', ['allerac.ai'])).toBe(false);
  });

  it('blocks private, loopback, link-local, CGNAT, multicast, and mapped IPv6 addresses', () => {
    const forbidden = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.10',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.5',
      '::ffff:169.254.169.254',
      '64:ff9b::192.168.1.1',
      'not-an-ip',
      '',
    ];
    for (const ip of forbidden) {
      expect(isForbiddenIpAddress(ip)).toBe(true);
    }

    const allowed = [
      '104.21.10.5',
      '172.67.150.22',
      '1.1.1.1',
      '2606:4700:3033::6815:a05',
    ];
    for (const ip of allowed) {
      expect(isForbiddenIpAddress(ip)).toBe(false);
    }
  });
});

describe('command builders', () => {
  it('builds real scripts/units/new-unit.sh and Cloudflare instructions', () => {
    expect(ALLOWED_UNIT_PROFILES).toEqual(['openworld', 'alleracweb', 'academy', 'career', 'personal', 'all']);

    const cmds = buildHostUnitCommands({
      slug: 'website',
      profile: 'alleracweb',
      hostname: 'website.allerac.ai',
      port: 8084,
    });
    expect(cmds).toContain('git fetch origin');
    expect(cmds).toContain('scripts/units/new-unit.sh website --profile alleracweb --hostname website.allerac.ai --port-offset 4 --with-ollama --dry-run');
    expect(cmds).toContain('scripts/units/new-unit.sh website --profile alleracweb --hostname website.allerac.ai --port-offset 4 --with-ollama');
    expect(cmds).toContain('cd ~/allerac-units/website');
    expect(cmds).toContain('docker compose config --services');
    expect(cmds).toContain('docker compose up -d --build');
    expect(cmds).toContain('curl -s http://localhost:8084/api/v1/version');

    const cf = buildCloudflareInstructions({
      hostname: 'website.allerac.ai',
      port: 8084,
      slug: 'website',
    });
    expect(cf).toContain('Subdomain: website');
    expect(cf).toContain('Domain:    allerac.ai');
    expect(cf).toContain('http://localhost:8084');
    expect(cf).toContain('APP_URL=https://website.allerac.ai');
    expect(cf).toContain('NEXT_PUBLIC_API_URL=https://website.allerac.ai');
  });

  it('refuses to build commands with invalid or shell-injectable parameters', () => {
    expect(() =>
      buildHostUnitCommands({
        slug: 'bad;rm -rf /',
        profile: 'openworld',
        hostname: 'website.allerac.ai',
        port: 8084,
      }),
    ).toThrow();
    expect(() =>
      buildCloudflareInstructions({
        hostname: 'website.allerac.ai;whoami',
        port: 8084,
      }),
    ).toThrow();
  });
});

describe('public Units keep local Ollama and use the suggested port', () => {
  const base = { slug: 'career', profile: 'career' as const, hostname: 'career.allerac.ai' };

  it('adds --with-ollama to public Unit commands', () => {
    const cmds = buildHostUnitCommands({ ...base, port: 8084 });
    const lines = cmds.split('\n').filter((l) => l.startsWith('scripts/units/new-unit.sh'));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toContain('--with-ollama');
  });

  it('passes the suggested port as --port-offset (port - 8080)', () => {
    expect(portOffsetForSuggestedPort(8081)).toBe(1);
    expect(portOffsetForSuggestedPort(8084)).toBe(4);
    expect(portOffsetForSuggestedPort(8179)).toBe(99);
    const cmds = buildHostUnitCommands({ ...base, port: 8084 });
    expect(cmds).toContain('scripts/units/new-unit.sh career --profile career --hostname career.allerac.ai --port-offset 4 --with-ollama\n');
    expect(cmds).toContain('curl -s http://localhost:8084/api/v1/version');
    expect(buildCloudflareInstructions({ ...base, port: 8084 })).toContain('http://localhost:8084');
    const priv = buildHostUnitCommands({ ...base, profile: 'personal', port: 8082, mode: 'private' });
    expect(priv).toContain('--hostname career.allerac.ai --port-offset 2 --with-ollama');
  });

  it('does not pass or show a port that new-unit.sh cannot use', () => {
    for (const port of [8080, 8180, 9000]) expect(portOffsetForSuggestedPort(port)).toBeNull();
    const cmds = buildHostUnitCommands({ ...base, port: 9000 });
    expect(cmds).not.toContain('--port-offset');
    expect(cmds).not.toContain('localhost:9000');
    expect(cmds).toContain('APP_PORT');
    const cf = buildCloudflareInstructions({ ...base, port: 9000 });
    expect(cf).not.toContain('localhost:9000');
    expect(cf).toContain('<APP_PORT>');
  });
});

