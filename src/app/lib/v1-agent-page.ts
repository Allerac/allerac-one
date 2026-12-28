/**
 * V1 Agent page data and mutations (spec section 4): fixed header, Overview,
 * Pause kill switch, Configure tools/model/rules, and Publish.
 *
 * All mutations and public-path pause checks are flag-gated so behavior with
 * V1 flags off stays completely unchanged.
 */

import pool from '@/app/clients/db';
import { isPrivateOrMisconfigured } from '@/app/lib/v2-private-units';
import { loadV1DesktopData } from '@/app/lib/v1-desktop';
import { fallbackModelId, isBudgetFallbackEnabled, monthKey, serverTimeZone } from '@/app/lib/v1-budget';
import { getActiveRelease, getDraft, isReleasesEnabled } from '@/app/lib/v1-releases';
import { isSystemAppsEnabled } from '@/app/lib/v1-system-apps';
import { isTracesEnabled } from '@/app/lib/v1-traces';
import { isKnowledgeEnabled } from '@/app/lib/v1-knowledge';
import { findModel, resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import { MODELS } from '@/app/services/llm/models';
import { randomBytes } from 'crypto';
import { TOOL_REGISTRY } from '@/app/tools/tools';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { MANAGE_SCOPES } from '@/app/lib/v1-control-plane';
import { isControlPlaneBridgeEnabled } from '@/app/lib/control-plane-bridge-config';
import { fetchUnitBridgeOverview, fetchUnitBridgePublish } from '@/app/lib/control-plane-bridge-client';
import { resolveRemoteBridgeAccess } from '@/app/lib/control-plane-bridge-routing';
import { type InventoryUnitMode, readUnitsInventory } from '@/app/lib/units-inventory';

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

/** Pause check on public API runs only when a V1 runtime flag is on. */
export function isAgentPauseEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return isReleasesEnabled(env) || isBudgetFallbackEnabled(env);
}

export interface AgentPauseState {
  paused: boolean;
  customMessage: string | null;
  updatedAt: string | null;
  changedVia?: 'local' | 'control-plane';
  actorRef?: string | null;
}

export async function getAgentPause(domain: string): Promise<AgentPauseState> {
  try {
    const res = await pool.query(
      'SELECT paused, custom_message, updated_at FROM agent_pause_state WHERE domain_slug = $1',
      [domain],
    );
    const row = res?.rows?.[0];
    if (!row) return { paused: false, customMessage: null, updatedAt: null };
    return {
      paused: row.paused === true,
      customMessage: row.custom_message == null ? null : String(row.custom_message),
      updatedAt: iso(row.updated_at),
    };
  } catch {
    return { paused: false, customMessage: null, updatedAt: null };
  }
}

export async function setAgentPause(
  domain: string,
  paused: boolean,
  customMessage: string | null,
  userId: string | null,
  attribution?: { changedVia?: 'local' | 'control-plane'; actorRef?: string | null },
): Promise<AgentPauseState> {
  const changedVia = attribution?.changedVia === 'control-plane' ? 'control-plane' : 'local';
  const actorRef = attribution?.actorRef ?? null;
  let row: Record<string, unknown>;
  try {
    row = (await pool.query(
      `INSERT INTO agent_pause_state (domain_slug, paused, custom_message, updated_by, changed_via, actor_ref, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (domain_slug) DO UPDATE
         SET paused = EXCLUDED.paused, custom_message = EXCLUDED.custom_message,
             updated_by = EXCLUDED.updated_by, changed_via = EXCLUDED.changed_via,
             actor_ref = EXCLUDED.actor_ref, updated_at = NOW()
       RETURNING paused, custom_message, updated_at, changed_via, actor_ref`,
      [domain, paused, customMessage?.trim() || null, userId, changedVia, actorRef],
    )).rows[0];
  } catch (error) {
    if (!(error && typeof error === 'object' && (error as { code?: unknown }).code === '42703')) throw error;
    row = (await pool.query(
      `INSERT INTO agent_pause_state (domain_slug, paused, custom_message, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (domain_slug) DO UPDATE
         SET paused = EXCLUDED.paused, custom_message = EXCLUDED.custom_message,
             updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING paused, custom_message, updated_at`,
      [domain, paused, customMessage?.trim() || null, userId],
    )).rows[0];
  }
  return {
    paused: row.paused === true,
    customMessage: row.custom_message == null ? null : String(row.custom_message),
    updatedAt: iso(row.updated_at),
    changedVia: row.changed_via === 'control-plane' ? 'control-plane' : changedVia,
    actorRef: row.actor_ref === undefined ? actorRef : (row.actor_ref == null ? null : String(row.actor_ref)),
  };
}

