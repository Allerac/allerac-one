/** @jest-environment node */
/**
 * V2.1 Control Plane Bridge — Batch 1 Tests
 *
 * Covers:
 * - Keyring SHA-256 verification, constant-time comparison, mtime hot-reload, fail-closed
 * - Real internal HTTP listener (ephemeral port 0): auth, scope, proxy headers, Private Unit wall, 413 body limit, audit
 * - writeControlPlaneAudit firing when only ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED=true
 * - Bridge client anti-SSRF, redirect: 'error', X-Allerac-Admin overwrite, live round-trip
 * - Unified /spend aggregation (live + snapshot fallback) & remote /agents/<unit> Overview + unenrolled read-only state
 * - scripts/units/control-plane-enroll.sh smoke test (no token leaks, Private Unit read-only)
 */

import { execFile } from 'child_process';
import { mkdtemp, readFile, rename, rm, utimes, writeFile } from 'fs/promises';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const mockPoolQuery = jest.fn();

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
  },
}));

import {
  clearKeyringCache,
  getControlPlaneUnitCredential,
  sha256Hex,
  verifyUnitBridgeToken,
} from '@/app/lib/control-plane-keyring';
import {
  type BridgeOverviewPayload,
  type BridgeSpendPayload,
  createControlPlaneBridgeServer,
} from '@/app/lib/control-plane-bridge-server';
import {
  fetchUnitBridgeHealth,
  fetchUnitBridgeSpend,
} from '@/app/lib/control-plane-bridge-client';
import { type ControlPlaneAuditEntry, writeControlPlaneAudit } from '@/app/lib/v1-control-plane';
import type { UnitsInventoryResult } from '@/app/lib/units-inventory';
import { getSpendSummary } from '@/app/lib/v1-system-apps';
import { loadAgentHeaderData, loadAgentOverviewData } from '@/app/lib/v1-agent-page';

const READ_TOKEN = 'test-read-token-32-bytes-minimum-len-aaa111';
const WRITE_TOKEN = 'test-write-token-32-bytes-minimum-len-bbb222';
const ROTATED_READ_TOKEN = 'test-rotated-read-token-32-bytes-ccc333';

function makeInventory(units: Array<{
  name: string;
  role: 'main' | 'unit';
  mode?: 'public' | 'private';
  monthUsd?: number;
  todayUsd?: number;
}>): UnitsInventoryResult {
  return {
    available: true,
    path: '/tmp/units-inventory.json',
    inventory: {
      schemaVersion: 1,
      server: 'edinburgh',
      generatedAt: '2026-12-28T10:00:00.000Z',
      droppedUnits: 0,
      units: units.map((u) => ({
        name: u.name,
        role: u.role,
        profile: 'public',
        appPort: 8081,
        hostname: `${u.name}.allerac.ai`,
        branch: 'main',
        commit: 'e7c3fc7',
        status: 'running',
        worktree: `/home/allerac/allerac-units/${u.name}`,
        containers: [],
        lastBackup: null,
        probe: { reachable: true, release: 'v2.1.0', commit: 'e7c3fc7', builtAt: '2026-12-28T00:00:00.000Z' },
        spend:
          u.monthUsd != null
            ? {
              last24hUsd: u.todayUsd ?? 0,
              todayUsd: u.todayUsd ?? 0,
              monthUsd: u.monthUsd,
              monthRequests: 42,
              providers: [],
            }
            : null,
        mode: u.mode ?? 'public',
      })),
    },
  };
}

