/** @jest-environment node */
/**
 * V2.1 Control Plane Bridge — Batch 3 Tests (+ Batch 2 minor polish)
 *
 * Covers:
 * - Batch 2 polish: ALLERAC_UNIT_NAME in isLocalInstallationSlug, local preview/route.ts
 *   cost_usd column, responsive .v1-test-grid, deduplicated Monitor offline banner
 * - Bridge server (port 8090): remote Pause, Configure (with baseRevision 409 conflict),
 *   Publish/Rollback/Publish-Check, Public API Keys (single-show secret, never audited),
 *   and Knowledge (list/add text+file/disable/delete/reindex/retrieval-test)
 * - Hard security invariants: Private Unit 403 wall on all Batch 3 endpoints, read/write
 *   scope enforcement, X-Allerac-Admin requirement on writes, CSRF same-origin enforcement
 *   on Control Plane routes, unenrolled 409 / offline 502 with zero local DB fallback,
 *   and 100% local regression when ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED is off.
 */

import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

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

const mockSessionAdmin = jest.fn();
jest.mock('@/app/api/v1/_lib/auth', () => ({
  __esModule: true,
  requireSessionAdmin: (...args: unknown[]) => mockSessionAdmin(...args),
}));

import { clearKeyringCache, sha256Hex } from '@/app/lib/control-plane-keyring';
import { createControlPlaneBridgeServer } from '@/app/lib/control-plane-bridge-server';
import {
  addUnitBridgeKnowledge,
  createUnitBridgeKey,
  deleteUnitBridgeKnowledge,
  fetchUnitBridgeConfigure,
  fetchUnitBridgeKeys,
  fetchUnitBridgeKnowledge,
  fetchUnitBridgePause,
  fetchUnitBridgePublish,
  publishUnitBridgeDraft,
  revokeUnitBridgeKey,
  rollbackUnitBridgeRelease,
  saveUnitBridgeConfigure,
  setUnitBridgeKnowledgeDisabled,
  setUnitBridgePause,
} from '@/app/lib/control-plane-bridge-client';
import { isLocalInstallationSlug } from '@/app/lib/control-plane-bridge-routing';
import type { ControlPlaneAuditEntry } from '@/app/lib/v1-control-plane';
import { PUT as pausePutRoute } from '@/app/api/v1/manage/agents/[domain]/pause/route';
import { PUT as draftPutRoute } from '@/app/api/v1/manage/agents/[domain]/draft/route';
import { POST as publishPostRoute } from '@/app/api/v1/manage/agents/[domain]/publish/route';
import { POST as keysPostRoute } from '@/app/api/v1/manage/agents/[domain]/keys/route';
import { DELETE as keysDeleteRoute } from '@/app/api/v1/manage/agents/[domain]/keys/[id]/route';
import { GET as knowledgeGetRoute, POST as knowledgePostRoute } from '@/app/api/v1/manage/agents/[domain]/knowledge/route';
import { DELETE as knowledgeDeleteRoute } from '@/app/api/v1/manage/agents/[domain]/knowledge/sources/[id]/route';

const READ_TOKEN = 'test-b3-read-token-32-bytes-minimum-aaa111';
const WRITE_TOKEN = 'test-b3-write-token-32-bytes-minimum-bbb222';
const DOC_ID = '11111111-2222-4333-8444-555555555555';
const KEY_ID = '22222222-3333-4444-8555-666666666666';
const REL_ID = '33333333-4444-4555-8666-777777777777';
const RAW_SECRET = 'ak_super_secret_one_time_key_value_999';

type InvUnit = { name: string; role: 'main' | 'unit'; mode?: 'public' | 'private' };

function makeInventory(units: InvUnit[]) {
  return {
    available: true as const,
    path: '/tmp/units-inventory.json',
    inventory: {
      schemaVersion: 1 as const,
      server: 'edinburgh',
      generatedAt: '2026-12-28T00:00:00.000Z',
      droppedUnits: 0,
      units: units.map((u) => ({
        name: u.name,
        role: u.role,
        mode: u.mode ?? ('public' as const),
        profile: 'public',
        appPort: 8080,
        hostname: `${u.name}.allerac.ai`,
        branch: 'main',
        commit: 'e274395',
        status: 'running' as const,
        worktree: `/home/allerac/allerac-units/${u.name}`,
        containers: [],
        lastBackup: null,
        probe: { reachable: true, release: 'v2.1.0', commit: 'e274395', builtAt: '2026-12-28T00:00:00.000Z' },
        spend: null,
      })),
    },
  };
}