export interface AgentBridgeState {
  isRemoteUnit: boolean;
  status: 'connected' | 'unenrolled' | 'unreachable';
  mode?: InventoryUnitMode;
  message?: string;
  activeMemberCount?: number | null;
}

export interface AgentHeaderData {
  unit: string;
  status: string;
  reachable: boolean;
  profile: string | null;
  hostname: string | null;
  publicUrl: string | null;
  currentModel: string | null;
  monthUsd: number;
  budgetUsd: number | null;
  paused: boolean;
  spendHref: string;
  flags: {
    releases: boolean;
    knowledge: boolean;
    traces: boolean;
    systemApps: boolean;
  };
  /** Present when ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED === "true" for a remote Unit. */
  bridge?: AgentBridgeState;
}

export async function loadAgentHeaderData(
  unit: string,
  userId: string,
  adminRef?: string,
): Promise<AgentHeaderData> {
  if (isControlPlaneBridgeEnabled()) {
    const invResult = await readUnitsInventory();
    const remoteInv = invResult.available
      ? invResult.inventory.units.find((u) => u.name === unit && u.role === 'unit')
      : undefined;
    if (remoteInv) {
      const hostname = remoteInv.hostname ?? null;
      const publicUrl = hostname ? (hostname.startsWith('http') ? hostname : `https://${hostname}`) : null;
      const bridgeRes = await fetchUnitBridgeOverview(unit, adminRef ?? userId, {
        domain: unit,
        inventory: invResult,
      });
      const flags = {
        releases: isReleasesEnabled(),
        knowledge: isKnowledgeEnabled(),
        traces: isTracesEnabled(),
        systemApps: isSystemAppsEnabled(),
      };
      const spendHref = isSystemAppsEnabled() ? '/spend' : '/logs';

      if (bridgeRes.ok) {
        const remote = bridgeRes.data;
        return {
          unit,
          status: remote.pause.paused ? 'paused' : remote.health.status,
          reachable: remote.health.reachable,
          profile: remoteInv.profile ?? null,
          hostname,
          publicUrl,
          currentModel: remote.currentModel,
          monthUsd: remote.spend.monthUsd,
          budgetUsd: remote.spend.budgetUsd,
          paused: remote.pause.paused,
          spendHref,
          flags,
          bridge: {
            isRemoteUnit: true,
            status: 'connected',
            mode: remote.mode,
            activeMemberCount: remote.activeMemberCount,
          },
        };
      }

      const bridgeStatus = bridgeRes.kind === 'unenrolled' ? 'unenrolled' : 'unreachable';
      return {
        unit,
        status: remoteInv.status,
        reachable: remoteInv.probe.reachable,
        profile: remoteInv.profile ?? null,
        hostname,
        publicUrl,
        currentModel: null,
        monthUsd: remoteInv.spend?.monthUsd ?? 0,
        budgetUsd: null,
        paused: false,
        spendHref,
        flags,
        bridge: {
          isRemoteUnit: true,
          status: bridgeStatus,
          mode: remoteInv.mode ?? 'public',
          message:
            bridgeStatus === 'unenrolled'
              ? `Unit "${unit}" is not enrolled in the Control Plane Bridge yet. Write actions are disabled to prevent editing this installation's local database.`
              : `Unit "${unit}" is currently unreachable over the Control Plane Bridge (${bridgeRes.message}). Write actions are disabled.`,
        },
      };
    }
  }

  const desktop = await loadV1DesktopData();
  const agent = [...desktop.agents, ...(desktop.main ? [desktop.main] : [])].find((a) => a.name === unit);
  const tz = serverTimeZone();
  const period = monthKey(new Date(), tz);

  let currentModel: string | null = null;
  if (isReleasesEnabled()) {
    const activeRel = await getActiveRelease(unit).catch(() => null);
    const relModel = findModel(activeRel?.model?.primaryModelId);
    if (relModel) currentModel = `${relModel.id} (${relModel.provider})`;
  }
  if (!currentModel) {
    try {
      const resolved = await resolveChatModel({ userId, domainSlug: unit });
      currentModel = `${resolved.modelId} (${resolved.provider})`;
    } catch {
      currentModel = null;
    }
  }

  const spendRow = (await pool.query(
    `SELECT COALESCE(SUM(estimated_cost_usd), 0) AS month_usd
     FROM tokens_usage
     WHERE domain_slug = $1 AND to_char(timestamp AT TIME ZONE $2, 'YYYY-MM') = $3`,
    [unit, tz, period],
  ).catch(() => ({ rows: [{ month_usd: 0 }] }))).rows[0];

  const budgetRow = (await pool.query(
    'SELECT monthly_spend_usd FROM domain_rate_limit_settings WHERE domain_slug = $1',
    [unit],
  ).catch(() => ({ rows: [] }))).rows[0];

  const pause = await getAgentPause(unit);
  const hostname = agent?.hostname ?? null;

  return {
    unit,
    status: pause.paused ? 'paused' : (agent ? (agent.status === 'running' && agent.reachable ? 'running' : agent.status) : 'local'),
    reachable: agent?.reachable ?? true,
    profile: agent?.profile ?? null,
    hostname,
    publicUrl: hostname ? (hostname.startsWith('http') ? hostname : `https://${hostname}`) : null,
    currentModel,
    monthUsd: Number(spendRow?.month_usd ?? 0),
    budgetUsd: budgetRow?.monthly_spend_usd == null ? null : Number(budgetRow.monthly_spend_usd),
    paused: pause.paused,
    spendHref: isSystemAppsEnabled() ? '/spend' : '/logs',
    flags: {
      releases: isReleasesEnabled(),
      knowledge: isKnowledgeEnabled(),
      traces: isTracesEnabled(),
      systemApps: isSystemAppsEnabled(),
    },
  };
}

