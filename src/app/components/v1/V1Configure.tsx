'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { AgentConfigData, AgentRulesConfig } from '@/app/lib/v1-agent-page';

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

const box: React.CSSProperties = { border: '1px solid #ccc', padding: 12, background: '#fff' };
const button: React.CSSProperties = { fontSize: 12, padding: '4px 10px', marginRight: 6 };

/**
 * V1 Configure tab (decision D6):
 * Instructions, Tools, Model, and Rules are versioned together in the agent's
 * draft -> immutable release -> rollback lifecycle.
 */
export default function V1Configure({ domain, spendHref = '/spend' }: { domain: string; spendHref?: string }) {
  const base = `/api/v1/manage/agents/${encodeURIComponent(domain)}`;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [text, setText] = useState('');
  const [releases, setReleases] = useState<Release[]>([]);
  const [config, setConfig] = useState<AgentConfigData | null>(null);
  const [tools, setTools] = useState<Record<string, boolean>>({});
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
    const [relRes, cfgRes] = await Promise.all([
      fetch(`${base}/releases`, { cache: 'no-store' }),
      fetch(`${base}/config`, { cache: 'no-store' }),
    ]);
    if (!relRes.ok) { setMessage(`Could not load releases (${relRes.status}).`); return; }
    const relBody = await relRes.json();
    hydrateFromDraft(relBody.data.draft);
    setReleases(relBody.data.releases);

    if (cfgRes.ok) {
      const cfgBody = await cfgRes.json();
      const cfg: AgentConfigData = cfgBody.data.config;
      setConfig(cfg);
      if (cfg.skillId) {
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
  }, [base]);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const saveDraft = async () => {
    if (!draft) return;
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
      setMessage('The draft was changed elsewhere. The newer draft is shown.');
      hydrateFromDraft(body.error.details.draft);
      return;
    }
    if (!res.ok) { setMessage(`Save failed (${res.status}).`); return; }
    hydrateFromDraft(body.data.draft);
    setMessage(`Draft saved (revision ${body.data.draft.revision}) — includes instructions, tools, model, and rules. Publish to make live.`);
  };

  const publish = async () => {
    const res = await fetch(`${base}/publish`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: draft?.revision ?? null, idempotencyKey: crypto.randomUUID() }),
    });
    const body = await res.json();
    if (!res.ok) { setMessage(body.error?.message ?? `Publish failed (${res.status}).`); return; }
    setMessage(`Version ${body.data.release.version} is live (instructions, tools, model, and rules).`);
    await load();
  };

  const rollback = async (releaseId: string) => {
    const res = await fetch(`${base}/rollback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ releaseId }),
    });
    if (!res.ok) { setMessage(`Rollback failed (${res.status}).`); return; }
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
        setChatNote(body.error ?? `Improvement chat failed (${res.status}).`);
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
      setText((prev) => (prev ? `${prev}

${change.new}` : change.new));
      setMessage('Proposal appended to draft. Click "Save draft" to persist.');
      return;
    }
    if (!text.includes(change.old)) {
      setMessage('Could not match the exact old snippet in the current draft.');
      return;
    }
    setText((prev) => prev.replace(change.old, change.new));
    setMessage('Proposal applied to draft editor. Click "Save draft" to persist.');
  };

  const active = releases.find((r) => r.active);

  return (
    <div data-testid="v1-configure" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <p style={{ fontSize: 12, color: '#444', margin: 0 }}>
        Draft revision {draft?.revision ?? '-'} · Live: {active ? `version ${active.version}` : 'not published (skill file)'} ·
        All sections below (Instructions, Tools, Model, Rules) are saved into the draft and go live together on Publish.
      </p>

      {/* 1. Instructions + Improvement Chat */}
      <section style={box}>
        <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>1. Instructions</h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(320px, 1.3fr) minmax(260px, 1fr)', gap: 14 }}>
          <div>
            <label htmlFor="v1-instructions" style={{ display: 'block', fontSize: 12, fontWeight: 'bold', marginBottom: 4 }}>
              Agent instructions (draft)
            </label>
            <textarea
              id="v1-instructions"
              data-testid="v1-configure-instructions"
              aria-label="Instructions"
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={16}
              style={{ width: '100%', fontFamily: 'monospace', fontSize: 12, boxSizing: 'border-box' }}
            />
          </div>

          <div data-testid="v1-improvement-chat" style={{ border: '1px solid #ddd', padding: 10, display: 'flex', flexDirection: 'column', maxHeight: 420 }}>
            <h3 style={{ fontSize: 13, margin: '0 0 6px' }}>Improvement chat</h3>
            {!config?.skillId ? (
              <p style={{ fontSize: 12, color: '#555', margin: 0 }}>
                No linked default skill found for <code>{domain}</code>. Link a skill to enable AI improvement proposals and flagged-answer history.
              </p>
            ) : (
              <>
                <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 8 }}>
                  {chatHistory.length === 0 && (
                    <p style={{ fontSize: 12, color: '#555', margin: 0 }}>
                      Ask how to improve the prompt, or send a flagged answer from Test / Monitor — it appears here.
                    </p>
                  )}
                  {chatHistory.map((turn, idx) => (
                    <div key={idx} style={{ fontSize: 12, padding: 6, background: turn.role === 'user' ? '#f8f9fa' : '#f1f5f9', border: '1px solid #e2e8f0' }}>
                      <strong>{turn.role === 'user' ? 'Admin / Flagged' : 'Assistant'}</strong>
                      <div style={{ whiteSpace: 'pre-wrap', marginTop: 2 }}>{turn.content}</div>
                      {turn.changes && turn.changes.length > 0 && (
                        <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {turn.changes.map((ch, ci) => (
                            <div key={ci} style={{ border: '1px solid #cbd5e1', background: '#fff', padding: 6 }}>
                              <div style={{ fontSize: 11, color: '#555', marginBottom: 4 }}>{ch.rationale}</div>
                              {ch.old && <pre style={{ margin: 0, background: '#fee2e2', padding: 4, whiteSpace: 'pre-wrap', fontSize: 11 }}>- {ch.old}</pre>}
                              <pre style={{ margin: '2px 0 4px', background: '#dcfce7', padding: 4, whiteSpace: 'pre-wrap', fontSize: 11 }}>+ {ch.new}</pre>
                              <button type="button" style={button} onClick={() => acceptChangeIntoDraft(ch)}>Accept into draft</button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                <form onSubmit={(e) => { void sendImprovement(e); }} style={{ display: 'flex', gap: 6 }}>
                  <input
                    type="text"
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder="Ask for a prompt improvement..."
                    style={{ flex: 1, fontSize: 12, padding: 4 }}
                    disabled={chatBusy}
                  />
                  <button type="submit" style={button} disabled={chatBusy || !chatInput.trim()}>
                    {chatBusy ? '...' : 'Ask'}
                  </button>
                </form>
                {chatNote && <p style={{ fontSize: 11, color: '#a00', margin: '6px 0 0' }}>{chatNote}</p>}
              </>
            )}
          </div>
        </div>
      </section>

      {/* 2. Tools */}
      <section data-testid="v1-configure-tools" style={box}>
        <h2 style={{ fontSize: 15, margin: '0 0 6px' }}>2. Tools (versioned in draft/release)</h2>
        <p style={{ fontSize: 12, color: '#555', margin: '0 0 8px' }}>
          Leave all unchecked to keep domain defaults, or toggle specific tools on to enforce an explicit tool policy on publish.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 8 }}>
          {(config?.toolCatalog ?? []).map((t) => (
            <label key={t.name} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', border: '1px solid #eee', padding: 8, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={tools[t.name] === true}
                onChange={(e) => setTools((prev) => ({ ...prev, [t.name]: e.target.checked }))}
              />
              <span>
                <strong>{t.label}</strong> <span style={{ color: '#666' }}>({t.group})</span>
                <div style={{ color: '#555' }}>{t.description}</div>
              </span>
            </label>
          ))}
        </div>
      </section>

      {/* 3. Model */}
      <section data-testid="v1-configure-model" style={box}>
        <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>3. Model (agent release setting)</h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10, fontSize: 12 }}>
          <label>
            <div style={{ fontWeight: 'bold', marginBottom: 4 }}>Primary model</div>
            <select value={primaryModelId} onChange={(e) => setPrimaryModelId(e.target.value)} style={{ width: '100%', padding: 4, fontSize: 12 }}>
              <option value="">(Inherit account / Unit default)</option>
              {(config?.model.availableModels ?? []).map((m) => (
                <option key={m.id} value={m.id}>{m.name} ({m.provider})</option>
              ))}
            </select>
          </label>
          <div>
            <div style={{ fontWeight: 'bold', marginBottom: 4 }}>Fallback model (server default)</div>
            <div style={{ padding: '4px 0', color: '#333' }}>{config?.model.fallbackModelId ?? 'Not configured (ALLERAC_V1_FALLBACK_MODEL)'}</div>
          </div>
          <label>
            <div style={{ fontWeight: 'bold', marginBottom: 4 }}>Temperature</div>
            <input type="number" step="0.1" min="0" max="2" value={temperature} onChange={(e) => setTemperature(e.target.value)} placeholder="default" style={{ width: '100%', padding: 4, fontSize: 12, boxSizing: 'border-box' }} />
          </label>
          <label>
            <div style={{ fontWeight: 'bold', marginBottom: 4 }}>Max tokens</div>
            <input type="number" step="64" min="64" max="128000" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} placeholder="default" style={{ width: '100%', padding: 4, fontSize: 12, boxSizing: 'border-box' }} />
          </label>
          <div>
            <div style={{ fontWeight: 'bold', marginBottom: 4 }}>Monthly budget limit (read-only)</div>
            <div style={{ padding: '4px 0' }}>
              {config?.model.budgetUsd != null ? `$${config.model.budgetUsd.toFixed(2)}` : 'No cap'}{' '}
              <Link href={spendHref} style={{ color: '#0366d6' }}>Edit in Spend &rarr;</Link>
            </div>
          </div>
        </div>
      </section>

      {/* 4. Rules */}
      <section data-testid="v1-configure-rules" style={box}>
        <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>4. Rules (enforced in published release &amp; draft test)</h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 10, fontSize: 12 }}>
          <label>
            <div style={{ fontWeight: 'bold', marginBottom: 4 }}>Forbidden topics</div>
            <textarea rows={3} value={rules.forbiddenTopics} onChange={(e) => setRules((r) => ({ ...r, forbiddenTopics: e.target.value }))} style={{ width: '100%', fontSize: 12, boxSizing: 'border-box' }} />
          </label>
          <label>
            <div style={{ fontWeight: 'bold', marginBottom: 4 }}>Default &ldquo;don&apos;t know&rdquo; message</div>
            <textarea rows={3} value={rules.dontKnowMessage} onChange={(e) => setRules((r) => ({ ...r, dontKnowMessage: e.target.value }))} style={{ width: '100%', fontSize: 12, boxSizing: 'border-box' }} />
          </label>
          <label>
            <div style={{ fontWeight: 'bold', marginBottom: 4 }}>Language</div>
            <input type="text" value={rules.language} onChange={(e) => setRules((r) => ({ ...r, language: e.target.value }))} placeholder="e.g. Match user language / en / pt-BR" style={{ width: '100%', padding: 4, fontSize: 12, boxSizing: 'border-box' }} />
          </label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, justifyContent: 'center' }}>
            <label>
              <input type="checkbox" checked={rules.ragOnly} onChange={(e) => setRules((r) => ({ ...r, ragOnly: e.target.checked }))} />{' '}
              Answer only from the agent&apos;s RAG
            </label>
            <label>
              <input type="checkbox" checked={rules.piinoProtection} onChange={(e) => setRules((r) => ({ ...r, piinoProtection: e.target.checked }))} />{' '}
              PIIno PII protection <span style={{ color: '#666' }}>(runtime enforcement planned for V1.1)</span>
            </label>
          </div>
        </div>
      </section>

      {/* Draft / Publish footer */}
      <section style={{ ...box, background: '#fafafa', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" data-testid="v1-save-draft" style={button} onClick={() => void saveDraft()}>Save draft</button>
        <button type="button" data-testid="v1-publish-changes" style={button} onClick={() => void publish()}>Publish changes</button>
        {message && <span data-testid="v1-configure-message" style={{ fontSize: 12 }}>{message}</span>}
      </section>

      {/* Version history */}
      <section style={box}>
        <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>Version history</h2>
        <table data-testid="v1-configure-history" style={{ fontSize: 12, borderCollapse: 'collapse' }}>
          <tbody>
            {releases.map((r) => (
              <tr key={r.id}>
                <td style={{ padding: '3px 12px 3px 0' }}>Version {r.version}{r.active ? ' (live)' : ''}</td>
                <td style={{ padding: '3px 12px 3px 0' }}>{new Date(r.publishedAt).toISOString().slice(0, 16).replace('T', ' ')}</td>
                <td style={{ padding: '3px 12px 3px 0', color: '#555' }}>
                  {r.model?.primaryModelId ? `model: ${r.model.primaryModelId}` : 'default model'}
                </td>
                <td>{!r.active && <button type="button" style={button} onClick={() => void rollback(r.id)}>Roll back</button>}</td>
              </tr>
            ))}
            {releases.length === 0 && (
              <tr><td style={{ color: '#555' }}>No published releases yet.</td></tr>
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}
