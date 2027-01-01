/** @jest-environment node */
/**
 * V2.1 Control Plane Bridge — Batch 2 Tests
 *
 * Covers:
 * - Batch 1 polish: revoke keeps keyring ownership handling, activeMemberCount excludes service
 *   accounts, month 01..12 validation, x-real-ip rejection
 * - Bridge server: Monitor conversations/detail/metrics (read scope) and Test (write scope),
 *   wrong scope 403, Private Unit 403, proxy headers 403, invalid ids/payloads 400, missing token 401
 * - Bridge client Batch 2 methods and Control Plane routing for remote Monitor/Test
 *   (public live, private, unenrolled, offline, bridge disabled)
 */

import { execFile } from 'child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises';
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

const mockInventory = jest.fn();
jest.mock('@/app/lib/units-inventory', () => {
  const actual = jest.requireActual('@/app/lib/units-inventory');
  return {
    __esModule: true,
    ...actual,
    readUnitsInventory: (...args: unknown[]) => mockInventory(...args),
  };
});

const mockExecuteChatMessage = jest.fn();
jest.mock('@/app/services/chat/chat-execution.service', () => ({
  __esModule: true,
  executeChatMessage: (...args: unknown[]) => mockExecuteChatMessage(...args),
}));

const mockSessionAdmin = jest.fn();
jest.mock('@/app/api/v1/_lib/auth', () => ({
  __esModule: true,
  requireSessionAdmin: (...args: unknown[]) => mockSessionAdmin(...args),
}));