export interface AgentOverviewData {
  pause: AgentPauseState;
  health: {
    status: string;
    reachable: boolean;
    snapshotAgeMs: number | null;
    activeReleaseVersion: number | null;
  };
  spend: {
    todayUsd: number;
    monthUsd: number;
    budgetUsd: number | null;
    projectedMonthUsd: number;
    avgCostPerConversation: number | null;
    timeZone: string;
  };
  activity: {
    conversationsToday: number;
    conversations7d: number;
    daily7d: Array<{ day: string; count: number }>;
    avgResponseMs: number | null;
    errorRatePct: number | null;
  };
  recentConversations: Array<{
    id: string;
    title: string;
    messageCount: number;
    lastMessageAt: string | null;
    flagged: boolean;
  }>;
  alerts: string[];
  /** Present when ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED === "true" for a remote Unit. */
  bridge?: AgentBridgeState;
}

export async function loadAgentOverviewData(
  unit: string,
  adminRef?: string,
): Promise<AgentOverviewData> {
  if (isControlPlaneBridgeEnabled()) {
    const invResult = await readUnitsInventory();
    const remoteInv = invResult.available
      ? invResult.inventory.units.find((u) => u.name === unit && u.role === 'unit')
      : undefined;
    if (remoteInv) {
      const desktop = await loadV1DesktopData();
      const tz = serverTimeZone();
      const bridgeRes = await fetchUnitBridgeOverview(unit, adminRef ?? 'admin', {
        domain: unit,
        inventory: invResult,
      });

      if (bridgeRes.ok) {
        const remote = bridgeRes.data;
        return {
          pause: remote.pause,
          health: {
            status: remote.health.status,
            reachable: remote.health.reachable,
            snapshotAgeMs: desktop.snapshotAgeMs,
            activeReleaseVersion: remote.health.activeReleaseVersion,
          },
          spend: remote.spend,
          activity: remote.activity,
          recentConversations: remote.recentConversations,
          alerts: remote.alerts,
          bridge: {
            isRemoteUnit: true,
            status: 'connected',
            mode: remote.mode,
            activeMemberCount: remote.activeMemberCount,
          },
        };
      }

      const bridgeStatus = bridgeRes.kind === 'unenrolled' ? 'unenrolled' : 'unreachable';
      const snapMonth = remoteInv.spend?.monthUsd ?? 0;
      const snapToday = remoteInv.spend?.todayUsd ?? 0;
      const message =
        bridgeStatus === 'unenrolled'
          ? `Unit "${unit}" is not enrolled in the Control Plane Bridge yet. Run control-plane-enroll.sh to connect it. Write actions are disabled.`
          : `Unit "${unit}" could not be reached over the Control Plane Bridge (${bridgeRes.message}). Write actions are disabled.`;

      return {
        pause: { paused: false, customMessage: null, updatedAt: null },
        health: {
          status: remoteInv.status,
          reachable: remoteInv.probe.reachable,
          snapshotAgeMs: desktop.snapshotAgeMs,
          activeReleaseVersion: null,
        },
        spend: {
          todayUsd: snapToday,
          monthUsd: snapMonth,
          budgetUsd: null,
          projectedMonthUsd: snapMonth,
          avgCostPerConversation: null,
          timeZone: tz,
        },
        activity: {
          conversationsToday: 0,
          conversations7d: 0,
          daily7d: [],
          avgResponseMs: null,
          errorRatePct: null,
        },
        recentConversations: [],
        alerts: [message],
        bridge: {
          isRemoteUnit: true,
          status: bridgeStatus,
          mode: remoteInv.mode ?? 'public',
          message,
        },
      };
    }
  }

  const desktop = await loadV1DesktopData();
  const agent = [...desktop.agents, ...(desktop.main ? [desktop.main] : [])].find((a) => a.name === unit);
  const pause = await getAgentPause(unit);
  const tz = serverTimeZone();
  const now = new Date();
  const period = monthKey(now, tz);

  const activeRelease = isReleasesEnabled() ? await getActiveRelease(unit).catch(() => null) : null;

  const spendRow = (await pool.query(
    `SELECT
       COALESCE(SUM(estimated_cost_usd) FILTER (
         WHERE to_char(timestamp AT TIME ZONE $2, 'YYYY-MM-DD') = to_char($3::timestamptz AT TIME ZONE $2, 'YYYY-MM-DD')
       ), 0) AS today_usd,
       COALESCE(SUM(estimated_cost_usd), 0) AS month_usd,
       COUNT(DISTINCT conversation_id) FILTER (WHERE conversation_id IS NOT NULL) AS conv_count
     FROM tokens_usage
     WHERE domain_slug = $1 AND to_char(timestamp AT TIME ZONE $2, 'YYYY-MM') = $4`,
    [unit, tz, now.toISOString(), period],
  )).rows[0] ?? {};

  const budgetRow = (await pool.query(
    'SELECT monthly_spend_usd FROM domain_rate_limit_settings WHERE domain_slug = $1',
    [unit],
  ).catch(() => ({ rows: [] }))).rows[0];

  const monthUsd = Number(spendRow.month_usd ?? 0);
  const todayUsd = Number(spendRow.today_usd ?? 0);
  const convCount = Number(spendRow.conv_count ?? 0);
  const budgetUsd = budgetRow?.monthly_spend_usd == null ? null : Number(budgetRow.monthly_spend_usd);

  const dayOfMonth = Math.max(1, Number(new Intl.DateTimeFormat('en-CA', { timeZone: tz, day: '2-digit' }).format(now)));
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const projectedMonthUsd = Number(((monthUsd / dayOfMonth) * daysInMonth).toFixed(4));

  const daily7dRows = (await pool.query(
    `SELECT to_char(created_at AT TIME ZONE $2, 'YYYY-MM-DD') AS day, COUNT(*) AS n
     FROM chat_conversations
     WHERE domain_slug = $1 AND created_at >= NOW() - interval '7 days'
     GROUP BY 1 ORDER BY 1`,
    [unit, tz],
  )).rows;

  const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const daily7d = daily7dRows.map((r: Record<string, unknown>) => ({ day: String(r.day), count: Number(r.n ?? 0) }));
  const conversations7d = daily7d.reduce((s, d) => s + d.count, 0);
  const conversationsToday = daily7d.find((d) => d.day === todayKey)?.count ?? 0;

  const traceStats = (await pool.query(
    `SELECT AVG(duration_ms) AS avg_ms,
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE error IS NOT NULL) AS errs
     FROM message_traces
     WHERE domain_slug = $1 AND created_at >= NOW() - interval '7 days'`,
    [unit],
  ).catch(() => ({ rows: [{}] }))).rows[0] ?? {};

  const traceTotal = Number(traceStats.total ?? 0);
  const traceErrs = Number(traceStats.errs ?? 0);
  const avgResponseMs = traceStats.avg_ms == null ? null : Math.round(Number(traceStats.avg_ms));
  const errorRatePct = traceTotal > 0 ? Number(((traceErrs / traceTotal) * 100).toFixed(1)) : null;

  const recentRows = isPrivateOrMisconfigured()
    ? []
    : (await pool.query(
      `SELECT c.id, c.title,
              (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS msg_count,
              (SELECT MAX(m.created_at) FROM chat_messages m WHERE m.conversation_id = c.id) AS last_at,
              EXISTS (SELECT 1 FROM message_flags f WHERE f.conversation_id = c.id) AS flagged
       FROM chat_conversations c
       WHERE c.domain_slug = $1
       ORDER BY last_at DESC NULLS LAST, c.created_at DESC
       LIMIT 5`,
      [unit],
    )).rows;

  const alerts: string[] = [];
  if (pause.paused) alerts.push('Agent is currently paused.');
  if (budgetUsd && budgetUsd > 0 && monthUsd / budgetUsd >= 0.8) {
    alerts.push(`Monthly spend is at ${Math.round((monthUsd / budgetUsd) * 100)}% of budget ($${monthUsd.toFixed(2)} / $${budgetUsd.toFixed(2)}).`);
  }
  if (traceErrs >= 3) alerts.push(`${traceErrs} traced error(s) in the last 7 days.`);
  if (agent && (agent.status !== 'running' || !agent.reachable)) {
    alerts.push(`Unit status: ${agent.status}${agent.reachable ? '' : ' (not reachable)'}.`);
  }

  return {
    pause,
    health: {
      status: agent ? agent.status : 'local',
      reachable: agent?.reachable ?? true,
      snapshotAgeMs: desktop.snapshotAgeMs,
      activeReleaseVersion: activeRelease?.version ?? null,
    },
    spend: {
      todayUsd,
      monthUsd,
      budgetUsd,
      projectedMonthUsd,
      avgCostPerConversation: convCount > 0 ? Number((monthUsd / convCount).toFixed(4)) : null,
      timeZone: tz,
    },
    activity: {
      conversationsToday,
      conversations7d,
      daily7d,
      avgResponseMs,
      errorRatePct,
    },
    recentConversations: recentRows.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      title: String(r.title ?? ''),
      messageCount: Number(r.msg_count ?? 0),
      lastMessageAt: iso(r.last_at),
      flagged: r.flagged === true,
    })),
    alerts,
  };
}

