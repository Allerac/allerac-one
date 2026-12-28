'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { AgentConfigData, AgentRulesConfig } from '@/app/lib/v1-agent-page';
import {
  V1Badge,
  V1Button,
  V1Card,
  V1ConfirmButton,
  V1EmptyState,
  V1Notice,
  V1Switch,
} from './v1-ui';
import { MODEL_UNAVAILABLE_MESSAGE } from '@/app/lib/v1-unavailable';

/** Allowed Max tokens range, matching the draft API validation (min 64, max 128000). */
const MAX_TOKENS_MIN = 64;
const MAX_TOKENS_MAX = 128000;

const DRAFT_FIELD_LABELS: Record<string, string> = {
  instructions: 'Instructions',
  tools: 'Tools',
  rules: 'Rules',
  model: 'Model settings',
  baseRevision: 'Draft revision',
};

/** Turns a 400 draft response into a readable reason, without exposing internals. */
function describeSaveFailure(status: number, body: unknown): string {
  const error = (body as { error?: { message?: unknown; details?: unknown } } | null)?.error;
  const details = error?.details as { formErrors?: unknown; fieldErrors?: Record<string, unknown> } | undefined;
  const reasons: string[] = [];
  if (details && typeof details === 'object') {
    if (Array.isArray(details.formErrors)) {
      for (const m of details.formErrors) if (typeof m === 'string') reasons.push(m);
    }
    if (details.fieldErrors && typeof details.fieldErrors === 'object') {
      for (const [field, msgs] of Object.entries(details.fieldErrors)) {
        if (!Array.isArray(msgs) || msgs.length === 0) continue;
        const label = DRAFT_FIELD_LABELS[field] ?? field;
        reasons.push(`${label}: ${msgs.filter((m) => typeof m === 'string').join(', ')}`);
      }
    }
  }
  if (reasons.length > 0) return `Save failed (${status}): ${reasons.join('; ')}.`;
  if (typeof error?.message === 'string' && error.message) return `Save failed (${status}): ${error.message}.`;
  return `Save failed (${status}).`;
}

function maxTokensProblem(value: string): string | null {
  if (value.trim() === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < MAX_TOKENS_MIN || n > MAX_TOKENS_MAX) {
    return `Max tokens must be a whole number between ${MAX_TOKENS_MIN} and ${MAX_TOKENS_MAX}.`;
  }
  return null;
}

interface ReleaseModel { primaryModelId: string | null; temperature: number | null; maxTokens: number | null }
interface Draft {
  domainSlug: string;
  revision: number;
  instructions: string;
  tools: Record<string, boolean>;
  rules: AgentRulesConfig;
  model: ReleaseModel;
  updatedAt: string | null;
}
interface Release {
  id: string;
  version: number;
  instructions: string;
  tools: Record<string, boolean>;
  rules: AgentRulesConfig;
  model: ReleaseModel;
  publishedAt: string;
  active: boolean;
}
interface ProposedChange { old: string; new: string; rationale: string }
interface SkillChatTurn { role: 'user' | 'assistant'; content: string; changes?: ProposedChange[] }

/**
 * V1 Configure tab (decision D6):
 * Instructions, Tools, Model, and Rules are versioned together in the agent's
 * draft -> immutable release -> rollback lifecycle.
 */
export interface RemoteConfigureBridge {
  state: 'live' | 'private' | 'unenrolled' | 'unreachable';
  message: string;
}