async function listenEphemeral(server: http.Server): Promise<{ port: number; close: () => Promise<void> }> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function rawHttpRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  },
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('V2.1 Control Plane Bridge — Batch 1', () => {
  let tmpDir: string;
  const origEnv = { ...process.env };

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'allerac-cp-bridge-'));
    clearKeyringCache();
    mockPoolQuery.mockReset();
    process.env = { ...origEnv };
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    clearKeyringCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('Keyring loader & SHA-256 verification', () => {
    it('fails closed when keyring file is missing or malformed', async () => {
      const resMissing = await verifyUnitBridgeToken(READ_TOKEN, 'read', { dir: tmpDir });
      expect(resMissing).toEqual({ ok: false, reason: 'missing_keyring' });

      await writeFile(path.join(tmpDir, 'unit-bridge-hashes.json'), '{bad json', 'utf8');
      const resMalformed = await verifyUnitBridgeToken(READ_TOKEN, 'read', { dir: tmpDir });
      expect(resMalformed).toEqual({ ok: false, reason: 'missing_keyring' });
    });

    it('verifies read and write scopes strictly and hot-reloads on atomic mv', async () => {
      const hashesPath = path.join(tmpDir, 'unit-bridge-hashes.json');
      await writeFile(
        hashesPath,
        JSON.stringify({
          schemaVersion: 1,
          unit: 'openworld',
          read: [sha256Hex(READ_TOKEN)],
          write: [sha256Hex(WRITE_TOKEN)],
        }),
        'utf8',
      );

      expect(await verifyUnitBridgeToken(READ_TOKEN, 'read', { dir: tmpDir })).toEqual({ ok: true, scope: 'read' });
      expect(await verifyUnitBridgeToken(WRITE_TOKEN, 'write', { dir: tmpDir })).toEqual({ ok: true, scope: 'write' });
      expect(await verifyUnitBridgeToken(READ_TOKEN, 'write', { dir: tmpDir })).toEqual({
        ok: false,
        reason: 'insufficient_scope',
      });
      expect(await verifyUnitBridgeToken('wrong-token-1234567890abcdef', 'read', { dir: tmpDir })).toEqual({
        ok: false,
        reason: 'invalid_token',
      });

      // Atomic rotation via tmp file + rename + bumped mtime
      const rotatedTmp = path.join(tmpDir, '.rotated.tmp');
      await writeFile(
        rotatedTmp,
        JSON.stringify({
          schemaVersion: 1,
          unit: 'openworld',
          read: [sha256Hex(ROTATED_READ_TOKEN)],
          write: [],
        }),
        'utf8',
      );
      const future = new Date(Date.now() + 5000);
      await utimes(rotatedTmp, future, future);
      await rename(rotatedTmp, hashesPath);

      expect(await verifyUnitBridgeToken(READ_TOKEN, 'read', { dir: tmpDir })).toEqual({
        ok: false,
        reason: 'invalid_token',
      });
      expect(await verifyUnitBridgeToken(ROTATED_READ_TOKEN, 'read', { dir: tmpDir })).toEqual({
        ok: true,
        scope: 'read',
      });
    });
  });

  describe('writeControlPlaneAudit flag fix', () => {
    it('writes audit row when only ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED=true', async () => {
      delete process.env.ALLERAC_V1_CONTROL_PLANE_ENABLED;
      process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'true';
      mockPoolQuery.mockResolvedValue({ rows: [] });

      await writeControlPlaneAudit({
        principalId: null,
        keyId: null,
        adminRef: 'control-plane:admin@allerac.ai',
        scope: 'bridge:read',
        operation: 'GET /bridge/v1/health',
        target: 'openworld',
        outcome: 'ok',
        httpStatus: 200,
        requestId: 'req-123',
      });

      expect(mockPoolQuery).toHaveBeenCalledTimes(1);
      expect(String(mockPoolQuery.mock.calls[0][0])).toContain('INSERT INTO control_plane_audit_log');
    });
  });

  describe('Internal bridge HTTP server (ephemeral port)', () => {
    it('enforces Bearer auth, scope, forbidden proxy headers, body limit, and audits every call', async () => {
      await writeFile(
        path.join(tmpDir, 'unit-bridge-hashes.json'),
        JSON.stringify({
          schemaVersion: 1,
          unit: 'openworld',
          read: [sha256Hex(READ_TOKEN)],
          write: [sha256Hex(WRITE_TOKEN)],
        }),
        'utf8',
      );

      const auditEntries: ControlPlaneAuditEntry[] = [];
      const server = createControlPlaneBridgeServer({
        keyringDir: tmpDir,
        maxBodyBytes: 128,
        env: { ALLERAC_UNIT: 'openworld', ALLERAC_UNIT_MODE: 'public' },
        handlers: {
          writeAudit: async (entry) => {
            auditEntries.push(entry);
          },
          getHealth: async () => ({
            unit: 'openworld',
            mode: 'public',
            version: 'v2.1.0',
            commit: 'e7c3fc7',
            uptimeSeconds: 99,
            timestamp: '2026-12-28T10:00:00.000Z',
          }),
        },
      });

      const { port, close } = await listenEphemeral(server);
      try {
        // Missing token -> 401
        const noAuth = await rawHttpRequest(port, { path: '/bridge/v1/health' });
        expect(noAuth.status).toBe(401);

        // Wrong token -> 401
        const badAuth = await rawHttpRequest(port, {
          path: '/bridge/v1/health',
          headers: { Authorization: 'Bearer invalid-token-1234567890abcdef' },
        });
        expect(badAuth.status).toBe(401);

        // Wrong scope (read token on POST) -> 403
        const wrongScope = await rawHttpRequest(port, {
          method: 'POST',
          path: '/bridge/v1/health',
          headers: { Authorization: `Bearer ${READ_TOKEN}` },
        });
        expect(wrongScope.status).toBe(403);

        // Forbidden proxy headers -> 403
        for (const hdr of ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'forwarded']) {
          const proxyRes = await rawHttpRequest(port, {
            path: '/bridge/v1/health',
            headers: {
              Authorization: `Bearer ${READ_TOKEN}`,
              [hdr]: '203.0.113.10',
            },
          });
          expect(proxyRes.status).toBe(403);
        }

        // Body limit exceeded -> 413
        const tooBig = await rawHttpRequest(port, {
          method: 'POST',
          path: '/bridge/v1/health',
          headers: {
            Authorization: `Bearer ${WRITE_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: 'x'.repeat(256),
        });
        expect(tooBig.status).toBe(413);

        // Valid GET /bridge/v1/health -> 200
        const okRes = await rawHttpRequest(port, {
          path: '/bridge/v1/health',
          headers: {
            Authorization: `Bearer ${READ_TOKEN}`,
            'X-Allerac-Admin': 'control-plane:owner@allerac.ai',
          },
        });
        expect(okRes.status).toBe(200);
        expect(okRes.headers['cache-control']).toBe('no-store');
        const parsed = JSON.parse(okRes.body) as { ok: boolean; data: { unit: string; mode: string } };
        expect(parsed.ok).toBe(true);
        expect(parsed.data.unit).toBe('openworld');

        // Audit recorded all calls including the valid adminRef
        expect(auditEntries.length).toBeGreaterThanOrEqual(8);
        expect(auditEntries[auditEntries.length - 1]?.adminRef).toBe('control-plane:owner@allerac.ai');
        expect(auditEntries[auditEntries.length - 1]?.outcome).toBe('ok');
      } finally {
        await close();
      }
    });

    it('enforces Private Unit hard wall: aggregate telemetry + activeMemberCount only, zero writes', async () => {
      await writeFile(
        path.join(tmpDir, 'unit-bridge-hashes.json'),
        JSON.stringify({
          schemaVersion: 1,
          unit: 'family',
          read: [sha256Hex(READ_TOKEN)],
          write: [sha256Hex(WRITE_TOKEN)], // Even if a write hash existed, private guard blocks writes!
        }),
        'utf8',
      );

      const server = createControlPlaneBridgeServer({
        keyringDir: tmpDir,
        env: {
          ALLERAC_UNIT: 'family',
          ALLERAC_UNIT_MODE: 'private',
          ALLERAC_V2_PRIVATE_UNITS_ENABLED: 'true',
        },
        handlers: {
          writeAudit: async () => undefined,
          getOverview: async () => ({
            unit: 'family',
            mode: 'private',
            currentModel: null,
            pause: { paused: false, customMessage: null, updatedAt: null },
            health: {
              status: 'running',
              reachable: true,
              activeReleaseVersion: null,
              version: 'v2.1.0',
              commit: 'e7c3fc7',
            },
            spend: {
              todayUsd: 0.12,
              monthUsd: 3.45,
              budgetUsd: 20,
              projectedMonthUsd: 4.1,
              avgCostPerConversation: null,
              timeZone: 'UTC',
            },
            activity: {
              conversationsToday: 0,
              conversations7d: 0,
              daily7d: [],
              avgResponseMs: 320,
              errorRatePct: 0,
            },
            recentConversations: [],
            activeMemberCount: 5,
            alerts: [],
          }),
        },
      });

      const { port, close } = await listenEphemeral(server);
      try {
        // Overview allowed, returns recentConversations: [] and activeMemberCount: 5
        const ovRes = await rawHttpRequest(port, {
          path: '/bridge/v1/overview',
          headers: { Authorization: `Bearer ${READ_TOKEN}` },
        });
        expect(ovRes.status).toBe(200);
        const ovBody = JSON.parse(ovRes.body) as { ok: boolean; data: BridgeOverviewPayload };
        expect(ovBody.data.mode).toBe('private');
        expect(ovBody.data.recentConversations).toEqual([]);
        expect(ovBody.data.activeMemberCount).toBe(5);

        // Any write method blocked with 403 even with write token
        const writeRes = await rawHttpRequest(port, {
          method: 'PUT',
          path: '/bridge/v1/overview',
          headers: { Authorization: `Bearer ${WRITE_TOKEN}` },
        });
        expect(writeRes.status).toBe(403);

        // Non-telemetry path blocked with 403
        const contentRes = await rawHttpRequest(port, {
          path: '/bridge/v1/monitor/conversations',
          headers: { Authorization: `Bearer ${READ_TOKEN}` },
        });
        expect(contentRes.status).toBe(403);
      } finally {
        await close();
      }
    });
  });

  describe('Bridge client anti-SSRF, redirect: error, and live round-trip', () => {
    it('rejects invalid slugs and unknown units without calling fetch', async () => {
      const fetchSpy = jest.fn();
      const env = { ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED: 'true' };
      const inv = makeInventory([
        { name: 'main', role: 'main' },
        { name: 'openworld', role: 'unit' },
      ]);

      const badSlug = await fetchUnitBridgeHealth('../etc/passwd', 'admin-1', {
        env,
        keyringDir: tmpDir,
        inventory: inv,
        fetchImpl: fetchSpy as unknown as typeof fetch,
      });
      expect(badSlug).toMatchObject({ ok: false, kind: 'invalid_unit' });

      const unknown = await fetchUnitBridgeHealth('evil-unit', 'admin-1', {
        env,
        keyringDir: tmpDir,
        inventory: inv,
        fetchImpl: fetchSpy as unknown as typeof fetch,
      });
      expect(unknown).toMatchObject({ ok: false, kind: 'unknown_unit' });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('sends redirect: error, overwrites X-Allerac-Admin, and talks to a live bridge server', async () => {
      await writeFile(
        path.join(tmpDir, 'unit-bridge-hashes.json'),
        JSON.stringify({
          schemaVersion: 1,
          unit: 'openworld',
          read: [sha256Hex(READ_TOKEN)],
        }),
        'utf8',
      );

      let receivedAdminHeader: string | undefined;
      const server = createControlPlaneBridgeServer({
        keyringDir: tmpDir,
        env: { ALLERAC_UNIT: 'openworld', ALLERAC_UNIT_MODE: 'public' },
        handlers: {
          writeAudit: async (entry) => {
            receivedAdminHeader = entry.adminRef ?? undefined;
          },
          getSpend: async (month) => ({
            unit: 'openworld',
            mode: 'public',
            timeZone: 'UTC',
            month: month ?? '2026-12',
            todayUsd: 1.25,
            monthUsd: 12.5,
            projectedMonthUsd: 14.0,
            budgetUsd: 50,
            calls: 100,
            unpricedCalls: 0,
            daily: [{ day: '2026-12-28', usd: 1.25, calls: 10 }],
            byModel: [],
            byDomain: [],
          }),
        },
      });

      const { port, close } = await listenEphemeral(server);
      try {
        await writeFile(
          path.join(tmpDir, 'control-plane-tokens.json'),
          JSON.stringify({
            schemaVersion: 1,
            units: {
              openworld: { read: READ_TOKEN, host: '127.0.0.1', port },
            },
          }),
          'utf8',
        );

        let capturedInit: RequestInit | undefined;
        const wrappedFetch: typeof fetch = (input, init) => {
          capturedInit = init;
          return fetch(input, init);
        };

        const inv = makeInventory([
          { name: 'main', role: 'main' },
          { name: 'openworld', role: 'unit' },
        ]);

        const res = await fetchUnitBridgeSpend('openworld', 'owner@allerac.ai', {
          env: { ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED: 'true' },
          keyringDir: tmpDir,
          inventory: inv,
          month: '2026-12',
          fetchImpl: wrappedFetch,
        });

        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.data.monthUsd).toBe(12.5);
          expect(res.data.todayUsd).toBe(1.25);
        }
        expect(capturedInit?.redirect).toBe('error');
        expect(receivedAdminHeader).toBe('control-plane:owner@allerac.ai');
      } finally {
        await close();
      }
    });
  });

  describe('Unified /spend and remote /agents/<unit> Overview', () => {
    it('aggregates live bridge spend + snapshot fallback in getSpendSummary', async () => {
      await writeFile(
        path.join(tmpDir, 'unit-bridge-hashes.json'),
        JSON.stringify({
          schemaVersion: 1,
          unit: 'openworld',
          read: [sha256Hex(READ_TOKEN)],
        }),
        'utf8',
      );

      const server = createControlPlaneBridgeServer({
        keyringDir: tmpDir,
        env: { ALLERAC_UNIT: 'openworld', ALLERAC_UNIT_MODE: 'public' },
        handlers: {
          writeAudit: async () => undefined,
          getSpend: async (): Promise<BridgeSpendPayload> => ({
            unit: 'openworld',
            mode: 'public',
            timeZone: 'UTC',
            month: '2026-12',
            todayUsd: 2.0,
            monthUsd: 10.0,
            projectedMonthUsd: 11.0,
            budgetUsd: 30,
            calls: 25,
            unpricedCalls: 1,
            daily: [{ day: '2026-12-28', usd: 2.0, calls: 5 }],
            byModel: [],
            byDomain: [],
          }),
        },
      });

      const { port, close } = await listenEphemeral(server);
      try {
        await writeFile(
          path.join(tmpDir, 'control-plane-tokens.json'),
          JSON.stringify({
            schemaVersion: 1,
            units: {
              openworld: { read: READ_TOKEN, host: '127.0.0.1', port },
              // 'tutor' is intentionally NOT enrolled -> falls back to inventory snapshot
            },
          }),
          'utf8',
        );

        const invPath = path.join(tmpDir, 'units-inventory.json');
        const inv = makeInventory([
          { name: 'main', role: 'main' },
          { name: 'openworld', role: 'unit', monthUsd: 9.0, todayUsd: 1.0 },
          { name: 'tutor', role: 'unit', monthUsd: 4.5, todayUsd: 0.5 },
        ]);
        if (inv.available) {
          await writeFile(invPath, JSON.stringify(inv.inventory), 'utf8');
        }

        process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'true';
        process.env.ALLERAC_CONTROL_PLANE_KEYRING_DIR = tmpDir;
        process.env.ALLERAC_UNITS_INVENTORY_DIR = tmpDir;

        // Mock local main DB queries (totals, daily, agents, recon)
        mockPoolQuery
          .mockResolvedValueOnce({ rows: [{ today_usd: 1.0, month_usd: 5.0, unpriced_calls: 0 }] })
          .mockResolvedValueOnce({ rows: [{ day: '2026-12-28', usd: 1.0, calls: 3 }] })
          .mockResolvedValueOnce({ rows: [{ domain_slug: 'main', month_usd: 5.0, today_usd: 1.0, calls: 3, unpriced_calls: 0, budget_usd: 20 }] })
          .mockResolvedValueOnce({ rows: [] });

        const summary = await getSpendSummary({
          month: '2026-12',
          now: new Date('2026-12-28T12:00:00Z'),
          adminRef: 'admin-1',
        });

        // Grand total: main (5.0) + openworld live (10.0) + tutor snapshot (4.5) = 19.5
        expect(summary.monthUsd).toBeCloseTo(19.5, 4);
        expect(summary.todayUsd).toBeCloseTo(3.5, 4);
        expect(summary.units).toHaveLength(3);
        expect(summary.units?.find((u) => u.unit === 'openworld')?.source).toBe('bridge');
        expect(summary.units?.find((u) => u.unit === 'tutor')?.source).toBe('snapshot');
      } finally {
        await close();
      }
    });

    it('returns unenrolled read-only bridge state for unenrolled remote Unit on /agents/<unit>', async () => {
      const invPath = path.join(tmpDir, 'units-inventory.json');
      const inv = makeInventory([
        { name: 'main', role: 'main' },
        { name: 'tutor', role: 'unit', monthUsd: 4.5, todayUsd: 0.5 },
      ]);
      if (inv.available) {
        await writeFile(invPath, JSON.stringify(inv.inventory), 'utf8');
      }

      process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'true';
      process.env.ALLERAC_CONTROL_PLANE_KEYRING_DIR = tmpDir;
      process.env.ALLERAC_UNITS_INVENTORY_DIR = tmpDir;

      const header = await loadAgentHeaderData('tutor', 'admin-1', 'owner@allerac.ai');
      const overview = await loadAgentOverviewData('tutor', 'owner@allerac.ai');

      expect(header.bridge?.isRemoteUnit).toBe(true);
      expect(header.bridge?.status).toBe('unenrolled');
      expect(overview.bridge?.isRemoteUnit).toBe(true);
      expect(overview.bridge?.status).toBe('unenrolled');
      expect(overview.recentConversations).toEqual([]);
      expect(overview.alerts[0]).toContain('not enrolled');
    });
  });

  describe('scripts/units/control-plane-enroll.sh smoke test', () => {
    it('enrolls Public and Private Units without leaking tokens to stdout/stderr', async () => {
      const scriptPath = path.resolve(process.cwd(), 'scripts/units/control-plane-enroll.sh');
      const mainDir = path.join(tmpDir, 'main-keyring');
      const pubDir = path.join(tmpDir, 'openworld-keyring');
      const privDir = path.join(tmpDir, 'family-keyring');

      // 1. Enroll Public Unit
      const pubRun = await execFileAsync('bash', [
        scriptPath,
        'enroll',
        'openworld',
        '--public',
        '--main-keyring-dir',
        mainDir,
        '--unit-keyring-dir',
        pubDir,
        '--no-chown',
      ]);

      const mainJson = JSON.parse(await readFile(path.join(mainDir, 'control-plane-tokens.json'), 'utf8')) as {
        units: Record<string, { read: string; write?: string }>;
      };
      const pubRead = mainJson.units.openworld.read;
      const pubWrite = mainJson.units.openworld.write;
      expect(pubRead.length).toBeGreaterThanOrEqual(32);
      expect(pubWrite?.length).toBeGreaterThanOrEqual(32);
      expect(pubRun.stdout).not.toContain(pubRead);
      expect(pubRun.stdout).not.toContain(pubWrite ?? '');
      expect(pubRun.stderr).not.toContain(pubRead);
      expect(pubRun.stderr).not.toContain(pubWrite ?? '');

      // Verify generated hashes match tokens via keyring loader
      expect(await verifyUnitBridgeToken(pubRead, 'read', { dir: pubDir })).toEqual({ ok: true, scope: 'read' });
      expect(await verifyUnitBridgeToken(pubWrite!, 'write', { dir: pubDir })).toEqual({ ok: true, scope: 'write' });

      // 2. Enroll Private Unit via .env detection
      const privEnv = path.join(tmpDir, 'family.env');
      await writeFile(privEnv, 'ALLERAC_UNIT_MODE=private\n', 'utf8');
      const privRun = await execFileAsync('bash', [
        scriptPath,
        'enroll',
        'family',
        '--unit-env',
        privEnv,
        '--main-keyring-dir',
        mainDir,
        '--unit-keyring-dir',
        privDir,
        '--no-chown',
      ]);

      const cred = await getControlPlaneUnitCredential('family', { dir: mainDir });
      expect(cred?.readToken).toBeTruthy();
      expect(cred?.writeToken).toBeNull();
      expect(privRun.stdout).not.toContain(cred!.readToken!);
      expect(privRun.stderr).not.toContain(cred!.readToken!);
      expect(await verifyUnitBridgeToken(cred!.readToken!, 'read', { dir: privDir })).toEqual({
        ok: true,
        scope: 'read',
      });

      // 3. Revoke Private Unit
      await execFileAsync('bash', [
        scriptPath,
        'revoke',
        'family',
        '--main-keyring-dir',
        mainDir,
        '--unit-keyring-dir',
        privDir,
        '--no-chown',
      ]);
      clearKeyringCache();
      expect(await getControlPlaneUnitCredential('family', { dir: mainDir })).toBeNull();
      expect(await verifyUnitBridgeToken(cred!.readToken!, 'read', { dir: privDir })).toEqual({
        ok: false,
        reason: 'missing_keyring',
      });
    });
  });
});