// Configure metadata (skill id + catalogs; tools/rules/model live in versioned drafts/releases)

export interface AgentRulesConfig {
  forbiddenTopics: string;
  language: string;
  piinoProtection: boolean;
  dontKnowMessage: string;
  ragOnly: boolean;
}

export interface AgentConfigData {
  skillId: string | null;
  resolvedDomainSlug: string;
  tools: Record<string, boolean>;
  toolCatalog: Array<{ name: string; label: string; description: string; group: string }>;
  model: {
    primaryModelId: string | null;
    fallbackModelId: string | null;
    temperature: number | null;
    maxTokens: number | null;
    budgetUsd: number | null;
    availableModels: Array<{ id: string; name: string; provider: string }>;
  };
  rules: AgentRulesConfig;
}

/**
 * Resolves the linked default skill for a domain, normalizing hyphenated unit
 * names (e.g. "allerac-web") to domain slugs (e.g. "alleracweb").
 */
export async function resolveDomainSkillId(domain: string): Promise<{ skillId: string | null; domainSlug: string }> {
  const normalized = domain.replace(/-/g, '');
  const dsd = (await pool.query(
    `SELECT domain_slug, skill_id
     FROM domain_skill_defaults
     WHERE domain_slug = $1 OR replace(domain_slug, '-', '') = $2
     ORDER BY (domain_slug = $1) DESC
     LIMIT 1`,
    [domain, normalized],
  ).catch(() => ({ rows: [] }))).rows[0];
  if (dsd?.skill_id) {
    return { skillId: String(dsd.skill_id), domainSlug: String(dsd.domain_slug) };
  }
  const sk = (await pool.query(
    `SELECT id, name
     FROM skills
     WHERE name = $1 OR replace(name, '-', '') = $2
     ORDER BY (name = $1) DESC
     LIMIT 1`,
    [domain, normalized],
  ).catch(() => ({ rows: [] }))).rows[0];
  if (sk?.id) {
    return { skillId: String(sk.id), domainSlug: String(sk.name) };
  }
  return { skillId: null, domainSlug: domain };
}

