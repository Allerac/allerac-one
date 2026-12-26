/**
 * Read-only admin tools for the V1 Clippy helper.
 * Results never include secrets, API keys, tokens, credentials, or user PII.
 */

import Redis from 'ioredis';
import pool from '@/app/clients/db';
import { readUnitsInventory, type InventoryUnit } from '@/app/lib/units-inventory';
import { clippyModelId } from '@/app/lib/v1-clippy';
import { OLLAMA_BASE_URL } from '@/app/services/llm/provider-credentials';
import { checkPiinoReadiness, isPiinoEnabled } from '@/app/services/privacy/piino-client';

export const CLIPPY_TOOL_NAMES = ['get_units_summary', 'get_unit_health', 'get_server_health'] as const;
export type ClippyToolName = (typeof CLIPPY_TOOL_NAMES)[number];

const MAX_LISTED_UNITS = 64;
const HEALTH_WINDOW_HOURS = 24;

export interface ClippyUnitSummaryItem {
  slug: string;
  name: string;
  role: string;
  status: string;
  reachable: boolean;
  enabled: boolean;
}

export interface UnitsSummary {
  available: boolean;
  reason: string | null;
  total: number;
  active: number;
  inactive: number;
  units: ClippyUnitSummaryItem[];
}

export interface UnitHealthItem {
  slug: string;
  name: string;
  status: string;
  reachable: boolean;
  unhealthyContainers: number;
  monthRequests: number | null;
  monthUsd: number | null;
  requests24h: number | null;
  errors24h: number | null;
  localProvider24h: number | null;
}

export interface UnitHealthOverview {
  available: boolean;
  reason: string | null;
  windowHours: number;
  units: UnitHealthItem[];
}

export interface ServerHealth {
  postgres: { reachable: boolean };
  ollama: { reachable: boolean; model: string; modelLoaded: boolean | null };
  redis: { configured: boolean; reachable: boolean | null };
  piino: { enabled: boolean; ready: boolean | null };
  uptimeSeconds: number;
}

function summarizeUnit(unit: InventoryUnit): ClippyUnitSummaryItem {
  const running = unit.status === 'running';
  return {
    slug: unit.name,
    name: unit.name,
    role: unit.role,
    status: unit.status,
    reachable: unit.probe.reachable,
    enabled: running,
  };
}

export async function getUnitsSummary(): Promise<UnitsSummary> {
  const result = await readUnitsInventory();
  if (!result.available) {
    return {
      available: false,
      reason: result.reason,
      total: 0,
      active: 0,
      inactive: 0,
      units: [],
    };
  }

  const units = result.inventory.units.slice(0, MAX_LISTED_UNITS).map(summarizeUnit);
  const active = units.filter((unit) => unit.status === 'running').length;
  return {
    available: true,
    reason: null,
    total: units.length,
    active,
    inactive: units.length - active,
    units,
  };
}

interface TraceStats {
  requests: number;
  errors: number;
  localProvider: number;
}

async function loadTraceStats(): Promise<Map<string, TraceStats> | null> {
  try {
    const rows = (await pool.query(
      `SELECT domain_slug,
              COUNT(*)::int AS requests,
              COUNT(*) FILTER (WHERE error IS NOT NULL AND btrim(error) <> '')::int AS errors,
              COUNT(*) FILTER (WHERE lower(provider) = 'ollama')::int AS local_provider
         FROM message_traces
        WHERE created_at >= NOW() - ($1::int * INTERVAL '1 hour')
          AND domain_slug IS NOT NULL
        GROUP BY domain_slug
        ORDER BY domain_slug
        LIMIT $2`,
      [HEALTH_WINDOW_HOURS, MAX_LISTED_UNITS],
    )).rows as Array<Record<string, unknown>>;

    const stats = new Map<string, TraceStats>();
    for (const row of rows) {
      const slug = typeof row.domain_slug === 'string' ? row.domain_slug : '';
      if (!slug) continue;
      stats.set(slug, {
        requests: Number(row.requests ?? 0),
        errors: Number(row.errors ?? 0),
        localProvider: Number(row.local_provider ?? 0),
      });
    }
    return stats;
  } catch {
    return null;
  }
}

