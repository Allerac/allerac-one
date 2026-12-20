/**
 * V1 Agent page data and mutations (spec section 4): fixed header, Overview,
 * Pause kill switch, Configure tools/model/rules, and Publish.
 *
 * All mutations and public-path pause checks are flag-gated so behavior with
 * V1 flags off stays completely unchanged.
 */

import pool from '@/app/clients/db';
import { loadV1DesktopData } from '@/app/lib/v1-desktop';
import { fallbackModelId, isBudgetFallbackEnabled, monthKey, serverTimeZone } from '@/app/lib/v1-budget';
import { getActiveRelease, getDraft, isReleasesEnabled } from '@/app/lib/v1-releases';
import { isSystemAppsEnabled } from '@/app/lib/v1-system-apps';
import { isTracesEnabled } from '@/app/lib/v1-traces';
import { isKnowledgeEnabled } from '@/app/lib/v1-knowledge';
import { resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import { MODELS } from '@/app/services/llm/models';
import { randomBytes } from 'crypto';
import { TOOL_REGISTRY } from '@/app/tools/tools';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { MANAGE_SCOPES } from '@/app/lib/v1-control-plane';

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

/** Pause check on public API runs only when a V1 runtime flag is on. */
export function isAgentPauseEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return isReleasesEnabled(env) || isBudgetFallbackEnabled(env);
}

export interface AgentPauseState {
  paused: boolean;
  customMessage: string | null;
  updatedAt: string | null;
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
): Promise<AgentPauseState> {
  const row = (await pool.query(
    `INSERT INTO agent_pause_state (domain_slug, paused, custom_message, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (domain_slug) DO UPDATE
       SET paused = EXCLUDED.paused, custom_message = EXCLUDED.custom_message,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING paused, custom_message, updated_at`,
    [domain, paused, customMessage?.trim() || null, userId],
  )).rows[0];
  return {
    paused: row.paused === true,
    customMessage: row.custom_message == null ? null : String(row.custom_message),
    updatedAt: iso(row.updated_at),
  };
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
}