export async function loadAgentConfigData(domain: string): Promise<AgentConfigData> {
  const [{ skillId, domainSlug }, draft, budgetRes] = await Promise.all([
    resolveDomainSkillId(domain),
    getDraft(domain).catch(() => null),
    pool.query(
      'SELECT monthly_spend_usd FROM domain_rate_limit_settings WHERE domain_slug = $1',
      [domain],
    ).catch(() => ({ rows: [] })),
  ]);

  const budgetRow = budgetRes.rows[0];
  const tools: Record<string, boolean> = {};
  for (const t of TOOL_REGISTRY) tools[t.name] = draft?.tools?.[t.name] === true;

  return {
    skillId,
    resolvedDomainSlug: domainSlug,
    tools,
    toolCatalog: TOOL_REGISTRY.map((t) => ({ name: t.name, label: t.label, description: t.description, group: t.group })),
    model: {
      primaryModelId: draft?.model?.primaryModelId ?? null,
      fallbackModelId: fallbackModelId(),
      temperature: draft?.model?.temperature ?? null,
      maxTokens: draft?.model?.maxTokens ?? null,
      budgetUsd: budgetRow?.monthly_spend_usd == null ? null : Number(budgetRow.monthly_spend_usd),
      availableModels: MODELS.map((m) => ({ id: m.id, name: m.name, provider: m.provider })),
    },
    rules: draft?.rules ?? {
      forbiddenTopics: '',
      language: '',
      piinoProtection: false,
      dontKnowMessage: '',
      ragOnly: false,
    },
  };
}

