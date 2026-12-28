/**
 * Control Plane (main installation) outbound client for the V2.1 Bridge.
 *
 * Security invariants (Allerac Security GO CONDICIONAL):
 * - Anti-SSRF: resolves target ONLY from readUnitsInventory() (role === 'unit')
 *   + UNIT_NAME_RE + validated container hostname & port. Never accepts
 *   arbitrary URLs or IP addresses.
 * - Uses redirect: 'error' (fails closed on 3xx), strict timeout
 *   (AbortSignal.timeout), response byte cap, and Cache-Control: no-store.
 * - Always derives X-Allerac-Admin strictly from the server-side authenticated
 *   admin identity (never forwarding any browser-supplied header).
 */

import {
  BRIDGE_CLIENT_TIMEOUT_MS,
  BRIDGE_HOSTNAME_RE,
  BRIDGE_RESPONSE_MAX_BYTES,
  BRIDGE_TEST_TIMEOUT_MS,
  DOMAIN_SLUG_RE,
  UUID_RE,
  controlPlaneBridgePort,
  isControlPlaneBridgeEnabled,
  sanitizeBridgeAdminRef,
} from '@/app/lib/control-plane-bridge-config';
import type {
  BridgeHealthPayload,
  BridgeOverviewPayload,
  BridgeSpendPayload,
} from '@/app/lib/control-plane-bridge-server';
import type { MonitorConversation } from '@/app/lib/v1-traces';
import type { MonitorMetricsResult } from '@/app/lib/v1-monitor-metrics';
import {
  type BridgeScope,
  getControlPlaneUnitCredential,
} from '@/app/lib/control-plane-keyring';
import {
  type UnitsInventoryResult,
  UNIT_NAME_RE,
  readUnitsInventory,
} from '@/app/lib/units-inventory';

export type BridgeErrorKind =
  | 'disabled'
  | 'invalid_unit'
  | 'unknown_unit'
  | 'unenrolled'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'invalid_request'
  | 'unreachable'
  | 'error';

export type BridgeResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: BridgeErrorKind; status?: number; message: string; code?: string };

export interface BridgeClientOptions {
  env?: Record<string, string | undefined>;
  keyringDir?: string;
  inventory?: UnitsInventoryResult;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const MONTH_RE = /^\d{4}-\d{2}$/;

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | null> {
  const cl = response.headers.get('content-length');
  if (cl !== null) {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) return null;
  }

  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total).toString('utf8');
}