export default function V1Configure({
  domain,
  spendHref = '/spend',
  remoteBridge = null,
}: {
  domain: string;
  spendHref?: string;
  remoteBridge?: RemoteConfigureBridge | null;
}) {
  const base = `/api/v1/manage/agents/${encodeURIComponent(domain)}`;
  const isRemote = remoteBridge !== null;
  const remoteBlocked = Boolean(remoteBridge && remoteBridge.state !== 'live');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [text, setText] = useState('');
  const [releases, setReleases] = useState<Release[]>([]);
  const [config, setConfig] = useState<AgentConfigData | null>(null);
  const [tools, setTools] = useState<Record<string, boolean>>({});
  const [showAllTools, setShowAllTools] = useState(false);
  const [rules, setRules] = useState<AgentRulesConfig>({
    forbiddenTopics: '',
    language: '',
    piinoProtection: false,
    dontKnowMessage: '',
    ragOnly: false,
  });
  const [primaryModelId, setPrimaryModelId] = useState('');
  const [temperature, setTemperature] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [message, setMessage] = useState('');
  const [messageTone, setMessageTone] = useState<'info' | 'ok' | 'bad'>('info');

  // Improvement chat state
  const [chatHistory, setChatHistory] = useState<SkillChatTurn[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatBusy, setChatBusy] = useState(false);
  const [chatNote, setChatNote] = useState('');

  const hydrateFromDraft = (d: Draft) => {
    setDraft(d);
    setText(d.instructions);
    setTools(d.tools ?? {});
    setRules(d.rules ?? { forbiddenTopics: '', language: '', piinoProtection: false, dontKnowMessage: '', ragOnly: false });
    setPrimaryModelId(d.model?.primaryModelId ?? '');
    setTemperature(d.model?.temperature == null ? '' : String(d.model.temperature));
    setMaxTokens(d.model?.maxTokens == null ? '' : String(d.model.maxTokens));
  };

  const load = useCallback(async () => {
    if (remoteBlocked) return;
    const [relRes, cfgRes] = await Promise.all([
      fetch(`${base}/releases`, { cache: 'no-store' }),
      fetch(`${base}/config`, { cache: 'no-store' }),
    ]);
    if (!relRes.ok) {
      setMessageTone('bad');
      setMessage(`Could not load releases (${relRes.status}).`);
      return;
    }
    const relBody = await relRes.json();
    hydrateFromDraft(relBody.data.draft);
    setReleases(relBody.data.releases);

    if (cfgRes.ok) {
      const cfgBody = await cfgRes.json();
      const cfg: AgentConfigData = cfgBody.data.config;
      setConfig(cfg);
      if (!isRemote && cfg.skillId) {
        const hRes = await fetch(`/api/domains/skill-chat/history?skillId=${encodeURIComponent(cfg.skillId)}`, { cache: 'no-store' });
        if (hRes.ok) {
          const hBody = await hRes.json();
          if (Array.isArray(hBody.messages)) {
            setChatHistory(hBody.messages.map((m: { role: 'user' | 'assistant'; content: string }) => ({
              role: m.role,
              content: m.content,
            })));
          }
        }
      }
    }
  }, [base, isRemote, remoteBlocked]);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const saveDraft = async () => {
    if (!draft) return;
    const tokensProblem = maxTokensProblem(maxTokens);
    if (tokensProblem) {
      setMessageTone('bad');
      setMessage(`Save failed: ${tokensProblem}`);
      return;
    }
    const res = await fetch(`${base}/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instructions: text,
        baseRevision: draft.revision,
        tools,
        rules,
        model: {
          primaryModelId: primaryModelId || null,
          temperature: temperature === '' ? null : Number(temperature),
          maxTokens: maxTokens === '' ? null : Number(maxTokens),
        },
      }),
    });
    const body = await res.json();
    if (res.status === 409) {
      setMessageTone('bad');
      if (body?.error?.details?.draft) {
        hydrateFromDraft(body.error.details.draft);
        setMessage(
          `Conflict (409): the draft was updated elsewhere (now revision ${body.error.details.draft.revision}). The latest draft has been loaded — review and save again.`,
        );
      } else {
        setMessage(body?.error?.message ?? 'Conflict (409): the draft was changed elsewhere. Reload before saving.');
      }
      return;
    }
    if (!res.ok) {
      setMessageTone('bad');
      setMessage(describeSaveFailure(res.status, body));
      return;
    }
    hydrateFromDraft(body.data.draft);
    setMessageTone('ok');
    setMessage(`Draft saved (revision ${body.data.draft.revision}) — includes instructions, tools, model, and rules. Publish to make live.`);
  };

  const publish = async () => {
    const res = await fetch(`${base}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: draft?.revision ?? null, idempotencyKey: crypto.randomUUID() }),
    });
    const body = await res.json();
    if (res.status === 409 && body?.error?.details?.draft) {
      hydrateFromDraft(body.error.details.draft);
      setMessageTone('bad');
      setMessage(
        `Conflict (409): the draft was updated elsewhere (now revision ${body.error.details.draft.revision}). The latest draft has been loaded — review and publish again.`,
      );
      return;
    }
    if (!res.ok) {
      setMessageTone('bad');
      setMessage(body.error?.message ?? `Publish failed (${res.status}).`);
      return;
    }
    setMessageTone('ok');
    setMessage(`Version ${body.data.release.version} is live (instructions, tools, model, and rules).`);
    await load();
  };

  const rollback = async (releaseId: string) => {
    const res = await fetch(`${base}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ releaseId }),
    });
    if (!res.ok) {
      setMessageTone('bad');
      setMessage(`Rollback failed (${res.status}).`);
      return;
    }
    setMessageTone('ok');
    setMessage('Rolled back active release (instructions, tools, model, and rules).');
    await load();
  };

  const sendImprovement = async (e: React.FormEvent) => {
    e.preventDefault();
    const msgText = chatInput.trim();
    if (!msgText || chatBusy || !config?.skillId) return;
    const selectedModel = config.model.availableModels.find((m) => m.id === primaryModelId) ?? config.model.availableModels[0];
    if (!selectedModel) { setChatNote('No model configured for improvement chat.'); return; }

    setChatBusy(true);
    setChatNote('');
    const nextHistory: SkillChatTurn[] = [...chatHistory, { role: 'user', content: msgText }];
    setChatHistory(nextHistory);
    setChatInput('');
    try {
      const res = await fetch('/api/domains/skill-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          skillId: config.skillId,
          domainSlug: config.resolvedDomainSlug || domain,
          model: selectedModel.id,
          provider: selectedModel.provider,
          history: chatHistory.slice(-18).map((t) => ({ role: t.role, content: t.content })),
          message: msgText,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setChatNote(body.code === 'model_unavailable'
          ? MODEL_UNAVAILABLE_MESSAGE
          : (body.error ?? `Improvement chat failed (${res.status}).`));
        return;
      }
      setChatHistory((prev) => [...prev, {
        role: 'assistant',
        content: body.reply ?? '',
        changes: Array.isArray(body.changes) ? body.changes : [],
      }]);
    } catch (err) {
      setChatNote(`Request failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setChatBusy(false);
    }
  };

  const acceptChangeIntoDraft = (change: ProposedChange) => {
    if (!change.old) {
      setText((prev) => (prev ? `${prev}\n\n${change.new}` : change.new));
      setMessageTone('info');
      setMessage('Proposal appended to draft. Click "Save draft" to persist.');
      return;
    }
    if (!text.includes(change.old)) {
      setMessageTone('bad');
      setMessage('Could not match the exact old snippet in the current draft.');
      return;
    }
    setText((prev) => prev.replace(change.old, change.new));
    setMessageTone('info');
    setMessage('Proposal applied to draft editor. Click "Save draft" to persist.');
  };

  const active = releases.find((r) => r.active);
  const catalog = config?.toolCatalog ?? [];
  const enabledToolCount = catalog.filter((t) => tools[t.name] === true).length;
  const visibleTools = showAllTools
    ? catalog
    : catalog.filter((t, idx) => idx < 4 || tools[t.name] === true);

  if (remoteBridge?.state === 'private') {
    return (
      <div data-testid="v1-configure-private-wall" className="v1-col">
        <V1Notice tone="info" role="status">
          <strong>Private Unit:</strong> Private Units are strictly read-only on the Control Plane Bridge. Configure this Unit directly on its own admin UI.
        </V1Notice>
      </div>
    );
  }

  if (remoteBridge && remoteBridge.state !== 'live') {
    return (
      <div data-testid="v1-configure-remote-unavailable" className="v1-col">
        <V1EmptyState
          title={remoteBridge.state === 'unenrolled' ? 'Remote Configure unavailable' : 'Unit unreachable'}
          description="Configuration for this remote Unit will appear here once the Control Plane Bridge is connected. Nothing is read from or written to this installation's local database."
        />
      </div>
    );
  }

  return (
    <div data-testid="v1-configure" className="v1-col">
      {remoteBridge?.state === 'live' && (
        <div data-testid="v1-configure-remote-live">
          <V1Notice tone="info">
            Remote Configure: editing Unit <strong>{domain}</strong> over the Control Plane Bridge (Bridge: Live). Concurrent edits on the Unit are protected by revision conflict checks.
          </V1Notice>
        </div>
      )}
      {/* Sticky draft / publish bar */}
      <div className="v1-sticky-bar">
        <V1Badge tone="draft">Draft revision {draft?.revision ?? '-'}</V1Badge>
        <span>
          Live: <strong>{active ? `version ${active.version}` : 'not published (skill file)'}</strong>
        </span>
        <span className="v1-muted v1-xs">
          Instructions, Tools, Model and Rules are saved together and go live together on Publish.
        </span>
        <div className="v1-ml-auto" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <V1Button data-testid="v1-save-draft" onClick={() => void saveDraft()}>
            Save draft
          </V1Button>
          <Link href={`/agents/${encodeURIComponent(domain)}/test`} className="v1-btn">
            Test draft
          </Link>
          <V1Button variant="primary" data-testid="v1-publish-changes" onClick={() => void publish()}>
            Publish changes
          </V1Button>
        </div>
      </div>

      {message && (
        <div data-testid="v1-configure-message">
          <V1Notice tone={messageTone} role="status">{message}</V1Notice>
        </div>
      )}

      {/* 1. Instructions + Improvement Chat */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(360px, 1.4fr) minmax(300px, 1fr)', gap: 14, alignItems: 'stretch' }}>
        <V1Card title="1. Instructions" subtitle="draft" style={{ display: 'flex', flexDirection: 'column' }}>
          <label htmlFor="v1-instructions" className="v1-label" style={{ display: 'none' }}>
            Agent instructions (draft)
          </label>
          <textarea
            id="v1-instructions"
            data-testid="v1-configure-instructions"
            aria-label="Instructions"
            className="v1-textarea"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={16}
            style={{
              width: '100%',
              flex: 1,
              fontFamily: 'Menlo, Consolas, monospace',
              fontSize: 12,
              lineHeight: 1.5,
            }}
          />
        </V1Card>

        <V1Card title="Improvement chat" style={{ display: 'flex', flexDirection: 'column', maxHeight: 460 }}>
          <div data-testid="v1-improvement-chat" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            {!config?.skillId ? (
              <p className="v1-small v1-muted" style={{ margin: 0 }}>
                No linked default skill found for <code className="v1-code">{domain}</code>. Link a skill to enable AI improvement proposals and flagged-answer history.
              </p>
            ) : (
              <>
                <div className="v1-xs v1-muted" style={{ marginBottom: 8 }}>
                  Ask how to improve the prompt, or send a flagged answer from Test / Monitor — it appears here.
                </div>
                <div className="v1-chat-list" style={{ flex: 1, minHeight: 160, marginBottom: 10 }}>
                  {chatHistory.length === 0 && (
                    <div className="v1-empty" style={{ padding: 14 }}>
                      Ask a question below to get prompt improvement suggestions with one-click diffs.
                    </div>
                  )}
                  {chatHistory.map((turn, idx) => (
                    <div
                      key={idx}
                      className={`v1-bubble ${turn.role === 'user' ? 'v1-bubble-user' : 'v1-bubble-assistant'}`.trim()}
                      style={{ maxWidth: '100%' }}
                    >
                      <div className="v1-bubble-who">
                        {turn.role === 'user' ? 'Admin / Flagged' : 'Assistant'}
                      </div>
                      <div>{turn.content}</div>
                      {turn.changes && turn.changes.length > 0 && (
                        <div className="v1-col" style={{ marginTop: 8, gap: 8 }}>
                          {turn.changes.map((ch, ci) => (
                            <div
                              key={ci}
                              style={{
                                border: '1px solid #d9d9de',
                                borderRadius: 3,
                                background: '#fff',
                                padding: 8,
                              }}
                            >
                              {ch.rationale && (
                                <div className="v1-xs v1-muted" style={{ marginBottom: 6 }}>{ch.rationale}</div>
                              )}
                              <pre className="v1-pre" style={{ marginBottom: 6 }}>
                                {ch.old && <span className="v1-diff-del">- {ch.old}</span>}
                                <span className="v1-diff-add">+ {ch.new}</span>
                              </pre>
                              <V1Button size="sm" variant="primary" onClick={() => acceptChangeIntoDraft(ch)}>
                                Accept into draft
                              </V1Button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                <form onSubmit={(e) => { void sendImprovement(e); }} className="v1-composer">
                  <input
                    type="text"
                    className="v1-input v1-grow"
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder="Ask for a prompt improvement..."
                    disabled={chatBusy}
                  />
                  <V1Button type="submit" disabled={chatBusy || !chatInput.trim()}>
                    {chatBusy ? '…' : 'Ask'}
                  </V1Button>
                </form>
                {chatNote && <p className="v1-xs" style={{ color: '#a00', margin: '6px 0 0' }}>{chatNote}</p>}
              </>
            )}
          </div>
        </V1Card>
      </div>

      {/* 2. Tools, 3. Model, 4. Rules side by side */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14, alignItems: 'start' }}>
        <div data-testid="v1-configure-tools">
          <V1Card
            title="2. Tools"
            badge={
              <V1Badge tone={enabledToolCount > 0 ? 'draft' : 'neutral'}>
                {enabledToolCount > 0 ? `${enabledToolCount} selected` : 'Domain defaults'}
              </V1Badge>
            }
          >
            <div className="v1-xs v1-muted" style={{ marginBottom: 10 }}>
              No tool selected: the agent keeps its domain defaults. Select tools to set an explicit tool policy on publish.
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}>
              {visibleTools.map((t) => (
                <div key={t.name} className="v1-tool-card">
                  <V1Switch
                    checked={tools[t.name] === true}
                    onChange={(next) => setTools((prev) => ({ ...prev, [t.name]: next }))}
                    ariaLabel={t.label}
                  />
                  <div style={{ minWidth: 0 }}>
                    <div className="v1-small">
                      <strong>{t.label}</strong> <span className="v1-xs v1-muted">({t.group})</span>
                    </div>
                    <div className="v1-xs v1-muted" style={{ marginTop: 2 }}>{t.description}</div>
                  </div>
                </div>
              ))}
            </div>
            {catalog.length > 4 && (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="v1-link v1-xs"
                  onClick={() => setShowAllTools((v) => !v)}
                >
                  {showAllTools ? 'Show fewer tools ↑' : `Show all ${catalog.length} tools ↓`}
                </button>
              </div>
            )}
          </V1Card>
        </div>

        <div data-testid="v1-configure-model">
          <V1Card title="3. Model">
            <dl className="v1-kv" style={{ alignItems: 'center' }}>
              <dt><label htmlFor="v1-primary-model">Primary model</label></dt>
              <dd>
                <select
                  id="v1-primary-model"
                  className="v1-select"
                  value={primaryModelId}
                  onChange={(e) => setPrimaryModelId(e.target.value)}
                  style={{ width: '100%' }}
                >
                  <option value="">(Inherit account / Unit default)</option>
                  {(config?.model.availableModels ?? []).map((m) => (
                    <option key={m.id} value={m.id}>{m.name} ({m.provider})</option>
                  ))}
                </select>
              </dd>

              <dt>Fallback model</dt>
              <dd>
                {config?.model.fallbackModelId ?? 'Server default'}{' '}
                <Link href="/models" className="v1-link v1-xs">Models</Link>
              </dd>

              <dt><label htmlFor="v1-temp">Temperature</label></dt>
              <dd>
                <input
                  id="v1-temp"
                  type="number"
                  step="0.1"
                  min="0"
                  max="2"
                  className="v1-input"
                  value={temperature}
                  onChange={(e) => setTemperature(e.target.value)}
                  placeholder="default"
                  style={{ width: 96 }}
                />
              </dd>

              <dt><label htmlFor="v1-max-tokens">Max tokens</label></dt>
              <dd>
                <input
                  id="v1-max-tokens"
                  type="number"
                  step="64"
                  min="64"
                  max="128000"
                  className="v1-input"
                  value={maxTokens}
                  onChange={(e) => setMaxTokens(e.target.value)}
                  placeholder="default"
                  style={{ width: 96 }}
                  aria-describedby="v1-max-tokens-hint"
                  aria-invalid={maxTokensProblem(maxTokens) ? true : undefined}
                />
                <div id="v1-max-tokens-hint" className="v1-xs v1-muted" style={{ marginTop: 4 }}>
                  Whole number from {MAX_TOKENS_MIN} to {MAX_TOKENS_MAX}. Leave empty for the default.
                </div>
                {maxTokensProblem(maxTokens) && (
                  <div className="v1-xs" role="alert" style={{ marginTop: 2, color: '#b91c1c' }}>
                    {maxTokensProblem(maxTokens)}
                  </div>
                )}
              </dd>

              <dt>Monthly budget</dt>
              <dd>
                {config?.model.budgetUsd != null ? `$${config.model.budgetUsd.toFixed(2)}` : 'No cap'}{' '}
                <Link href={spendHref} className="v1-link v1-xs">Edit in Spend &rarr;</Link>
              </dd>
            </dl>
          </V1Card>
        </div>

        <div data-testid="v1-configure-rules">
          <V1Card title="4. Rules">
            <dl className="v1-kv" style={{ alignItems: 'center' }}>
              <dt><label htmlFor="v1-rule-forbidden">Forbidden topics</label></dt>
              <dd>
                <input
                  id="v1-rule-forbidden"
                  type="text"
                  className="v1-input"
                  style={{ width: '100%' }}
                  value={rules.forbiddenTopics}
                  onChange={(e) => setRules((r) => ({ ...r, forbiddenTopics: e.target.value }))}
                />
              </dd>

              <dt><label htmlFor="v1-rule-lang">Language</label></dt>
              <dd>
                <input
                  id="v1-rule-lang"
                  type="text"
                  className="v1-input"
                  style={{ width: '100%' }}
                  placeholder="e.g. Match user language"
                  value={rules.language}
                  onChange={(e) => setRules((r) => ({ ...r, language: e.target.value }))}
                />
              </dd>

              <dt><label htmlFor="v1-rule-dk">&ldquo;Don&apos;t know&rdquo; message</label></dt>
              <dd>
                <input
                  id="v1-rule-dk"
                  type="text"
                  className="v1-input"
                  style={{ width: '100%' }}
                  value={rules.dontKnowMessage}
                  onChange={(e) => setRules((r) => ({ ...r, dontKnowMessage: e.target.value }))}
                />
              </dd>

              <dt>RAG only</dt>
              <dd>
                <V1Switch
                  checked={rules.ragOnly}
                  onChange={(next) => setRules((r) => ({ ...r, ragOnly: next }))}
                  ariaLabel="Answer only from the agent's RAG"
                />
              </dd>

              <dt>PIIno PII protection</dt>
              <dd style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <V1Switch
                  checked={rules.piinoProtection}
                  onChange={(next) => setRules((r) => ({ ...r, piinoProtection: next }))}
                  ariaLabel="PIIno PII protection"
                />
                <span className="v1-muted v1-xs">runtime enforcement planned for V1.1</span>
              </dd>
            </dl>
          </V1Card>
        </div>
      </div>

      {/* Version history */}
      <V1Card title="Version history">
        {releases.length === 0 ? (
          <div className="v1-small v1-muted">No published releases yet.</div>
        ) : (
          <table data-testid="v1-configure-history" className="v1-table">
            <thead>
              <tr>
                <th>Version</th>
                <th>Published</th>
                <th>Model</th>
                <th className="v1-num">Action</th>
              </tr>
            </thead>
            <tbody>
              {releases.map((r) => (
                <tr key={r.id}>
                  <td>
                    <strong>Version {r.version}</strong>{' '}
                    {r.active && <V1Badge tone="ok">Live</V1Badge>}
                  </td>
                  <td className="v1-muted">{new Date(r.publishedAt).toISOString().slice(0, 16).replace('T', ' ')}</td>
                  <td className="v1-muted">{r.model?.primaryModelId ? r.model.primaryModelId : 'default model'}</td>
                  <td className="v1-num">
                    {!r.active && (
                      <V1ConfirmButton
                        label="Roll back"
                        confirmPrompt={`Roll back to v${r.version}?`}
                        confirmLabel="Roll back"
                        onConfirm={() => rollback(r.id)}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </V1Card>
    </div>
  );
}
