/**
 * Pure validators, command builders, and SSRF IP/domain checks for the V1.1
 * semi-automatic New unit app (/new-unit). No network, shell, or Node built-ins
 * so both client components and server routes can import this module safely.
 */

export const ALLOWED_UNIT_PROFILES = [
  'openworld',
  'alleracweb',
  'academy',
  'career',
  'personal',
  'all',
] as const;

export type UnitProfile = (typeof ALLOWED_UNIT_PROFILES)[number];

export const DEFAULT_UNIT_DOMAIN = 'allerac.ai';
export const DEFAULT_NEW_UNIT_START_PORT = 8081;
export const MIN_UNIT_PORT = 1024;
export const MAX_UNIT_PORT = 65535;

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,30}$/;
const DNS_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const ALL_DIGITS_RE = /^[0-9]+$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const FORBIDDEN_HOST_SUFFIXES = ['.localhost', '.local', '.internal'];

export function isAllowedUnitProfile(value: string): value is UnitProfile {
  return (ALLOWED_UNIT_PROFILES as readonly string[]).includes(value);
}

/**
 * Validates a Unit slug against scripts/units/new-unit.sh rules and the current
 * inventory snapshot. Returns an error message or null when valid.
 */
export function validateUnitSlug(
  slug: string,
  existingSlugs: readonly string[] = [],
): string | null {
  if (!slug || slug.trim().length === 0) {
    return 'Enter a unit slug.';
  }
  if (!SLUG_RE.test(slug)) {
    return 'Use lowercase letters, digits, "-" or "_", starting with a letter or digit, max 31 characters.';
  }
  if (slug.startsWith('allerac')) {
    return '"allerac" names are reserved for the primary Unit.';
  }
  const normalized = slug.toLowerCase();
  if (existingSlugs.some((existing) => existing.toLowerCase() === normalized)) {
    return `A Unit named "${slug}" already exists on this server.`;
  }
  return null;
}

/**
 * Validates a public DNS FQDN for a Unit. Rejects schemes, paths, ports, auth,
 * whitespace, uppercase, IP literals, localhost, *.localhost, *.local, *.internal,
 * and duplicates already present in the inventory snapshot.
 */
export function validateUnitHostname(
  hostname: string,
  existingHostnames: readonly string[] = [],
): string | null {
  if (!hostname || hostname.trim().length === 0) {
    return 'Enter a public hostname.';
  }
  if (hostname.length > 253) {
    return 'Hostname must be 253 characters or fewer.';
  }
  if (/[\s/:@?#\\]/.test(hostname) || hostname !== hostname.toLowerCase()) {
    return 'Use a lowercase DNS hostname without scheme, port, or path (e.g. website.allerac.ai).';
  }
  if (hostname === 'localhost' || FORBIDDEN_HOST_SUFFIXES.some((s) => hostname.endsWith(s))) {
    return 'Local or internal hostnames are not allowed.';
  }
  if (IPV4_RE.test(hostname)) {
    return 'Use a DNS hostname, not an IP address.';
  }

  const labels = hostname.split('.');
  if (labels.length < 2) {
    return 'Enter a fully qualified domain name (e.g. website.allerac.ai).';
  }
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) {
      return 'Each hostname label must be 1-63 lowercase letters, digits, or "-", not starting or ending with "-".';
    }
  }
  // TLD must not be all digits (prevents numeric/IP-like hostnames).
  if (ALL_DIGITS_RE.test(labels[labels.length - 1])) {
    return 'Use a valid DNS hostname, not a numeric address.';
  }

  if (existingHostnames.some((existing) => existing.toLowerCase() === hostname)) {
    return `A Unit with hostname "${hostname}" already exists on this server.`;
  }
  return null;
}

export function validateUnitPort(value: number | string): { port: number | null; error: string | null } {
  const raw = typeof value === 'string' ? value.trim() : String(value);
  if (!/^[0-9]{4,5}$/.test(raw)) {
    return { port: null, error: `Enter a port number between ${MIN_UNIT_PORT} and ${MAX_UNIT_PORT}.` };
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < MIN_UNIT_PORT || port > MAX_UNIT_PORT) {
    return { port: null, error: `Enter a port number between ${MIN_UNIT_PORT} and ${MAX_UNIT_PORT}.` };
  }
  return { port, error: null };
}