async function callUnitBridge<T>(
  unit: string,
  method: 'GET' | 'POST',
  scope: BridgeScope,
  bridgePath: string,
  adminIdentity: string,
  options: BridgeClientOptions = {},
  jsonBody?: unknown,
): Promise<BridgeResult<T>> {
  const env = options.env ?? process.env;
  if (!isControlPlaneBridgeEnabled(env)) {
    return { ok: false, kind: 'disabled', message: 'Control Plane Bridge is disabled' };
  }

  if (!UNIT_NAME_RE.test(unit)) {
    return { ok: false, kind: 'invalid_unit', message: 'Invalid unit slug' };
  }

  if (!bridgePath.startsWith('/bridge/v1/') || bridgePath.includes('..') || /[\s@]/.test(bridgePath)) {
    return { ok: false, kind: 'error', message: 'Invalid bridge path' };
  }

  const invResult = options.inventory ?? await readUnitsInventory({ env });
  if (!invResult.available) {
    return { ok: false, kind: 'unknown_unit', message: 'Units inventory unavailable' };
  }

  const invUnit = invResult.inventory.units.find((u) => u.name === unit && u.role === 'unit');
  if (!invUnit) {
    return { ok: false, kind: 'unknown_unit', message: `Unknown remote unit: ${unit}` };
  }

  const cred = await getControlPlaneUnitCredential(unit, { dir: options.keyringDir, env });
  const token = scope === 'read' ? cred?.readToken : cred?.writeToken;
  if (!cred || !token) {
    return { ok: false, kind: 'unenrolled', message: `Unit ${unit} is not enrolled for ${scope} bridge access` };
  }

  const host = cred.host ?? `${unit}-app`;
  if (!BRIDGE_HOSTNAME_RE.test(host)) {
    return { ok: false, kind: 'error', message: 'Invalid bridge target host' };
  }
  const port = cred.port ?? controlPlaneBridgePort(env);
  const targetUrl = `http://${host}:${port}${bridgePath}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Cache-Control': 'no-store',
  };

  // Always derive X-Allerac-Admin strictly from the server-side authenticated admin identity.
  const sanitizedAdmin = sanitizeBridgeAdminRef(adminIdentity);
  if (sanitizedAdmin) {
    headers['X-Allerac-Admin'] = sanitizedAdmin;
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? BRIDGE_CLIENT_TIMEOUT_MS;

  let response: Response;
  try {
    if (jsonBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    response = await fetchFn(targetUrl, {
      method,
      headers,
      ...(jsonBody !== undefined ? { body: JSON.stringify(jsonBody) } : {}),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      kind: 'unreachable',
      message: error instanceof Error ? error.message : 'Bridge request failed',
    };
  }

  if (response.status === 401) {
    return { ok: false, kind: 'unauthorized', status: 401, message: 'Bridge authentication failed' };
  }
  if (response.status === 403) {
    return { ok: false, kind: 'forbidden', status: 403, message: 'Bridge access forbidden' };
  }
  if (response.status === 404) {
    return { ok: false, kind: 'not_found', status: 404, message: 'Bridge resource not found' };
  }
  if (response.status === 400 || response.status === 413 || response.status === 422) {
    const detail = await readBoundedResponseText(response, BRIDGE_RESPONSE_MAX_BYTES).catch(() => null);
    let code: string | undefined;
    let message = 'Bridge rejected the request';
    if (detail) {
      try {
        const parsedError = JSON.parse(detail) as { code?: unknown; error?: unknown };
        if (typeof parsedError.code === 'string') code = parsedError.code.slice(0, 64);
        if (typeof parsedError.error === 'string') message = parsedError.error.slice(0, 300);
      } catch {
        // Keep the generic message.
      }
    }
    return { ok: false, kind: 'invalid_request', status: response.status, message, ...(code ? { code } : {}) };
  }
  if (!response.ok) {
    return {
      ok: false,
      kind: 'error',
      status: response.status,
      message: `Bridge returned HTTP ${response.status}`,
    };
  }

  const text = await readBoundedResponseText(response, BRIDGE_RESPONSE_MAX_BYTES);
  if (text === null) {
    return { ok: false, kind: 'error', message: 'Bridge response exceeded size limit' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, kind: 'error', message: 'Bridge returned invalid JSON' };
  }

  if (
    typeof parsed !== 'object'
    || parsed === null
    || !('ok' in parsed)
    || (parsed as { ok?: unknown }).ok !== true
    || !('data' in parsed)
  ) {
    return { ok: false, kind: 'error', message: 'Unexpected bridge response envelope' };
  }

  return { ok: true, data: (parsed as { data: T }).data };
}

export async function fetchUnitBridgeHealth(
  unit: string,
  adminIdentity: string,
  options: BridgeClientOptions = {},
): Promise<BridgeResult<BridgeHealthPayload>> {
  return callUnitBridge<BridgeHealthPayload>(unit, 'GET', 'read', '/bridge/v1/health', adminIdentity, options);
}

export async function fetchUnitBridgeSpend(
  unit: string,
  adminIdentity: string,
  options: BridgeClientOptions & { month?: string | null } = {},
): Promise<BridgeResult<BridgeSpendPayload>> {
  const qs = options.month && MONTH_RE.test(options.month)
    ? `?month=${encodeURIComponent(options.month)}`
    : '';
  return callUnitBridge<BridgeSpendPayload>(unit, 'GET', 'read', `/bridge/v1/spend${qs}`, adminIdentity, options);
}

export async function fetchUnitBridgeOverview(
  unit: string,
  adminIdentity: string,
  options: BridgeClientOptions & { domain?: string | null } = {},
): Promise<BridgeResult<BridgeOverviewPayload>> {
  const qs = options.domain && DOMAIN_SLUG_RE.test(options.domain)
    ? `?domain=${encodeURIComponent(options.domain)}`
    : '';
  return callUnitBridge<BridgeOverviewPayload>(unit, 'GET', 'read', `/bridge/v1/overview${qs}`, adminIdentity, options);
}

// ---------------------------------------------------------------------------
// Batch 2: remote Monitor (read scope) and Test (write scope) for public Units.
// ---------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface BridgeMonitorConversationsQuery {
  domain?: string | null;
  apiKeyId?: string | null;
  flaggedOnly?: boolean;
  errorsOnly?: boolean;
  from?: string | null;
  to?: string | null;
  limit?: number | null;
}

export interface BridgeMonitorConversationsPayload {
  conversations: MonitorConversation[];
  privateMode?: boolean;
}

export interface BridgeMonitorConversationDetail {
  conversation: {
    id: string;
    title: string;
    domainSlug: string | null;
    apiKeyId: string | null;
    createdAt: string | null;
  };
  messages: Array<Record<string, unknown>>;
  traces: Array<Record<string, unknown>>;
}

export interface BridgeMonitorMetricsQuery {
  domain: string;
  from?: string | null;
  to?: string | null;
  days?: string | null;
}

export interface BridgeTestRequest {
  domain: string;
  message: string;
  mode?: 'draft' | 'published';
  instructions?: string;
  locale?: string;
  conversationId?: string;
}

export interface BridgeTestPreview {
  conversationId: string;
  content: string;
  messageId: string | null;
  trace: Record<string, unknown> | null;
  mode: 'draft' | 'published';
}

function buildQuery(params: Array<[string, string | null | undefined]>): string {
  const q = new URLSearchParams();
  for (const [key, value] of params) {
    if (value !== null && value !== undefined && value !== '') q.set(key, value);
  }
  const text = q.toString();
  return text ? `?${text}` : '';
}

export async function fetchUnitBridgeMonitorConversations(
  unit: string,
  adminIdentity: string,
  query: BridgeMonitorConversationsQuery = {},
  options: BridgeClientOptions = {},
): Promise<BridgeResult<BridgeMonitorConversationsPayload>> {
  if (query.domain && !DOMAIN_SLUG_RE.test(query.domain)) {
    return { ok: false, kind: 'invalid_request', status: 400, message: 'Invalid domain' };
  }
  if (query.apiKeyId && !UUID_RE.test(query.apiKeyId)) {
    return { ok: false, kind: 'invalid_request', status: 400, message: 'Invalid apiKeyId' };
  }
  const qs = buildQuery([
    ['domain', query.domain && DOMAIN_SLUG_RE.test(query.domain) ? query.domain : null],
    ['apiKeyId', query.apiKeyId && UUID_RE.test(query.apiKeyId) ? query.apiKeyId : null],
    ['flagged', query.flaggedOnly ? '1' : null],
    ['errors', query.errorsOnly ? '1' : null],
    ['from', query.from && DATE_RE.test(query.from) ? query.from : null],
    ['to', query.to && DATE_RE.test(query.to) ? query.to : null],
    ['limit', query.limit && Number.isInteger(query.limit) && query.limit > 0 ? String(Math.min(query.limit, 200)) : null],
  ]);
  return callUnitBridge<BridgeMonitorConversationsPayload>(
    unit, 'GET', 'read', `/bridge/v1/monitor/conversations${qs}`, adminIdentity, options,
  );
}

export async function fetchUnitBridgeMonitorConversation(
  unit: string,
  conversationId: string,
  adminIdentity: string,
  options: BridgeClientOptions & { domain?: string | null } = {},
): Promise<BridgeResult<BridgeMonitorConversationDetail>> {
  if (!UUID_RE.test(conversationId)) {
    return { ok: false, kind: 'invalid_request', status: 400, message: 'Invalid conversation id' };
  }
  if (options.domain && !DOMAIN_SLUG_RE.test(options.domain)) {
    return { ok: false, kind: 'invalid_request', status: 400, message: 'Invalid domain' };
  }
  const qs = buildQuery([['domain', options.domain ?? null]]);
  return callUnitBridge<BridgeMonitorConversationDetail>(
    unit, 'GET', 'read', `/bridge/v1/monitor/conversations/${conversationId.toLowerCase()}${qs}`, adminIdentity, options,
  );
}

export async function fetchUnitBridgeMonitorMetrics(
  unit: string,
  adminIdentity: string,
  query: BridgeMonitorMetricsQuery,
  options: BridgeClientOptions = {},
): Promise<BridgeResult<{ metrics: MonitorMetricsResult }>> {
  if (!DOMAIN_SLUG_RE.test(query.domain)) {
    return { ok: false, kind: 'invalid_request', status: 400, message: 'Invalid domain' };
  }
  const qs = buildQuery([
    ['domain', query.domain],
    ['from', query.from && DATE_RE.test(query.from) ? query.from : null],
    ['to', query.to && DATE_RE.test(query.to) ? query.to : null],
    ['days', query.days && /^\d{1,3}$/.test(query.days) ? query.days : null],
  ]);
  return callUnitBridge<{ metrics: MonitorMetricsResult }>(
    unit, 'GET', 'read', `/bridge/v1/monitor/metrics${qs}`, adminIdentity, options,
  );
}

/**
 * Runs one remote Test turn on a public Unit. Uses the write token (inference
 * costs money and writes a conversation/trace on the Unit) and a longer bounded
 * timeout than metadata reads. The admin identity is server-derived.
 */
export async function runUnitBridgeTest(
  unit: string,
  adminIdentity: string,
  request: BridgeTestRequest,
  options: BridgeClientOptions = {},
): Promise<BridgeResult<{ preview: BridgeTestPreview }>> {
  if (!DOMAIN_SLUG_RE.test(request.domain)) {
    return { ok: false, kind: 'invalid_request', status: 400, message: 'Invalid domain' };
  }
  if (request.conversationId && !UUID_RE.test(request.conversationId)) {
    return { ok: false, kind: 'invalid_request', status: 400, message: 'Invalid conversation id' };
  }
  return callUnitBridge<{ preview: BridgeTestPreview }>(
    unit,
    'POST',
    'write',
    '/bridge/v1/test',
    adminIdentity,
    { timeoutMs: BRIDGE_TEST_TIMEOUT_MS, ...options },
    {
      domain: request.domain,
      message: request.message,
      ...(request.mode ? { mode: request.mode } : {}),
      ...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
      ...(request.locale ? { locale: request.locale } : {}),
      ...(request.conversationId ? { conversationId: request.conversationId } : {}),
    },
  );
}