import { clearKeyringCache, sha256Hex } from '@/app/lib/control-plane-keyring';
import { createControlPlaneBridgeServer } from '@/app/lib/control-plane-bridge-server';
import {
  fetchUnitBridgeMonitorConversation,
  fetchUnitBridgeMonitorConversations,
  fetchUnitBridgeMonitorMetrics,
  runUnitBridgeTest,
} from '@/app/lib/control-plane-bridge-client';
import { probeRemoteBridgeAccess, resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import { runBridgeTestTurn } from '@/app/lib/control-plane-bridge-test';
import type { ControlPlaneAuditEntry } from '@/app/lib/v1-control-plane';
import { GET as listConversationsRoute } from '@/app/api/v1/monitor/conversations/route';
import { GET as conversationDetailRoute } from '@/app/api/v1/monitor/conversations/[id]/route';
import { GET as metricsRoute } from '@/app/api/v1/monitor/metrics/route';
import { POST as previewRoute } from '@/app/api/v1/manage/agents/[domain]/preview/route';
import { POST as flagsRoute } from '@/app/api/v1/monitor/flags/route';

const READ_TOKEN = 'test-read-token-32-bytes-minimum-len-aaa111';
const WRITE_TOKEN = 'test-write-token-32-bytes-minimum-len-bbb222';
const CONV_ID = '11111111-2222-4333-8444-555555555555';

type InvUnit = { name: string; role: 'main' | 'unit'; mode?: 'public' | 'private' };

function makeInventory(units: InvUnit[]) {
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
        hostname: u.name + '.allerac.ai',
        branch: 'main',
        commit: 'afb8ce5',
        status: 'running',
        worktree: '/home/allerac/allerac-units/' + u.name,
        containers: [],
        lastBackup: null,
        probe: { reachable: true, release: 'v2.1.0', commit: 'afb8ce5', builtAt: '2026-12-28T00:00:00.000Z' },
        spend: null,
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
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

async function rawHttpRequest(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

const conversation = {
  id: CONV_ID,
  title: 'Remote chat',
  domainSlug: 'openworld',
  apiKeyId: null,
  messageCount: 2,
  lastMessageAt: '2026-12-28T10:00:00.000Z',
  flagged: false,
  errors: 0,
  costUsd: 0.01,
};

const detail = {
  conversation: { id: CONV_ID, title: 'Remote chat', domainSlug: 'openworld', apiKeyId: null, createdAt: null },
  messages: [{ id: 'm1', role: 'assistant', content: 'hello from openworld' }],
  traces: [{ id: 't1', messageId: 'm1' }],
};

describe('V2.1 Control Plane Bridge — Batch 2', () => {
  let tmpDir: string;
  const origEnv = { ...process.env };

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'allerac-cp-bridge2-'));
    clearKeyringCache();
    mockPoolQuery.mockReset();
    mockInventory.mockReset();
    mockSessionAdmin.mockReset();
    mockExecuteChatMessage.mockReset();
    mockSessionAdmin.mockResolvedValue({ id: 'admin-1', email: 'owner@allerac.ai', name: 'Owner', isAdmin: true, authMode: 'session' });
    process.env = { ...origEnv };
    delete process.env.ALLERAC_UNIT_MODE;
    process.env.ALLERAC_V1_TRACES_ENABLED = 'true';
    process.env.ALLERAC_V1_RELEASES_ENABLED = 'true';
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    clearKeyringCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function writeUnitHashes(dir: string) {
    await writeFile(
      path.join(dir, 'unit-bridge-hashes.json'),
      JSON.stringify({ schemaVersion: 1, unit: 'openworld', read: [sha256Hex(READ_TOKEN)], write: [sha256Hex(WRITE_TOKEN)] }),
      'utf8',
    );
  }

  describe('Batch 1 polish', () => {
    it('revoke re-applies uid/gid 1001 ownership handling to the rewritten Control Plane keyring', async () => {
      const script = await readFile(path.resolve(process.cwd(), 'scripts/units/control-plane-enroll.sh'), 'utf8');
      expect(script).toMatch(/"\$ACTION" == "revoke"/);
      const scriptPath = path.resolve(process.cwd(), 'scripts/units/control-plane-enroll.sh');
      const mainDir = path.join(tmpDir, 'main');
      const unitDir = path.join(tmpDir, 'unit');
      await execFileAsync('bash', [scriptPath, 'enroll', 'openworld', '--public', '--main-keyring-dir', mainDir, '--unit-keyring-dir', unitDir, '--no-chown']);
      // Without --no-chown the revoke path must still succeed even though the Unit hashes file is deleted.
      const revoked = await execFileAsync('bash', [scriptPath, 'revoke', 'openworld', '--main-keyring-dir', mainDir, '--unit-keyring-dir', unitDir]);
      expect(revoked.stdout).toContain('Revoked');
      const st = await stat(path.join(mainDir, 'control-plane-tokens.json'));
      expect(st.mode & 0o007).toBe(0);
    });

    it('rejects x-real-ip, invalid months, and excludes service accounts from activeMemberCount', async () => {
      await writeUnitHashes(tmpDir);
      const server = createControlPlaneBridgeServer({
        keyringDir: tmpDir,
        env: { ALLERAC_UNIT: 'family', ALLERAC_UNIT_MODE: 'private' },
        handlers: { writeAudit: async () => undefined },
      });
      const { port, close } = await listenEphemeral(server);
      try {
        const realIp = await rawHttpRequest(port, {
          path: '/bridge/v1/health',
          headers: { Authorization: 'Bearer ' + READ_TOKEN, 'x-real-ip': '203.0.113.9' },
        });
        expect(realIp.status).toBe(403);

        for (const month of ['2026-13', '2026-00', '2026-1']) {
          const bad = await rawHttpRequest(port, {
            path: '/bridge/v1/spend?month=' + month,
            headers: { Authorization: 'Bearer ' + READ_TOKEN },
          });
          expect(bad.status).toBe(400);
        }

        mockPoolQuery.mockImplementation(async (sql: string) => {
          if (typeof sql === 'string' && sql.includes('FROM users')) return { rows: [{ n: 3 }] };
          return { rows: [{}] };
        });
        const overview = await rawHttpRequest(port, {
          path: '/bridge/v1/overview',
          headers: { Authorization: 'Bearer ' + READ_TOKEN },
        });
        expect(overview.status).toBe(200);
        const memberSql = mockPoolQuery.mock.calls.map((c) => String(c[0])).find((sql) => sql.includes('FROM users'));
        expect(memberSql).toContain('is_service_account = false');
        expect(JSON.parse(overview.body).data.activeMemberCount).toBe(3);
      } finally {
        await close();
      }
    });
  });

  describe('Bridge server Monitor and Test endpoints', () => {
    async function startServer(mode: 'public' | 'private', audit: ControlPlaneAuditEntry[] = []) {
      await writeUnitHashes(tmpDir);
      const runTest = jest.fn(async (input: { domain: string; mode?: 'draft' | 'published' }) => ({
        ok: true as const,
        preview: {
          conversationId: CONV_ID,
          content: 'answer for ' + input.domain,
          messageId: 'm1',
          trace: null,
          mode: input.mode ?? 'draft',
        },
      }));
      const list = jest.fn(async () => [conversation]);
      const getOne = jest.fn(async () => detail);
      const metrics = jest.fn(async () => ({ domain: 'openworld', conversations: 1 }));
      const server = createControlPlaneBridgeServer({
        keyringDir: tmpDir,
        env: { ALLERAC_UNIT: 'openworld', ALLERAC_UNIT_MODE: mode },
        handlers: {
          writeAudit: async (e) => { audit.push(e); },
          listMonitorConversations: list as never,
          getMonitorConversation: getOne as never,
          getMonitorMetrics: metrics as never,
          runTest: runTest as never,
        },
      });
      const listening = await listenEphemeral(server);
      return { ...listening, runTest, list, getOne, metrics };
    }

    it('serves Monitor reads with the read scope and rejects wrong scope, bad ids, missing token and proxy headers', async () => {
      const audit: ControlPlaneAuditEntry[] = [];
      const s = await startServer('public', audit);
      try {
        const read = { Authorization: 'Bearer ' + READ_TOKEN };
        const listOk = await rawHttpRequest(s.port, { path: '/bridge/v1/monitor/conversations?domain=openworld&flagged=1', headers: read });
        expect(listOk.status).toBe(200);
        expect(JSON.parse(listOk.body).data.conversations[0].title).toBe('Remote chat');
        expect(s.list).toHaveBeenCalledWith(expect.objectContaining({ domain: 'openworld', flaggedOnly: true }));

        const detailOk = await rawHttpRequest(s.port, { path: '/bridge/v1/monitor/conversations/' + CONV_ID + '?domain=openworld', headers: read });
        expect(detailOk.status).toBe(200);
        expect(JSON.parse(detailOk.body).data.messages[0].content).toBe('hello from openworld');

        const metricsOk = await rawHttpRequest(s.port, { path: '/bridge/v1/monitor/metrics?domain=openworld&days=7', headers: read });
        expect(metricsOk.status).toBe(200);

        const badId = await rawHttpRequest(s.port, { path: '/bridge/v1/monitor/conversations/not-a-uuid', headers: read });
        expect(badId.status).toBe(400);

        const badDomain = await rawHttpRequest(s.port, { path: '/bridge/v1/monitor/conversations?domain=../x', headers: read });
        expect(badDomain.status).toBe(400);

        const noToken = await rawHttpRequest(s.port, { path: '/bridge/v1/monitor/conversations?domain=openworld' });
        expect(noToken.status).toBe(401);

        const writeOnRead = await rawHttpRequest(s.port, {
          path: '/bridge/v1/monitor/conversations?domain=openworld',
          headers: { Authorization: 'Bearer ' + WRITE_TOKEN },
        });
        expect(writeOnRead.status).toBe(403);

        const proxied = await rawHttpRequest(s.port, {
          path: '/bridge/v1/monitor/metrics?domain=openworld',
          headers: { ...read, 'x-forwarded-for': '203.0.113.1' },
        });
        expect(proxied.status).toBe(403);
        expect(audit.some((e) => e.outcome === 'ok' && e.operation.includes('/bridge/v1/monitor/'))).toBe(true);
      } finally {
        await s.close();
      }
    });

    it('runs Test only with the write scope, a valid payload and X-Allerac-Admin', async () => {
      const audit: ControlPlaneAuditEntry[] = [];
      const s = await startServer('public', audit);
      try {
        const body = JSON.stringify({ domain: 'openworld', message: 'Hi', mode: 'draft' });
        const ok = await rawHttpRequest(s.port, {
          method: 'POST',
          path: '/bridge/v1/test',
          headers: { Authorization: 'Bearer ' + WRITE_TOKEN, 'Content-Type': 'application/json', 'X-Allerac-Admin': 'control-plane:admin-1' },
          body,
        });
        expect(ok.status).toBe(200);
        expect(JSON.parse(ok.body).data.preview.content).toBe('answer for openworld');
        expect(s.runTest).toHaveBeenCalledWith(expect.objectContaining({ domain: 'openworld', message: 'Hi' }));

        const readScope = await rawHttpRequest(s.port, {
          method: 'POST',
          path: '/bridge/v1/test',
          headers: { Authorization: 'Bearer ' + READ_TOKEN, 'X-Allerac-Admin': 'control-plane:admin-1' },
          body,
        });
        expect(readScope.status).toBe(403);

        const noAdmin = await rawHttpRequest(s.port, {
          method: 'POST',
          path: '/bridge/v1/test',
          headers: { Authorization: 'Bearer ' + WRITE_TOKEN },
          body,
        });
        expect(noAdmin.status).toBe(400);

        const badPayload = await rawHttpRequest(s.port, {
          method: 'POST',
          path: '/bridge/v1/test',
          headers: { Authorization: 'Bearer ' + WRITE_TOKEN, 'X-Allerac-Admin': 'control-plane:admin-1' },
          body: JSON.stringify({ domain: 'openworld', message: '' }),
        });
        expect(badPayload.status).toBe(400);

        const badJson = await rawHttpRequest(s.port, {
          method: 'POST',
          path: '/bridge/v1/test',
          headers: { Authorization: 'Bearer ' + WRITE_TOKEN, 'X-Allerac-Admin': 'control-plane:admin-1' },
          body: '{nope',
        });
        expect(badJson.status).toBe(400);

        const missing = await rawHttpRequest(s.port, { method: 'POST', path: '/bridge/v1/test' , body });
        expect(missing.status).toBe(401);
        expect(s.runTest).toHaveBeenCalledTimes(1);
        expect(audit.some((e) => e.adminRef === 'control-plane:admin-1' && e.operation === 'POST /bridge/v1/test' && e.outcome === 'ok')).toBe(true);
      } finally {
        await s.close();
      }
    });

    it('blocks Monitor and Test on Private Units with 403', async () => {
      const s = await startServer('private');
      try {
        const read = { Authorization: 'Bearer ' + READ_TOKEN };
        for (const p of [
          '/bridge/v1/monitor/conversations?domain=family',
          '/bridge/v1/monitor/conversations/' + CONV_ID,
          '/bridge/v1/monitor/metrics?domain=family',
        ]) {
          const res = await rawHttpRequest(s.port, { path: p, headers: read });
          expect(res.status).toBe(403);
        }
        const test = await rawHttpRequest(s.port, {
          method: 'POST',
          path: '/bridge/v1/test',
          headers: { Authorization: 'Bearer ' + WRITE_TOKEN, 'X-Allerac-Admin': 'control-plane:admin-1' },
          body: JSON.stringify({ domain: 'family', message: 'Hi' }),
        });
        expect(test.status).toBe(403);
        expect(s.list).not.toHaveBeenCalled();
        expect(s.getOne).not.toHaveBeenCalled();
        expect(s.runTest).not.toHaveBeenCalled();
      } finally {
        await s.close();
      }
    });
  });

  describe('Bridge client and Control Plane routing', () => {
    async function writeControlPlaneTokens(port: number, opts: { write?: boolean } = { write: true }) {
      await writeFile(
        path.join(tmpDir, 'control-plane-tokens.json'),
        JSON.stringify({
          schemaVersion: 1,
          units: {
            openworld: { read: READ_TOKEN, ...(opts.write === false ? {} : { write: WRITE_TOKEN }), host: '127.0.0.1', port },
          },
        }),
        'utf8',
      );
    }

    it('resolves local, remote public, private and unenrolled Units, and stays local when the bridge is disabled', async () => {
      mockInventory.mockResolvedValue(makeInventory([
        { name: 'allerac', role: 'main' },
        { name: 'openworld', role: 'unit' },
        { name: 'family', role: 'unit', mode: 'private' },
        { name: 'loose', role: 'unit' },
      ]));
      process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'true';
      process.env.ALLERAC_CONTROL_PLANE_KEYRING_DIR = tmpDir;
      await writeControlPlaneTokens(1);

      expect(await resolveRemoteBridgeAccess('academy')).toEqual({ kind: 'local' });
      expect(await resolveRemoteBridgeAccess('openworld')).toMatchObject({ kind: 'remote', state: 'live' });
      expect(await resolveRemoteBridgeAccess('family')).toMatchObject({ kind: 'remote', state: 'private' });
      expect(await resolveRemoteBridgeAccess('loose')).toMatchObject({ kind: 'remote', state: 'unenrolled' });

      process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'false';
      expect(await resolveRemoteBridgeAccess('openworld')).toEqual({ kind: 'local' });
    });

    it('routes remote Monitor and Test through a live public Unit bridge', async () => {
      await writeUnitHashes(tmpDir);
      let seenAdmin: string | undefined;
      let seenTestAuth: string | undefined;
      const server = createControlPlaneBridgeServer({
        keyringDir: tmpDir,
        env: { ALLERAC_UNIT: 'openworld', ALLERAC_UNIT_MODE: 'public' },
        handlers: {
          writeAudit: async (e) => { seenAdmin = e.adminRef ?? undefined; },
          listMonitorConversations: (async () => [conversation]) as never,
          getMonitorConversation: (async () => detail) as never,
          getMonitorMetrics: (async () => ({ domain: 'openworld', conversations: 4 })) as never,
          runTest: (async () => ({
            ok: true,
            preview: { conversationId: CONV_ID, content: 'remote reply', messageId: 'm1', trace: null, mode: 'draft' },
          })) as never,
        },
      });
      const { port, close } = await listenEphemeral(server);
      try {
        await writeControlPlaneTokens(port);
        process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'true';
        process.env.ALLERAC_CONTROL_PLANE_KEYRING_DIR = tmpDir;
        mockInventory.mockResolvedValue(makeInventory([
          { name: 'allerac', role: 'main' },
          { name: 'openworld', role: 'unit' },
        ]));
        mockPoolQuery.mockResolvedValue({ rows: [] });

        const opts = { env: { ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED: 'true' }, keyringDir: tmpDir, inventory: makeInventory([{ name: 'openworld', role: 'unit' }]) as never };
        const list = await fetchUnitBridgeMonitorConversations('openworld', 'admin-1', { domain: 'openworld' }, opts);
        expect(list.ok && list.data.conversations[0].id).toBe(CONV_ID);
        const one = await fetchUnitBridgeMonitorConversation('openworld', CONV_ID, 'admin-1', { ...opts, domain: 'openworld' });
        expect(one.ok).toBe(true);
        const metrics = await fetchUnitBridgeMonitorMetrics('openworld', 'admin-1', { domain: 'openworld', days: '7' }, opts);
        expect(metrics.ok && metrics.data.metrics.conversations).toBe(4);
        const traversal = await fetchUnitBridgeMonitorConversation('openworld', '../../etc', 'admin-1', opts);
        expect(traversal).toMatchObject({ ok: false, kind: 'invalid_request' });

        const routeList = await listConversationsRoute(new Request('http://one.local/api/v1/monitor/conversations?domain=openworld'));
        expect(routeList.status).toBe(200);
        const routeListBody = await routeList.json();
        expect(routeListBody.data.conversations[0].title).toBe('Remote chat');
        expect(routeListBody.data.bridge.state).toBe('live');

        const routeDetail = await conversationDetailRoute(
          new Request('http://one.local/api/v1/monitor/conversations/' + CONV_ID + '?domain=openworld'),
          { params: Promise.resolve({ id: CONV_ID }) },
        );
        expect(routeDetail.status).toBe(200);

        const routeMetrics = await metricsRoute(new Request('http://one.local/api/v1/monitor/metrics?domain=openworld&days=7'));
        expect(routeMetrics.status).toBe(200);
        expect((await routeMetrics.json()).data.metrics.conversations).toBe(4);

        const routeTest = await previewRoute(
          new Request('http://one.local/api/v1/manage/agents/openworld/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin' },
            body: JSON.stringify({ message: 'Hello', mode: 'draft' }),
          }),
          { params: Promise.resolve({ domain: 'openworld' }) },
        );
        expect(routeTest.status).toBe(200);
        expect((await routeTest.json()).data.preview.content).toBe('remote reply');
        expect(seenAdmin).toBe('control-plane:admin-1');
        void seenTestAuth;

        const crossOrigin = await previewRoute(
          new Request('http://one.local/api/v1/manage/agents/openworld/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'cross-site' },
            body: JSON.stringify({ message: 'Hello' }),
          }),
          { params: Promise.resolve({ domain: 'openworld' }) },
        );
        expect(crossOrigin.status).toBe(403);

        const flag = await flagsRoute(new Request('http://one.local/api/v1/monitor/flags', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messageId: CONV_ID, domain: 'openworld' }),
        }));
        expect(flag.status).toBe(409);
      } finally {
        await close();
      }
    });

    it('refuses remote Monitor/Test for private, unenrolled and offline Units without reading the local DB', async () => {
      process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'true';
      process.env.ALLERAC_CONTROL_PLANE_KEYRING_DIR = tmpDir;
      mockInventory.mockResolvedValue(makeInventory([
        { name: 'allerac', role: 'main' },
        { name: 'family', role: 'unit', mode: 'private' },
        { name: 'loose', role: 'unit' },
        { name: 'offline', role: 'unit' },
      ]));
      await writeFile(
        path.join(tmpDir, 'control-plane-tokens.json'),
        JSON.stringify({
          schemaVersion: 1,
          units: {
            family: { read: READ_TOKEN, host: '127.0.0.1', port: 9 },
            offline: { read: READ_TOKEN, write: WRITE_TOKEN, host: '127.0.0.1', port: 9 },
          },
        }),
        'utf8',
      );
      mockPoolQuery.mockResolvedValue({ rows: [] });

      const priv = await listConversationsRoute(new Request('http://one.local/api/v1/monitor/conversations?domain=family'));
      expect(priv.status).toBe(200);
      const privBody = await priv.json();
      expect(privBody.data.conversations).toEqual([]);
      expect(privBody.data.privateMode).toBe(true);

      const privDetail = await conversationDetailRoute(
        new Request('http://one.local/api/v1/monitor/conversations/' + CONV_ID + '?domain=family'),
        { params: Promise.resolve({ id: CONV_ID }) },
      );
      expect(privDetail.status).toBe(403);

      const loose = await listConversationsRoute(new Request('http://one.local/api/v1/monitor/conversations?domain=loose'));
      expect(loose.status).toBe(409);

      const offline = await listConversationsRoute(new Request('http://one.local/api/v1/monitor/conversations?domain=offline'));
      expect(offline.status).toBe(502);

      const privTest = await previewRoute(
        new Request('http://one.local/api/v1/manage/agents/family/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin' },
          body: JSON.stringify({ message: 'Hello' }),
        }),
        { params: Promise.resolve({ domain: 'family' }) },
      );
      expect(privTest.status).toBe(403);
      expect((await privTest.json()).error.message).toContain('Private Units cannot be tested remotely');

      const looseTest = await previewRoute(
        new Request('http://one.local/api/v1/manage/agents/loose/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin' },
          body: JSON.stringify({ message: 'Hello' }),
        }),
        { params: Promise.resolve({ domain: 'loose' }) },
      );
      expect(looseTest.status).toBe(409);

      const offlineTest = await previewRoute(
        new Request('http://one.local/api/v1/manage/agents/offline/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin' },
          body: JSON.stringify({ message: 'Hello' }),
        }),
        { params: Promise.resolve({ domain: 'offline' }) },
      );
      expect(offlineTest.status).toBe(502);

      const localQueries = mockPoolQuery.mock.calls.map((c) => String(c[0]));
      expect(localQueries.some((sql) => sql.includes('chat_conversations') || sql.includes('agent_config_drafts'))).toBe(false);

      const direct = await runUnitBridgeTest('offline', 'admin-1', { domain: 'offline', message: 'x' }, {
        env: { ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED: 'true' },
        keyringDir: tmpDir,
        inventory: makeInventory([{ name: 'offline', role: 'unit' }]) as never,
        timeoutMs: 1000,
      });
      expect(direct.ok).toBe(false);
    });

    it('keeps local Monitor behavior when the bridge is disabled', async () => {
      delete process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED;
      mockInventory.mockResolvedValue(makeInventory([{ name: 'openworld', role: 'unit' }]));
      mockPoolQuery.mockResolvedValue({ rows: [] });
      const res = await listConversationsRoute(new Request('http://one.local/api/v1/monitor/conversations?domain=openworld'));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.bridge).toBeUndefined();
      expect(mockInventory).not.toHaveBeenCalled();
    });
  });


  describe('Batch 2 review fixes', () => {
    const SERVICE_USER_ID = '99999999-8888-4777-8666-555555555555';
    const TEST_CONV_ID = '22222222-3333-4444-8555-666666666666';
    const TEST_MSG_ID = '33333333-4444-4555-8666-777777777777';

    function mockTestTurnQueries() {
      mockPoolQuery.mockImplementation(async (sql: unknown) => {
        const text = String(sql);
        if (text.includes('FROM users WHERE email')) {
          return { rows: [{ id: SERVICE_USER_ID, is_service_account: true, is_admin: false }] };
        }
        if (text.includes('FROM agent_config_drafts')) {
          return {
            rows: [{
              domain_slug: 'openworld',
              revision: 1,
              instructions: 'Be helpful',
              tools_json: null,
              rules_json: null,
              model_json: { primaryModelId: 'qwen2.5:3b' },
              updated_at: '2026-12-28T10:00:00.000Z',
            }],
          };
        }
        if (text.includes('INSERT INTO chat_conversations')) return { rows: [{ id: TEST_CONV_ID }] };
        if (text.includes('FROM chat_messages')) return { rows: [{ id: TEST_MSG_ID }] };
        if (text.includes('FROM message_traces')) {
          // Mirror Postgres: selecting a column that does not exist fails.
          if (text.includes('estimated_cost_usd')) {
            throw new Error('column "estimated_cost_usd" does not exist');
          }
          return {
            rows: [{
              id: 'trace-1',
              message_id: TEST_MSG_ID,
              request_id: 'req-1',
              release_id: null,
              preview: true,
              mode: 'draft',
              model: 'qwen2.5:3b',
              provider: 'ollama',
              model_attempts: [],
              tool_steps: [],
              duration_ms: 58,
              prompt_tokens: 24,
              completion_tokens: 16,
              cost_usd: '0.001200',
              error: null,
            }],
          };
        }
        return { rows: [] };
      });
    }

    it('runs the remote Test turn as a non-admin user', async () => {
      mockTestTurnQueries();
      mockExecuteChatMessage.mockResolvedValue({ conversationId: TEST_CONV_ID, content: 'hello from unit' });

      const outcome = await runBridgeTestTurn({ domain: 'openworld', message: 'Hi', mode: 'draft' });

      expect(outcome.ok).toBe(true);
      expect(mockExecuteChatMessage).toHaveBeenCalledTimes(1);
      const call = mockExecuteChatMessage.mock.calls[0][0] as { user: { id: string; is_admin: boolean } };
      expect(call.user.is_admin).toBe(false);
      expect(call.user.id).toBe(SERVICE_USER_ID);
    });

    it('reads message_traces.cost_usd and returns a populated trace', async () => {
      mockTestTurnQueries();
      mockExecuteChatMessage.mockResolvedValue({ conversationId: TEST_CONV_ID, content: 'hello from unit' });

      const outcome = await runBridgeTestTurn({ domain: 'openworld', message: 'Hi', mode: 'draft' });

      const traceSql = mockPoolQuery.mock.calls.map((c) => String(c[0])).filter((sql) => sql.includes('FROM message_traces'));
      expect(traceSql).toHaveLength(1);
      expect(traceSql[0]).toMatch(/\bcost_usd\b/);
      expect(traceSql[0]).not.toContain('estimated_cost_usd');

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw new Error('expected ok');
      expect(outcome.preview.trace).toMatchObject({
        id: 'trace-1',
        messageId: TEST_MSG_ID,
        model: 'qwen2.5:3b',
        provider: 'ollama',
        durationMs: 58,
        promptTokens: 24,
        completionTokens: 16,
        costUsd: 0.0012,
      });
    });

    it('fails closed for non-local slugs when the bridge is enabled and the inventory is unavailable', async () => {
      process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'true';
      delete process.env.ALLERAC_UNIT;
      mockInventory.mockResolvedValue({ available: false, path: '/tmp/units-inventory.json', reason: 'unreadable' });
      mockPoolQuery.mockResolvedValue({ rows: [] });

      expect(await resolveRemoteBridgeAccess('allerac')).toEqual({ kind: 'local' });
      expect(await resolveRemoteBridgeAccess('main')).toEqual({ kind: 'local' });

      process.env.ALLERAC_UNIT = 'One';
      expect(await resolveRemoteBridgeAccess('one')).toEqual({ kind: 'local' });
      delete process.env.ALLERAC_UNIT;

      expect(await resolveRemoteBridgeAccess('openworld')).toMatchObject({
        kind: 'remote',
        unit: 'openworld',
        state: 'unreachable',
      });
      expect(await probeRemoteBridgeAccess('openworld', 'admin-1')).toMatchObject({
        kind: 'remote',
        state: 'unreachable',
      });

      const list = await listConversationsRoute(new Request('http://one.local/api/v1/monitor/conversations?domain=openworld'));
      expect(list.status).toBe(502);
      const metrics = await metricsRoute(new Request('http://one.local/api/v1/monitor/metrics?domain=openworld&days=7'));
      expect(metrics.status).toBe(502);
      const test = await previewRoute(
        new Request('http://one.local/api/v1/manage/agents/openworld/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin' },
          body: JSON.stringify({ message: 'Hello', mode: 'draft' }),
        }),
        { params: Promise.resolve({ domain: 'openworld' }) },
      );
      expect(test.status).toBe(502);

      const localQueries = mockPoolQuery.mock.calls.map((c) => String(c[0]));
      expect(localQueries.some((sql) => sql.includes('chat_conversations') || sql.includes('agent_config_drafts'))).toBe(false);
      expect(mockExecuteChatMessage).not.toHaveBeenCalled();

      process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'false';
      expect(await resolveRemoteBridgeAccess('openworld')).toEqual({ kind: 'local' });
    });
  });
});