/**
 * Returns the first free port starting at startPort (default 8081) within 1024..65535.
 */
export function suggestNextPort(
  usedPorts: readonly number[],
  startPort: number = DEFAULT_NEW_UNIT_START_PORT,
): number {
  const used = new Set(
    usedPorts.filter((p) => Number.isInteger(p) && p >= MIN_UNIT_PORT && p <= MAX_UNIT_PORT),
  );
  const start = Math.max(MIN_UNIT_PORT, Math.min(MAX_UNIT_PORT, Math.trunc(startPort)));
  for (let p = start; p <= MAX_UNIT_PORT; p += 1) {
    if (!used.has(p)) return p;
  }
  for (let p = MIN_UNIT_PORT; p < start; p += 1) {
    if (!used.has(p)) return p;
  }
  return DEFAULT_NEW_UNIT_START_PORT;
}

/**
 * Parses ALLERAC_V1_NEW_UNIT_ALLOWED_DOMAINS (comma-separated) with a safe
 * default of ["allerac.ai"]. Invalid entries are ignored; falls back to default
 * if no valid entries remain.
 */
export function parseAllowedDetectDomains(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const raw = env.ALLERAC_V1_NEW_UNIT_ALLOWED_DOMAINS;
  if (!raw || raw.trim().length === 0) {
    return [DEFAULT_UNIT_DOMAIN];
  }
  const domains: string[] = [];
  for (const part of raw.split(',')) {
    const candidate = part.trim().toLowerCase().replace(/^\.+/, '');
    if (validateUnitHostname(candidate) === null && !domains.includes(candidate)) {
      domains.push(candidate);
    }
  }
  return domains.length > 0 ? domains : [DEFAULT_UNIT_DOMAIN];
}

/**
 * Returns true only when hostname is a valid FQDN and a subdomain of one of the
 * allowed domains (e.g. "website.allerac.ai" for allowed domain "allerac.ai").
 */