export async function getUnitHealth(): Promise<UnitHealthOverview> {
  const result = await readUnitsInventory();
  const traces = await loadTraceStats();

  if (!result.available) {
    return {
      available: false,
      reason: result.reason,
      windowHours: HEALTH_WINDOW_HOURS,
      units: [],
    };
  }

  const units = result.inventory.units.slice(0, MAX_LISTED_UNITS).map((unit) => {
    const trace = traces?.get(unit.name);
    const unhealthyContainers = unit.containers.filter(
      (container) => container.health === 'unhealthy' || container.state === 'exited' || container.state === 'dead',
    ).length;
    return {
      slug: unit.name,
      name: unit.name,
      status: unit.status,
      reachable: unit.probe.reachable,
      unhealthyContainers,
      monthRequests: unit.spend ? unit.spend.monthRequests : null,
      monthUsd: unit.spend ? unit.spend.monthUsd : null,
      requests24h: traces ? (trace?.requests ?? 0) : null,
      errors24h: traces ? (trace?.errors ?? 0) : null,
      localProvider24h: traces ? (trace?.localProvider ?? 0) : null,
    };
  });

  return {
    available: true,
    reason: null,
    windowHours: HEALTH_WINDOW_HOURS,
    units,
  };
}

async function postgresReachable(): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

function safeHttpBase(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

async function ollamaStatus(model: string): Promise<ServerHealth['ollama']> {
  const base = safeHttpBase(OLLAMA_BASE_URL);
  if (!base) return { reachable: false, model, modelLoaded: null };
  try {
    const response = await fetch(`${base}/api/tags`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return { reachable: false, model, modelLoaded: null };
    const data = await response.json() as { models?: Array<{ name?: string }> };
    const names = (data.models ?? []).map((entry) => entry.name ?? '');
    const loaded = names.includes(model) || names.includes(`${model}:latest`);
    return { reachable: true, model, modelLoaded: loaded };
  } catch {
    return { reachable: false, model, modelLoaded: null };
  }
}

async function redisStatus(): Promise<ServerHealth['redis']> {
  const url = process.env.REDIS_URL?.trim();
  if (!url) return { configured: false, reachable: null };
  let client: Redis | null = null;
  try {
    client = new Redis(url, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 1000,
      commandTimeout: 1000,
      lazyConnect: true,
      retryStrategy: () => null,
    });
    client.on('error', () => {});
    await client.connect();
    const pong = await client.ping();
    return { configured: true, reachable: pong === 'PONG' };
  } catch {
    return { configured: true, reachable: false };
  } finally {
    if (client) client.disconnect();
  }
}

export async function getServerHealth(): Promise<ServerHealth> {
  const model = clippyModelId();
  const [postgres, ollama, redis] = await Promise.all([
    postgresReachable(),
    ollamaStatus(model),
    redisStatus(),
  ]);

  const piinoEnabled = isPiinoEnabled();
  let piinoReady: boolean | null = null;
  if (piinoEnabled) {
    const readiness = await checkPiinoReadiness();
    piinoReady = readiness.ok;
  }

  return {
    postgres: { reachable: postgres },
    ollama,
    redis,
    piino: { enabled: piinoEnabled, ready: piinoReady },
    uptimeSeconds: Math.round(process.uptime()),
  };
}

export async function runClippyTool(name: string): Promise<unknown> {
  switch (name) {
    case 'get_units_summary':
      return getUnitsSummary();
    case 'get_unit_health':
      return getUnitHealth();
    case 'get_server_health':
      return getServerHealth();
    default:
      return null;
  }
}

export function isClippyToolName(name: string): name is ClippyToolName {
  return (CLIPPY_TOOL_NAMES as readonly string[]).includes(name);
}