export interface AgentPublicApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string | null;
  domainCalls: number;
  domainUsd: number;
}

const AGENT_PUBLIC_KEY_WHERE = `
  k.principal_id IS NULL
  AND u.is_admin = FALSE
  AND u.is_service_account = TRUE
  AND NOT (k.scopes && $2::text[])
  AND EXISTS (
    SELECT 1 FROM user_domain_access uda
    JOIN domains d ON d.id = uda.domain_id
    WHERE uda.user_id = u.id AND d.slug = $1
  )
  AND (SELECT COUNT(*) FROM user_domain_access uda2 WHERE uda2.user_id = u.id) = 1
`;

/**
 * Lists ONLY public API keys bound strictly to this single agent's non-admin
 * bot account. Control-plane keys, peer keys, admin keys, and keys for other
 * domains are never returned.
 */
export async function listAgentPublicApiKeys(domain: string): Promise<AgentPublicApiKey[]> {
  const rows = (await pool.query(
    `SELECT k.id, k.name, k.token_prefix, k.scopes, k.last_used_at, k.revoked_at, k.created_at,
            (SELECT COUNT(*) FROM tokens_usage tu WHERE tu.api_key_id = k.id AND tu.domain_slug = $1) AS domain_calls,
            (SELECT COALESCE(SUM(tu.estimated_cost_usd), 0) FROM tokens_usage tu WHERE tu.api_key_id = k.id AND tu.domain_slug = $1) AS domain_usd
     FROM control_api_keys k
     JOIN users u ON u.id = k.user_id
     WHERE ${AGENT_PUBLIC_KEY_WHERE}
     ORDER BY k.created_at DESC LIMIT 50`,
    [domain, [...MANAGE_SCOPES]],
  ).catch(() => ({ rows: [] }))).rows;

  return rows.map((r: Record<string, unknown>) => ({
    id: String(r.id),
    name: String(r.name),
    prefix: String(r.token_prefix ?? ''),
    scopes: Array.isArray(r.scopes) ? (r.scopes as string[]) : [],
    lastUsedAt: iso(r.last_used_at),
    revokedAt: iso(r.revoked_at),
    createdAt: iso(r.created_at),
    domainCalls: Number(r.domain_calls ?? 0),
    domainUsd: Number(r.domain_usd ?? 0),
  }));
}

/**
 * Ensures a dedicated non-admin single-domain service account exists for this
 * agent and mints a chat:read + chat:write key on it. The key can only call
 * this agent's public chat API and nothing broader.
 */