export function isAllowedDetectHostname(
  hostname: string,
  allowedDomains: readonly string[],
): boolean {
  if (validateUnitHostname(hostname) !== null) return false;
  return allowedDomains.some((domain) => {
    const suffix = `.${domain.toLowerCase()}`;
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  });
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const match = IPV4_RE.exec(ip);
  if (!match) return null;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isForbiddenIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  const ip = raw.toLowerCase().split('%')[0];
  if (!ip.includes(':')) return null;

  // Handle dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1)
  let normalized = ip;
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${ip.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const parts = side.split(':');
    const nums: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      nums.push(parseInt(part, 16));
    }
    return nums;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * SSRF IP filter. Returns true (forbidden) for loopback, private, link-local,
 * multicast, unspecified, CGNAT, unique-local, mapped/translated private IPv4,
 * or any unparseable address (fail-closed).
 */
export function isForbiddenIpAddress(ip: string): boolean {
  if (typeof ip !== 'string' || ip.trim().length === 0) return true;
  const trimmed = ip.trim();

  const ipv4 = parseIpv4Octets(trimmed);
  if (ipv4) return isForbiddenIpv4Octets(ipv4);

  const groups = parseIpv6Groups(trimmed);
  if (!groups) return true; // fail-closed on unparseable addresses

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  // :: (unspecified) and ::1 (loopback)
  const firstSixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (firstSixZero && g6 === 0 && (g7 === 0 || g7 === 1)) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isForbiddenIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isForbiddenIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isForbiddenIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  // ::/96 deprecated IPv4-compatible
  if (firstSixZero && (g6 !== 0 || g7 > 1)) {
    return isForbiddenIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }

  // fc00::/7 unique-local
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 deprecated site-local
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((g0 & 0xff00) === 0xff00) return true;
  // 100::/64 discard-only
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // 2001:db8::/32 documentation
  if (g0 === 0x2001 && g1 === 0x0db8) return true;

  return false;
}

/** Base host port of the primary Unit; new-unit.sh uses APP_PORT = 8080 + offset. */
export const NEW_UNIT_APP_PORT_BASE = 8080;

/**
 * The --port-offset that makes new-unit.sh bind the suggested app port, or null
 * when the port cannot be requested (new-unit.sh accepts offsets 1..99 only).
 */
export function portOffsetForSuggestedPort(port: number): number | null {
  if (!Number.isInteger(port)) return null;
  const offset = port - NEW_UNIT_APP_PORT_BASE;
  return offset >= 1 && offset <= 99 ? offset : null;
}

/**
 * Local check after start. When the suggested port cannot be passed to
 * new-unit.sh, the script picks the port itself, so point at the APP_PORT it
 * wrote to the Unit .env instead of showing a port that will not be used.
 */
function verifyCurl(port: number): string {
  if (portOffsetForSuggestedPort(port) !== null) return `curl -s http://localhost:${port}/api/v1/version`;
  return `# Check the port new-unit.sh chose: curl -s http://localhost:<APP_PORT>/api/v1/version (APP_PORT is in .env)`;
}

function portOffsetFlag(port: number): string {
  const offset = portOffsetForSuggestedPort(port);
  return offset === null ? '' : ` --port-offset ${offset}`;
}

export interface NewUnitCommandParams {
  slug: string;
  profile: UnitProfile;
  hostname: string;
  port: number;
  /** Access mode of the new Unit. Omitted or 'public' keeps the V1.1 output. */
  mode?: NewUnitAccessMode;
}

export type NewUnitAccessMode = 'public' | 'private';

export const NEW_UNIT_MODE_DESCRIPTIONS: Record<NewUnitAccessMode, string> = {
  public: 'Open to visitors through an API key or embedded widget (e.g. website chat).',
  private: 'Login-only workspace for your team. Invited members get private chats, team chats, and shared files.',
};

function isNewUnitAccessMode(value: unknown): value is NewUnitAccessMode {
  return value === undefined || value === 'public' || value === 'private';
}

/**
 * Generates copy-ready bash commands to create and start the Unit on the host server.
 * Re-validates every parameter so unvalidated strings can never be interpolated.
 */
export function buildHostUnitCommands(params: NewUnitCommandParams): string {
  const slugErr = validateUnitSlug(params.slug);
  if (slugErr) throw new Error(slugErr);
  if (!isAllowedUnitProfile(params.profile)) throw new Error('Invalid profile.');
  const hostErr = validateUnitHostname(params.hostname);
  if (hostErr) throw new Error(hostErr);
  const { port, error: portErr } = validateUnitPort(params.port);
  if (portErr || port === null) throw new Error(portErr ?? 'Invalid port.');

  if (!isNewUnitAccessMode(params.mode)) throw new Error('Invalid mode.');

  const { slug, profile, hostname } = params;
  if (params.mode === 'private') {
    // Private Units keep the local Ollama so the budget fallback works out of the box.
    const create = `scripts/units/new-unit.sh ${slug} --profile ${profile} --hostname ${hostname}${portOffsetFlag(port)} --with-ollama`;
    return [
      '# 1. Update the primary repo and preview the Unit plan (dry run)',
      'cd ~/allerac-one',
      'git fetch origin',
      `${create} --dry-run`,
      '',
      '# 2. Create the Unit worktree, branch, and .env (fresh secrets)',
      create,
      '',
      '# 3. Enable Private Unit mode in the Unit .env (added only once)',
      `cd ~/allerac-units/${slug}`,
      "grep -q '^ALLERAC_UNIT_MODE=' .env || echo 'ALLERAC_UNIT_MODE=private' >> .env",
      "grep -q '^ALLERAC_V2_PRIVATE_UNITS_ENABLED=' .env || echo 'ALLERAC_V2_PRIVATE_UNITS_ENABLED=true' >> .env",
      "grep -q '^EMBEDDING_PROVIDER=' .env || echo 'EMBEDDING_PROVIDER=ollama' >> .env",
      '',
      '# 4. Inspect services, start the Unit, and verify locally',
      'docker compose config --services',
      'docker compose up -d --build',
      verifyCurl(port),
    ].join('\n');
  }
  return [
    '# 1. Update the primary repo and preview the Unit plan (dry run)',
    'cd ~/allerac-one',
    'git fetch origin',
    `scripts/units/new-unit.sh ${slug} --profile ${profile} --hostname ${hostname}${portOffsetFlag(port)} --with-ollama --dry-run`,
    '',
    '# 2. Create the Unit worktree, branch, and .env (fresh secrets)',
    `scripts/units/new-unit.sh ${slug} --profile ${profile} --hostname ${hostname}${portOffsetFlag(port)} --with-ollama`,
    '',
    '# 3. Inspect services, start the Unit, and verify locally',
    `cd ~/allerac-units/${slug}`,
    'docker compose config --services',
    'docker compose up -d --build',
    verifyCurl(port),
  ].join('\n');
}

export interface PrivateHandoffStep {
  title: string;
  detail: string;
  /** Path on the new Unit, when the step opens a page there. */
  path?: string;
}

/**
 * Section 4 (Handoff) steps for a Private Unit. Replaces the public API key step.
 * Re-validates the hostname so it can be shown safely.
 */
export function buildPrivateHandoffSteps(hostname: string): PrivateHandoffStep[] {
  const hostErr = validateUnitHostname(hostname);
  if (hostErr) throw new Error(hostErr);
  return [
    {
      title: 'Sign in as the admin',
      detail: `Open https://${hostname}/login and sign in with the admin account of the new Unit.`,
      path: '/login',
    },
    {
      title: 'Invite the first teammates',
      detail: 'Open Members to invite teammates. Each invite is a one-time link that expires after 72 hours; share it privately.',
      path: '/members',
    },
    {
      title: 'Start collaborating',
      detail: 'Open Team to create team chats and share files in Knowledge. Files are searchable by the whole team as soon as they are uploaded.',
      path: '/team',
    },
  ];
}

/**
 * Generates copy-ready Cloudflare Zero Trust + DNS exposure steps matching
 * docs/operations/multi-unit.md. Re-validates every parameter.
 */
export function buildCloudflareInstructions(params: {
  hostname: string;
  port: number;
  slug?: string;
}): string {
  const hostErr = validateUnitHostname(params.hostname);
  if (hostErr) throw new Error(hostErr);
  const { port, error: portErr } = validateUnitPort(params.port);
  if (portErr || port === null) throw new Error(portErr ?? 'Invalid port.');
  if (params.slug !== undefined) {
    const slugErr = validateUnitSlug(params.slug);
    if (slugErr) throw new Error(slugErr);
  }

  const { hostname, slug } = params;
  const dotIdx = hostname.indexOf('.');
  const subdomain = hostname.slice(0, dotIdx);
  const domain = hostname.slice(dotIdx + 1);
  const envPath = slug ? `~/allerac-units/${slug}/.env` : 'the Unit .env';

  return [
    '1. Open Cloudflare Zero Trust -> Networks -> Tunnels -> select the host tunnel.',
    '   (One tunnel serves every Unit; do not start a second cloudflared.)',
    '2. Under Public hostnames -> Add a public hostname:',
    `   - Subdomain: ${subdomain}`,
    `   - Domain:    ${domain}`,
    portOffsetForSuggestedPort(port) !== null
      ? `   - Service:   http://localhost:${port}`
      : '   - Service:   http://localhost:<APP_PORT> (APP_PORT in the Unit .env)',
    `3. Confirm DNS has a CNAME / tunnel route for ${hostname} pointing to the host tunnel.`,
    `4. In ${envPath}, set the public URLs and restart the Unit:`,
    `   APP_URL=https://${hostname}`,
    `   NEXT_PUBLIC_API_URL=https://${hostname}`,
    '   docker compose up -d',
  ].join('\n');
}