export async function loadAgentHeaderData(unit: string, userId: string): Promise<AgentHeaderData> {
  const desktop = await loadV1DesktopData();
  const agent = [...desktop.agents, ...(desktop.main ? [desktop.main] : [])].find((a) => a.name === unit);
  const tz = serverTimeZone();
  const period = monthKey(new Date(), tz);

  let currentModel: string | null = null;
  try {
    const resolved = await resolveChatModel({ userId, domainSlug: unit });
    currentModel = `${resolved.modelId} (${resolved.provider})`;
  } catch {
    currentModel = null;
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
}

export async function loadAgentOverviewData(unit: string): Promise<AgentOverviewData> {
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

  const recentRows = (await pool.query(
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

// Configure extras (tools, model, rules, skill id for improvement chat) --------

export interface AgentRulesConfig {
  forbiddenTopics: string;
  language: string;
  piinoProtection: boolean;
  dontKnowMessage: string;
  ragOnly: boolean;
}

export interface AgentConfigData {
  skillId: string | null;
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

const DEFAULT_RULES: AgentRulesConfig = {
  forbiddenTopics: '',
  language: '',
  piinoProtection: false,
  dontKnowMessage: '',
  ragOnly: false,
};

export async function loadAgentConfigData(domain: string, userId: string): Promise<AgentConfigData> {
  const skillRow = (await pool.query(
    'SELECT skill_id FROM domain_skill_defaults WHERE domain_slug = $1',
    [domain],
  ).catch(() => ({ rows: [] }))).rows[0];

  const cfgRow = (await pool.query(
    'SELECT tools_json, rules_json FROM agent_v1_config WHERE domain_slug = $1',
    [domain],
  ).catch(() => ({ rows: [] }))).rows[0];

  const modelRow = (await pool.query(
    'SELECT model_id, temperature, max_tokens FROM user_domain_model_settings WHERE user_id = $1 AND domain_slug = $2',
    [userId, domain],
  ).catch(() => ({ rows: [] }))).rows[0];

  const budgetRow = (await pool.query(
    'SELECT monthly_spend_usd FROM domain_rate_limit_settings WHERE domain_slug = $1',
    [domain],
  ).catch(() => ({ rows: [] }))).rows[0];

  const rawTools = (cfgRow?.tools_json ?? {}) as Record<string, unknown>;
  const tools: Record<string, boolean> = {};
  for (const t of TOOL_REGISTRY) tools[t.name] = rawTools[t.name] === true;

  const rawRules = (cfgRow?.rules_json ?? {}) as Record<string, unknown>;
  const rules: AgentRulesConfig = {
    forbiddenTopics: typeof rawRules.forbiddenTopics === 'string' ? rawRules.forbiddenTopics : DEFAULT_RULES.forbiddenTopics,
    language: typeof rawRules.language === 'string' ? rawRules.language : DEFAULT_RULES.language,
    piinoProtection: rawRules.piinoProtection === true,
    dontKnowMessage: typeof rawRules.dontKnowMessage === 'string' ? rawRules.dontKnowMessage : DEFAULT_RULES.dontKnowMessage,
    ragOnly: rawRules.ragOnly === true,
  };

  return {
    skillId: skillRow?.skill_id ? String(skillRow.skill_id) : null,
    tools,
    toolCatalog: TOOL_REGISTRY.map((t) => ({ name: t.name, label: t.label, description: t.description, group: t.group })),
    model: {
      primaryModelId: modelRow?.model_id ? String(modelRow.model_id) : null,
      fallbackModelId: fallbackModelId(),
      temperature: modelRow?.temperature == null ? null : Number(modelRow.temperature),
      maxTokens: modelRow?.max_tokens == null ? null : Number(modelRow.max_tokens),
      budgetUsd: budgetRow?.monthly_spend_usd == null ? null : Number(budgetRow.monthly_spend_usd),
      availableModels: MODELS.map((m) => ({ id: m.id, name: m.name, provider: m.provider })),
    },
    rules,
  };
}

export async function saveAgentConfigData(
  domain: string,
  userId: string,
  input: {
    tools?: Record<string, boolean>;
    rules?: Partial<AgentRulesConfig>;
    model?: { primaryModelId?: string | null; temperature?: number | null; maxTokens?: number | null };
  },
): Promise<AgentConfigData> {
  if (input.tools || input.rules) {
    const existing = await loadAgentConfigData(domain, userId);
    const nextTools = input.tools ? { ...existing.tools, ...input.tools } : existing.tools;
    const nextRules = input.rules ? { ...existing.rules, ...input.rules } : existing.rules;
    await pool.query(
      `INSERT INTO agent_v1_config (domain_slug, tools_json, rules_json, updated_by, updated_at)
       VALUES ($1, $2::jsonb, $3::jsonb, $4, NOW())
       ON CONFLICT (domain_slug) DO UPDATE
         SET tools_json = EXCLUDED.tools_json, rules_json = EXCLUDED.rules_json,
             updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [domain, JSON.stringify(nextTools), JSON.stringify(nextRules), userId],
    );
  }
  if (input.model && input.model.primaryModelId) {
    await pool.query(
      `INSERT INTO user_domain_model_settings (user_id, domain_slug, model_id, temperature, max_tokens, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (user_id, domain_slug) DO UPDATE
         SET model_id = EXCLUDED.model_id, temperature = EXCLUDED.temperature,
             max_tokens = EXCLUDED.max_tokens, updated_at = NOW()`,
      [userId, domain, input.model.primaryModelId, input.model.temperature ?? null, input.model.maxTokens ?? null],
    );
  }
  return loadAgentConfigData(domain, userId);
}

// Publish tab data -----------------------------------------------------------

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

  // Reuse an existing single-domain non-admin bot account for this domain if present.
  let botUserRow = (await pool.query(
    `SELECT u.id
     FROM users u
     JOIN user_domain_access uda ON uda.user_id = u.id
     WHERE u.is_admin = FALSE
       AND uda.domain_id = $1
       AND (SELECT COUNT(*) FROM user_domain_access uda2 WHERE uda2.user_id = u.id) = 1
     ORDER BY u.created_at ASC
     LIMIT 1`,
    [domainId],
  )).rows[0];

  if (!botUserRow) {
    const botEmail = `bot-${domain}@allerac.local`;
    const unusablePasswordHash = `!locked-${randomBytes(32).toString('hex')}`;
    const createdUser = (await pool.query(
      `INSERT INTO users (email, password_hash, name, is_admin)
       VALUES ($1, $2, $3, FALSE)
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [botEmail, unusablePasswordHash, `${domain} public bot`],
    )).rows[0];
    await pool.query(
      `INSERT INTO user_domain_access (user_id, domain_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id, domain_id) DO NOTHING`,
      [createdUser.id, domainId],
    );
    botUserRow = createdUser;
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

export async function loadAgentPublishData(domain: string): Promise<AgentPublishData> {
  const desktop = await loadV1DesktopData();
  const agent = [...desktop.agents, ...(desktop.main ? [desktop.main] : [])].find((a) => a.name === domain);
  const hostname = agent?.hostname ?? null;
  const publicUrl = hostname ? (hostname.startsWith('http') ? hostname : `https://${hostname}`) : null;
  const endpointBase = publicUrl ?? (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000');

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