export async function createAgentPublicApiKey(
  domain: string,
  name: string,
): Promise<{ apiKey: AgentPublicApiKey; secret: string }> {
  const domRow = (await pool.query(
    'SELECT id FROM domains WHERE slug = $1 AND is_active = true',
    [domain],
  )).rows[0];
  if (!domRow) {
    throw new Error(`Domain "${domain}" is not registered or inactive.`);
  }
  const domainId = String(domRow.id);

  const botEmail = `bot-${domain}@allerac.local`;

  // Reuse this unit's dedicated single-domain non-admin bot service account if present.
  // Only the reserved bot-<domain>@allerac.local account is eligible; other service
  // accounts and human user accounts are never matched or attached.
  let botUserRow = (await pool.query(
    `SELECT u.id
     FROM users u
     JOIN user_domain_access uda ON uda.user_id = u.id
     WHERE u.is_admin = FALSE
       AND u.is_service_account = TRUE
       AND LOWER(u.email) = LOWER($2)
       AND uda.domain_id = $1
       AND (SELECT COUNT(*) FROM user_domain_access uda2 WHERE uda2.user_id = u.id) = 1
     ORDER BY u.created_at ASC
     LIMIT 1`,
    [domainId, botEmail],
  )).rows[0];

  if (!botUserRow) {
    const existingByEmail = (await pool.query(
      `SELECT id, is_admin, is_service_account
       FROM users
       WHERE LOWER(email) = LOWER($1)
       LIMIT 1`,
      [botEmail],
    )).rows[0];

    if (existingByEmail) {
      if (!existingByEmail.is_service_account || existingByEmail.is_admin) {
        throw new Error(
          `Cannot create public API key for domain "${domain}": reserved service account email belongs to an existing user account.`,
        );
      }
      const otherDomains = (await pool.query(
        `SELECT COUNT(*)::int AS count
         FROM user_domain_access
         WHERE user_id = $1 AND domain_id <> $2`,
        [existingByEmail.id, domainId],
      )).rows[0];
      if (Number(otherDomains?.count ?? 0) > 0) {
        throw new Error(
          `Cannot create public API key for domain "${domain}": reserved service account is assigned to another domain.`,
        );
      }
      botUserRow = { id: existingByEmail.id };
    } else {
      const unusablePasswordHash = `!locked-${randomBytes(32).toString('hex')}`;
      const inserted = (await pool.query(
        `INSERT INTO users (email, password_hash, name, is_admin, is_active, is_service_account)
         VALUES ($1, $2, $3, FALSE, TRUE, TRUE)
         ON CONFLICT (email) DO NOTHING
         RETURNING id`,
        [botEmail, unusablePasswordHash, `${domain} public bot`],
      )).rows[0];

      if (inserted) {
        botUserRow = inserted;
      } else {
        const raced = (await pool.query(
          `SELECT id, is_admin, is_service_account
           FROM users
           WHERE LOWER(email) = LOWER($1)
           LIMIT 1`,
          [botEmail],
        )).rows[0];
        if (!raced || !raced.is_service_account || raced.is_admin) {
          throw new Error(
            `Cannot create public API key for domain "${domain}": reserved service account email belongs to an existing user account.`,
          );
        }
        // Same guard as the existing-by-email path: never attach this domain to an
        // account that already belongs to a different domain.
        const racedOtherDomains = (await pool.query(
          `SELECT COUNT(*)::int AS count
           FROM user_domain_access
           WHERE user_id = $1 AND domain_id <> $2`,
          [raced.id, domainId],
        )).rows[0];
        if (Number(racedOtherDomains?.count ?? 0) > 0) {
          throw new Error(
            `Cannot create public API key for domain "${domain}": reserved service account is assigned to another domain.`,
          );
        }
        botUserRow = { id: raced.id };
      }
    }

    await pool.query(
      `INSERT INTO user_domain_access (user_id, domain_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id, domain_id) DO NOTHING`,
      [botUserRow.id, domainId],
    );
  }

  const created = await apiKeyService.create({
    userId: String(botUserRow.id),
    name,
    scopes: ['chat:read', 'chat:write'],
  });

  return {
    apiKey: {
      id: created.apiKey.id,
      name: created.apiKey.name,
      prefix: created.apiKey.prefix,
      scopes: created.apiKey.scopes,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: iso(created.apiKey.createdAt),
      domainCalls: 0,
      domainUsd: 0,
    },
    secret: created.secret,
  };
}