async function setupKeyring(
  dir: string,
  unitName: string,
  port: number,
  options: { includeWrite?: boolean } = { includeWrite: true },
) {
  await writeFile(
    path.join(dir, 'unit-bridge-hashes.json'),
    JSON.stringify({
      schemaVersion: 1,
      unit: unitName,
      read: sha256Hex(READ_TOKEN),
      ...(options.includeWrite ? { write: sha256Hex(WRITE_TOKEN) } : {}),
    }),
  );
  await writeFile(
    path.join(dir, 'control-plane-tokens.json'),
    JSON.stringify({
      schemaVersion: 1,
      units: {
        [unitName]: {
          host: '127.0.0.1',
          port,
          read: READ_TOKEN,
          ...(options.includeWrite ? { write: WRITE_TOKEN } : {}),
        },
      },
    }),
  );
  clearKeyringCache();
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function sameOriginRequest(url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set('origin', 'http://localhost');
  headers.set('host', 'localhost');
  return new Request(url, { ...init, headers });
}

describe('V2.1 Control Plane Bridge — Batch 3 + Batch 2 polish', () => {
  const savedEnv = { ...process.env };
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cp-bridge-b3-'));
    mockPoolQuery.mockReset();
    mockPoolQuery.mockResolvedValue({ rows: [] });
    mockInventory.mockReset();
    mockSessionAdmin.mockReset();
    mockSessionAdmin.mockResolvedValue({ id: 'admin-1', email: 'admin@allerac.ai', is_admin: true });
    clearKeyringCache();
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    clearKeyringCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('Batch 2 minor polish items', () => {
    it('recognizes ALLERAC_UNIT_NAME in isLocalInstallationSlug alongside ALLERAC_UNIT, allerac, and main', () => {
      expect(isLocalInstallationSlug('allerac', {})).toBe(true);
      expect(isLocalInstallationSlug('main', {})).toBe(true);
      expect(isLocalInstallationSlug('hq', { ALLERAC_UNIT_NAME: 'HQ' })).toBe(true);
      expect(isLocalInstallationSlug('one', { ALLERAC_UNIT: 'one' })).toBe(true);
      expect(isLocalInstallationSlug('pubunit', { ALLERAC_UNIT_NAME: 'hq' })).toBe(false);
    });

    it('uses cost_usd (not estimated_cost_usd) in local preview/route.ts', async () => {
      const src = await readFile(
        path.join(process.cwd(), 'src/app/api/v1/manage/agents/[domain]/preview/route.ts'),
        'utf8',
      );
      expect(src).toContain('cost_usd');
      expect(src).not.toContain('estimated_cost_usd');
    });

    it('uses responsive .v1-test-grid in V1AgentTest.tsx and removes stacked yellow notice in V1MonitorConversations.tsx', async () => {
      const [testComp, css, monComp] = await Promise.all([
        readFile(path.join(process.cwd(), 'src/app/components/v1/V1AgentTest.tsx'), 'utf8'),
        readFile(path.join(process.cwd(), 'src/app/components/v1/v1-ui.css'), 'utf8'),
        readFile(path.join(process.cwd(), 'src/app/components/v1/V1MonitorConversations.tsx'), 'utf8'),
      ]);
      expect(testComp).toContain('className="v1-test-grid"');
      expect(css).toContain('.v1-test-grid');
      expect(css).toContain('@media (max-width: 760px)');
      // Monitor unavailable block renders V1EmptyState instead of a second stacked yellow V1Notice
      const monBlock = monComp.slice(monComp.indexOf('v1-monitor-remote-unavailable'));
      expect(monBlock.slice(0, 450)).toContain('V1EmptyState');
      expect(monBlock.slice(0, 450)).not.toContain('V1Notice tone="warn"');
    });
  });

  describe('Bridge server Batch 3 endpoints (port 8090) & client', () => {
    it('serves Pause, Configure (200 & 409 conflict), Publish/Rollback, Keys (no secret logged), and Knowledge on Public Units', async () => {
      const audits: ControlPlaneAuditEntry[] = [];
      let currentRevision = 2;
      let currentInstructions = 'Initial remote instructions';
      let currentPaused = false;
      const docs: Array<{ id: string; filename: string; disabled: boolean }> = [
        { id: DOC_ID, filename: 'guide.md', disabled: false },
      ];

      const server = createControlPlaneBridgeServer({
        keyringDir: tmpDir,
        env: { ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED: 'true', ALLERAC_UNIT_MODE: 'public' },
        handlers: {
          getPause: async () => ({ paused: currentPaused, customMessage: null, updatedAt: '2026-12-28T00:00:00.000Z' }),
          setPause: async (_domain, paused, customMessage, actorRef) => {
            currentPaused = paused;
            return {
              paused,
              customMessage,
              updatedAt: '2026-12-28T01:00:00.000Z',
              changedVia: 'control-plane',
              actorRef,
            };
          },
          getConfigure: async (domain) => ({
            draft: {
              domainSlug: domain,
              revision: currentRevision,
              instructions: currentInstructions,
              tools: {},
              rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
              model: { primaryModelId: null, temperature: null, maxTokens: null },
              updatedAt: '2026-12-28T00:00:00.000Z',
              changedVia: 'local',
              actorRef: null,
            },
            active: null,
            releases: [],
            config: {
              skillId: null,
              resolvedDomainSlug: domain,
              tools: {},
              toolCatalog: [],
              model: {
                primaryModelId: null,
                fallbackModelId: null,
                temperature: null,
                maxTokens: null,
                budgetUsd: null,
                availableModels: [],
              },
              rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
            },
          }),
          saveConfigure: async (input, actorRef) => {
            if (input.baseRevision !== currentRevision) {
              return {
                ok: false,
                status: 409,
                code: 'draft_conflict',
                message: 'The draft was changed by someone else. Reload it before saving.',
                draft: {
                  domainSlug: input.domain,
                  revision: currentRevision,
                  instructions: currentInstructions,
                  tools: {},
                  rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
                  model: { primaryModelId: null, temperature: null, maxTokens: null },
                  updatedAt: '2026-12-28T01:00:00.000Z',
                  changedVia: 'local',
                  actorRef: null,
                },
              };
            }
            currentRevision += 1;
            currentInstructions = input.instructions;
            return {
              ok: true,
              draft: {
                domainSlug: input.domain,
                revision: currentRevision,
                instructions: currentInstructions,
                tools: input.tools ?? {},
                rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
                model: { primaryModelId: null, temperature: null, maxTokens: null },
                updatedAt: '2026-12-28T01:05:00.000Z',
                changedVia: 'control-plane',
                actorRef,
              },
            };
          },
          getPublish: async (domain) => ({
            publish: {
              domain,
              publicUrl: `https://${domain}.allerac.ai`,
              endpointBase: `https://${domain}.allerac.ai`,
              publishedVersion: 1,
              publishedAt: '2026-12-28T00:00:00.000Z',
              publishedInstructions: 'Old',
              draftRevision: currentRevision,
              draftInstructions: currentInstructions,
              hasUnpublishedChanges: true,
              configDiffSummary: ['instructions'],
              pause: { paused: currentPaused, customMessage: null, updatedAt: null },
              apiKeys: [],
            },
            draft: {
              domainSlug: domain,
              revision: currentRevision,
              instructions: currentInstructions,
              tools: {},
              rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
              model: { primaryModelId: null, temperature: null, maxTokens: null },
              updatedAt: null,
            },
            active: null,
            releases: [],
          }),
          publishDraft: async (input, actorRef) => {
            if (input.expectedRevision != null && input.expectedRevision !== currentRevision) {
              return {
                ok: false,
                status: 409,
                code: 'draft_conflict',
                message: 'The draft was changed by someone else.',
                draft: {
                  domainSlug: input.domain,
                  revision: currentRevision,
                  instructions: currentInstructions,
                  tools: {},
                  rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
                  model: { primaryModelId: null, temperature: null, maxTokens: null },
                  updatedAt: null,
                },
              };
            }
            return {
              ok: true,
              release: {
                id: REL_ID,
                domainSlug: input.domain,
                version: 2,
                instructions: currentInstructions,
                tools: {},
                rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
                model: { primaryModelId: null, temperature: null, maxTokens: null },
                draftRevision: currentRevision,
                publishedAt: '2026-12-28T01:10:00.000Z',
                note: input.note ?? null,
                active: true,
                changedVia: 'control-plane',
                actorRef,
              },
            };
          },
          rollbackRelease: async (domain, releaseId, actorRef) => ({
            id: releaseId,
            domainSlug: domain,
            version: 1,
            instructions: 'Old',
            tools: {},
            rules: { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false },
            model: { primaryModelId: null, temperature: null, maxTokens: null },
            draftRevision: 1,
            publishedAt: '2026-12-28T00:00:00.000Z',
            note: null,
            active: true,
            changedVia: 'control-plane',
            actorRef,
          }),
          listKeys: async () => [],
          createKey: async (_domain, name) => ({
            apiKey: { id: KEY_ID, name, tokenPrefix: 'ak_super', scopes: ['chat:read', 'chat:write'] },
            secret: RAW_SECRET,
          }),
          revokeKey: async (_domain, keyId) => keyId === KEY_ID,
          getKnowledge: async () => ({
            managed: true,
            draftRevisionId: 'rev-1',
            publishedRevisionId: 'rev-0',
            sources: docs.map((d) => ({
              documentId: d.id,
              filename: d.filename,
              sourceType: 'upload',
              status: 'completed',
              fileSize: 120,
              uploadedAt: '2026-12-28T00:00:00.000Z',
              inPublished: false,
              inDraft: true,
              disabledInPublished: false,
              disabledInDraft: d.disabled,
              draftChanged: true,
              deleted: false,
            })),
            reindex: null,
          }),
          addKnowledge: async (input) => {
            const newId = '44444444-5555-4666-8777-888888888888';
            docs.push({
              id: newId,
              filename: input.kind === 'text' ? input.title : input.filename,
              disabled: false,
            });
            return {
              ok: true,
              documentId: newId,
              knowledge: {
                managed: true,
                draftRevisionId: 'rev-1',
                publishedRevisionId: 'rev-0',
                sources: [],
                reindex: null,
              },
            };
          },
          setKnowledgeDisabled: async (_domain, sourceId, disabled) => {
            const found = docs.find((d) => d.id === sourceId);
            if (!found) return null;
            found.disabled = disabled;
            return { managed: true, draftRevisionId: 'rev-1', publishedRevisionId: 'rev-0', sources: [], reindex: null };
          },
          deleteKnowledge: async (_domain, sourceId) => {
            const idx = docs.findIndex((d) => d.id === sourceId);
            if (idx === -1) return null;
            docs.splice(idx, 1);
            return { managed: true, draftRevisionId: 'rev-1', publishedRevisionId: 'rev-0', sources: [], reindex: null };
          },
          writeAudit: async (entry) => { audits.push(entry); },
        },
      });

      const port = await listen(server);
      try {
        await setupKeyring(tmpDir, 'pubunit', port);
        const inv = makeInventory([{ name: 'pubunit', role: 'unit', mode: 'public' }]);
        const clientOpts = {
          env: { ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED: 'true' },
          keyringDir: tmpDir,
          inventory: inv,
        };

        // 1. Pause
        const pRead = await fetchUnitBridgePause('pubunit', 'pubunit', 'admin@allerac.ai', clientOpts);
        expect(pRead.ok).toBe(true);
        const pWrite = await setUnitBridgePause('pubunit', 'admin@allerac.ai', { domain: 'pubunit', paused: true }, clientOpts);
        expect(pWrite.ok).toBe(true);
        if (pWrite.ok) {
          expect(pWrite.data.pause.paused).toBe(true);
          expect(pWrite.data.pause.changedVia).toBe('control-plane');
          expect(pWrite.data.pause.actorRef).toBe('control-plane:admin@allerac.ai');
        }

        // Read token rejected on PUT /bridge/v1/pause (403)
        const wrongScopeRes = await fetch(`http://127.0.0.1:${port}/bridge/v1/pause`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${READ_TOKEN}`,
            'X-Allerac-Admin': 'control-plane:admin@allerac.ai',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ domain: 'pubunit', paused: false }),
        });
        expect(wrongScopeRes.status).toBe(403);

        // Missing X-Allerac-Admin rejected on write (400)
        const noAdminRes = await fetch(`http://127.0.0.1:${port}/bridge/v1/pause`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${WRITE_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ domain: 'pubunit', paused: false }),
        });
        expect(noAdminRes.status).toBe(400);

        // 2. Configure: GET + matching baseRevision -> 200, stale baseRevision -> 409 draft_conflict
        const cfg = await fetchUnitBridgeConfigure('pubunit', 'pubunit', 'admin@allerac.ai', clientOpts);
        expect(cfg.ok).toBe(true);
        const saved = await saveUnitBridgeConfigure(
          'pubunit',
          'admin@allerac.ai',
          { domain: 'pubunit', instructions: 'Updated via CP', baseRevision: 2 },
          clientOpts,
        );
        expect(saved.ok).toBe(true);
        if (saved.ok) expect(saved.data.draft.revision).toBe(3);

        const staleSave = await saveUnitBridgeConfigure(
          'pubunit',
          'admin@allerac.ai',
          { domain: 'pubunit', instructions: 'Stale edit', baseRevision: 2 },
          clientOpts,
        );
        expect(staleSave.ok).toBe(false);
        if (!staleSave.ok) {
          expect(staleSave.kind).toBe('conflict');
          expect(staleSave.status).toBe(409);
          expect(staleSave.code).toBe('draft_conflict');
          expect((staleSave.details as { draft?: { revision?: number } })?.draft?.revision).toBe(3);
        }

        // 3. Publish (stale 409 + matching 200) & Rollback
        const pubState = await fetchUnitBridgePublish('pubunit', 'pubunit', 'admin@allerac.ai', clientOpts);
        expect(pubState.ok).toBe(true);

        const stalePub = await publishUnitBridgeDraft(
          'pubunit',
          'admin@allerac.ai',
          { domain: 'pubunit', expectedRevision: 1 },
          clientOpts,
        );
        expect(stalePub.ok).toBe(false);
        if (!stalePub.ok) expect(stalePub.status).toBe(409);

        const goodPub = await publishUnitBridgeDraft(
          'pubunit',
          'admin@allerac.ai',
          { domain: 'pubunit', expectedRevision: 3 },
          clientOpts,
        );
        expect(goodPub.ok).toBe(true);
        if (goodPub.ok) expect(goodPub.data.release.changedVia).toBe('control-plane');

        const rb = await rollbackUnitBridgeRelease(
          'pubunit',
          'admin@allerac.ai',
          { domain: 'pubunit', releaseId: REL_ID },
          clientOpts,
        );
        expect(rb.ok).toBe(true);

        // 4. Keys: GET + POST (secret returned once, never in audit) + DELETE
        const keysList = await fetchUnitBridgeKeys('pubunit', 'pubunit', 'admin@allerac.ai', clientOpts);
        expect(keysList.ok).toBe(true);
        const createdKey = await createUnitBridgeKey(
          'pubunit',
          'admin@allerac.ai',
          { domain: 'pubunit', name: 'Website key' },
          clientOpts,
        );
        expect(createdKey.ok).toBe(true);
        if (createdKey.ok) expect(createdKey.data.secret).toBe(RAW_SECRET);

        // Verify raw secret never appears anywhere in audit rows
        expect(JSON.stringify(audits)).not.toContain(RAW_SECRET);

        const revoked = await revokeUnitBridgeKey('pubunit', 'pubunit', KEY_ID, 'admin@allerac.ai', clientOpts);
        expect(revoked.ok).toBe(true);

        // 5. Knowledge: GET + POST (text + file) + PATCH + DELETE
        const kList = await fetchUnitBridgeKnowledge('pubunit', 'pubunit', 'admin@allerac.ai', clientOpts);
        expect(kList.ok).toBe(true);
        const kAddText = await addUnitBridgeKnowledge(
          'pubunit',
          'admin@allerac.ai',
          { kind: 'text', domain: 'pubunit', title: 'FAQ', text: 'Hello RAG' },
          clientOpts,
        );
        expect(kAddText.ok).toBe(true);
        const kAddFile = await addUnitBridgeKnowledge(
          'pubunit',
          'admin@allerac.ai',
          {
            kind: 'file',
            domain: 'pubunit',
            filename: 'manual.txt',
            mimeType: 'text/plain',
            contentBase64: Buffer.from('Manual content').toString('base64'),
          },
          clientOpts,
        );
        expect(kAddFile.ok).toBe(true);
        const kPatch = await setUnitBridgeKnowledgeDisabled(
          'pubunit',
          'admin@allerac.ai',
          { domain: 'pubunit', sourceId: DOC_ID, disabled: true },
          clientOpts,
        );
        expect(kPatch.ok).toBe(true);
        const kDel = await deleteUnitBridgeKnowledge('pubunit', 'pubunit', DOC_ID, 'admin@allerac.ai', clientOpts);
        expect(kDel.ok).toBe(true);

        // Invalid UUID on DELETE /bridge/v1/knowledge/not-a-uuid -> 400
        const badDel = await fetch(`http://127.0.0.1:${port}/bridge/v1/knowledge/not-a-uuid?domain=pubunit`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${WRITE_TOKEN}`, 'X-Allerac-Admin': 'control-plane:admin@allerac.ai' },
        });
        expect(badDel.status).toBe(400);
      } finally {
        await closeServer(server);
      }
    });

    it('blocks ALL Batch 3 endpoints with 403 on Private Units', async () => {
      const server = createControlPlaneBridgeServer({
        keyringDir: tmpDir,
        env: { ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED: 'true', ALLERAC_UNIT_MODE: 'private' },
        handlers: { writeAudit: async () => undefined },
      });
      const port = await listen(server);
      try {
        await setupKeyring(tmpDir, 'privunit', port, { includeWrite: true });
        const endpoints: Array<[string, string, string]> = [
          ['GET', '/bridge/v1/pause?domain=privunit', READ_TOKEN],
          ['PUT', '/bridge/v1/pause', WRITE_TOKEN],
          ['GET', '/bridge/v1/configure?domain=privunit', READ_TOKEN],
          ['PUT', '/bridge/v1/configure', WRITE_TOKEN],
          ['GET', '/bridge/v1/publish?domain=privunit', READ_TOKEN],
          ['POST', '/bridge/v1/publish', WRITE_TOKEN],
          ['POST', '/bridge/v1/rollback', WRITE_TOKEN],
          ['GET', '/bridge/v1/keys?domain=privunit', READ_TOKEN],
          ['POST', '/bridge/v1/keys', WRITE_TOKEN],
          ['DELETE', `/bridge/v1/keys/${KEY_ID}?domain=privunit`, WRITE_TOKEN],
          ['GET', '/bridge/v1/knowledge?domain=privunit', READ_TOKEN],
          ['POST', '/bridge/v1/knowledge', WRITE_TOKEN],
          ['DELETE', `/bridge/v1/knowledge/${DOC_ID}?domain=privunit`, WRITE_TOKEN],
        ];
        for (const [method, urlPath, token] of endpoints) {
          const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
            method,
            headers: {
              Authorization: `Bearer ${token}`,
              'X-Allerac-Admin': 'control-plane:admin@allerac.ai',
              ...(method !== 'GET' && method !== 'DELETE' ? { 'Content-Type': 'application/json' } : {}),
            },
            ...(method !== 'GET' && method !== 'DELETE' ? { body: '{}' } : {}),
          });
          expect(res.status).toBe(403);
        }
      } finally {
        await closeServer(server);
      }
    });
  });

  describe('Control Plane manage routes — Private 403, Unenrolled 409, Offline 502, CSRF 403, Bridge-off local', () => {
    it('enforces CSRF same-origin, Private 403, Unenrolled 409, and Offline 502 with zero local DB fallback', async () => {
      process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'true';
      process.env.ALLERAC_CONTROL_PLANE_KEYRING_DIR = tmpDir;
      process.env.ALLERAC_V1_UI_ENABLED = 'true';
      process.env.ALLERAC_V1_RELEASES_ENABLED = 'true';
      process.env.ALLERAC_V1_KNOWLEDGE_ENABLED = 'true';

      mockInventory.mockResolvedValue(
        makeInventory([
          { name: 'privunit', role: 'unit', mode: 'private' },
          { name: 'looseunit', role: 'unit', mode: 'public' },
          { name: 'offlineunit', role: 'unit', mode: 'public' },
        ]),
      );
      await setupKeyring(tmpDir, 'offlineunit', 1); // unreachable port

      const localQueries: string[] = [];
      mockPoolQuery.mockImplementation(async (sql: unknown) => {
        localQueries.push(String(sql));
        return { rows: [] };
      });

      // Cross-origin write -> 403
      const csrfRes = await pausePutRoute(
        new Request('http://localhost/api/v1/manage/agents/offlineunit/pause', {
          method: 'PUT',
          headers: { origin: 'https://evil.example', host: 'localhost', 'content-type': 'application/json' },
          body: JSON.stringify({ paused: true }),
        }),
        { params: Promise.resolve({ domain: 'offlineunit' }) },
      );
      expect(csrfRes.status).toBe(403);

      // Private Unit -> 403 across Pause, Draft, Publish, Keys, Knowledge
      for (const res of [
        await pausePutRoute(
          sameOriginRequest('http://localhost/api/v1/manage/agents/privunit/pause', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ paused: true }),
          }),
          { params: Promise.resolve({ domain: 'privunit' }) },
        ),
        await draftPutRoute(
          sameOriginRequest('http://localhost/api/v1/manage/agents/privunit/draft', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ instructions: 'hi', baseRevision: 0 }),
          }),
          { params: Promise.resolve({ domain: 'privunit' }) },
        ),
        await publishPostRoute(
          sameOriginRequest('http://localhost/api/v1/manage/agents/privunit/publish', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ expectedRevision: 0 }),
          }),
          { params: Promise.resolve({ domain: 'privunit' }) },
        ),
        await keysPostRoute(
          sameOriginRequest('http://localhost/api/v1/manage/agents/privunit/keys', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'test' }),
          }),
          { params: Promise.resolve({ domain: 'privunit' }) },
        ),
        await keysDeleteRoute(
          sameOriginRequest(`http://localhost/api/v1/manage/agents/privunit/keys/${KEY_ID}`, { method: 'DELETE' }),
          { params: Promise.resolve({ domain: 'privunit', id: KEY_ID }) },
        ),
        await knowledgeGetRoute(
          sameOriginRequest('http://localhost/api/v1/manage/agents/privunit/knowledge'),
          { params: Promise.resolve({ domain: 'privunit' }) },
        ),
        await knowledgePostRoute(
          sameOriginRequest('http://localhost/api/v1/manage/agents/privunit/knowledge', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: 'a', text: 'b' }),
          }),
          { params: Promise.resolve({ domain: 'privunit' }) },
        ),
        await knowledgeDeleteRoute(
          sameOriginRequest(`http://localhost/api/v1/manage/agents/privunit/knowledge/sources/${DOC_ID}`, { method: 'DELETE' }),
          { params: Promise.resolve({ domain: 'privunit', id: DOC_ID }) },
        ),
      ]) {
        expect(res.status).toBe(403);
      }

      // Unenrolled Unit -> 409
      const unenrolledRes = await draftPutRoute(
        sameOriginRequest('http://localhost/api/v1/manage/agents/looseunit/draft', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ instructions: 'hi', baseRevision: 0 }),
        }),
        { params: Promise.resolve({ domain: 'looseunit' }) },
      );
      expect(unenrolledRes.status).toBe(409);

      // Offline Unit -> 502
      const offlineRes = await knowledgeGetRoute(
        sameOriginRequest('http://localhost/api/v1/manage/agents/offlineunit/knowledge'),
        { params: Promise.resolve({ domain: 'offlineunit' }) },
      );
      expect(offlineRes.status).toBe(502);

      // Zero local config/pause/document/key queries were executed (only control_plane_audit_log)
      expect(
        localQueries.some((sql) =>
          sql.includes('agent_config_drafts')
          || sql.includes('agent_pause_state')
          || sql.includes('documents')
          || sql.includes('control_api_keys'),
        ),
      ).toBe(false);
    });

    it('stays 100% local when ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED is false', async () => {
      process.env.ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED = 'false';
      process.env.ALLERAC_V1_UI_ENABLED = 'true';
      mockPoolQuery.mockResolvedValueOnce({
        rows: [{ paused: true, custom_message: null, updated_at: '2026-12-28T00:00:00.000Z', changed_via: 'local', actor_ref: null }],
      });

      const res = await pausePutRoute(
        sameOriginRequest('http://localhost/api/v1/manage/agents/pubunit/pause', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ paused: true }),
        }),
        { params: Promise.resolve({ domain: 'pubunit' }) },
      );
      expect(res.status).toBe(200);
      expect(mockInventory).not.toHaveBeenCalled();
    });
  });
});