/**
 * Revokes a key ONLY if it is a public API key belonging to this agent's
 * single-domain non-admin bot account. Never revokes control-plane or admin keys.
 */
export async function revokeAgentPublicApiKey(domain: string, keyId: string): Promise<boolean> {
  const res = await pool.query(
    `UPDATE control_api_keys k
     SET revoked_at = COALESCE(k.revoked_at, NOW())
     FROM users u
     WHERE k.id = $3
       AND u.id = k.user_id
       AND ${AGENT_PUBLIC_KEY_WHERE}
     RETURNING k.id`,
    [domain, [...MANAGE_SCOPES], keyId],
  );
  return res.rows.length > 0;
}

export interface AgentPublishData {
  domain: string;
  publicUrl: string | null;
  endpointBase: string;
  publishedVersion: number | null;
  publishedAt: string | null;
  publishedInstructions: string;
  draftRevision: number;
  draftInstructions: string;
  hasUnpublishedChanges: boolean;
  configDiffSummary: string[];
  pause: AgentPauseState;
  apiKeys: AgentPublicApiKey[];
}

export async function loadAgentPublishData(domain: string, adminIdentity = 'system'): Promise<AgentPublishData> {
  const desktop = await loadV1DesktopData();
  const agent = [...desktop.agents, ...(desktop.main ? [desktop.main] : [])].find((a) => a.name === domain);
  const hostname = agent?.hostname ?? null;
  const publicUrl = hostname ? (hostname.startsWith('http') ? hostname : `https://${hostname}`) : null;
  const endpointBase = publicUrl ?? (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000');

  // V2.1 Batch 3: remote Units are loaded through the Control Plane Bridge and
  // never fall back to this installation's local database.
  const remoteAccess = await resolveRemoteBridgeAccess(domain);
  if (remoteAccess.kind === 'remote') {
    if (remoteAccess.state === 'live') {
      const remote = await fetchUnitBridgePublish(domain, domain, adminIdentity);
      if (remote.ok) {
        return {
          ...remote.data.publish,
          domain,
          publicUrl: publicUrl ?? remote.data.publish.publicUrl,
          endpointBase: publicUrl ?? remote.data.publish.endpointBase ?? endpointBase,
        };
      }
    }
    return {
      domain,
      publicUrl,
      endpointBase,
      publishedVersion: null,
      publishedAt: null,
      publishedInstructions: '',
      draftRevision: 0,
      draftInstructions: '',
      hasUnpublishedChanges: false,
      configDiffSummary: [],
      pause: { paused: false, customMessage: null, updatedAt: null },
      apiKeys: [],
    };
  }

  const active = isReleasesEnabled() ? await getActiveRelease(domain).catch(() => null) : null;
  const draft = isReleasesEnabled()
    ? await getDraft(domain).catch(() => null)
    : null;
  const pause = await getAgentPause(domain);
  const apiKeys = await listAgentPublicApiKeys(domain);

  const publishedInstructions = active?.instructions ?? '';
  const draftInstructions = draft?.instructions ?? '';
  const configDiffSummary: string[] = [];
  if (draft && active) {
    if (draftInstructions !== publishedInstructions) configDiffSummary.push('instructions');
    if (JSON.stringify(draft.tools) !== JSON.stringify(active.tools)) configDiffSummary.push('tools');
    if (JSON.stringify(draft.rules) !== JSON.stringify(active.rules)) configDiffSummary.push('rules');
    if (JSON.stringify(draft.model) !== JSON.stringify(active.model)) configDiffSummary.push('model');
  } else if (draft && !active && draft.revision > 0) {
    configDiffSummary.push('unpublished initial draft');
  }

  return {
    domain,
    publicUrl,
    endpointBase,
    publishedVersion: active?.version ?? null,
    publishedAt: active?.publishedAt ?? null,
    publishedInstructions,
    draftRevision: draft?.revision ?? 0,
    draftInstructions,
    hasUnpublishedChanges: Boolean(draftInstructions && draftInstructions !== publishedInstructions) || configDiffSummary.length > 0,
    configDiffSummary,
    pause,
    apiKeys,
  };
}
