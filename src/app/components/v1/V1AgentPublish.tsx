'use client';

import { useState } from 'react';
import type { AgentPublishData } from '@/app/lib/v1-agent-page';
import { formatUsd } from './v1-format';

const box: React.CSSProperties = { border: '1px solid #ccc', padding: 12, background: '#fff' };
const button: React.CSSProperties = { fontSize: 12, padding: '4px 10px', marginRight: 6 };

function computeSimpleDiff(published: string, draft: string): Array<{ kind: 'same' | 'del' | 'add'; line: string }> {
  const pubLines = published ? published.split('\n') : [];
  const draftLines = draft ? draft.split('\n') : [];
  const out: Array<{ kind: 'same' | 'del' | 'add'; line: string }> = [];
  const max = Math.max(pubLines.length, draftLines.length);
  for (let i = 0; i < max; i++) {
    const p = pubLines[i];
    const d = draftLines[i];
    if (p === d && p !== undefined) {
      out.push({ kind: 'same', line: p });
    } else {
      if (p !== undefined) out.push({ kind: 'del', line: p });
      if (d !== undefined) out.push({ kind: 'add', line: d });
    }
  }
  return out;
}

export default function V1AgentPublish({ initial }: { initial: AgentPublishData }) {
  const [keys, setKeys] = useState(initial.apiKeys);
  const [newKeyName, setNewKeyName] = useState('');
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [keyMsg, setKeyMsg] = useState('');

  const [paused, setPaused] = useState(initial.pause.paused);
  const [customMessage, setCustomMessage] = useState(initial.pause.customMessage ?? '');
  const [pauseMsg, setPauseMsg] = useState('');
  const [pauseBusy, setPauseBusy] = useState(false);

  const [checks, setChecks] = useState<Array<{ name: string; ok: boolean; detail: string }> | null>(null);
  const [checkBusy, setCheckBusy] = useState(false);
  const [copied, setCopied] = useState('');

  const endpointUrl = `${initial.endpointBase.replace(/\/$/, '')}/api/v1/conversations`;
  const curlExample = `# 1. Create a conversation
curl -X POST "${endpointUrl}" \\
  -H "Authorization: Bearer <YOUR_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '{"domain":"${initial.domain}","title":"Website chat"}'

# 2. Send a message
curl -X POST "${endpointUrl}/<CONVERSATION_ID>/messages" \\
  -H "Authorization: Bearer <YOUR_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '{"message":"Hello"}'`;

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(''), 2000);
    } catch {
      setCopied('');
    }
  };

  const runCheck = async () => {
    setCheckBusy(true);
    try {
      const res = await fetch(`/api/v1/manage/agents/${encodeURIComponent(initial.domain)}/publish-check`, { method: 'POST' });
      const body = await res.json();
      if (res.ok) setChecks(body.data.checks);
    } finally {
      setCheckBusy(false);
    }
  };

  const createKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newKeyName.trim();
    if (!name) return;
    setKeyMsg('');
    setCreatedSecret(null);
    const res = await fetch(`/api/v1/manage/agents/${encodeURIComponent(initial.domain)}/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const body = await res.json();
    if (!res.ok) {
      setKeyMsg(body?.error?.message ?? `Create failed (${res.status}).`);
      return;
    }
    const created = body.data.apiKey;
    setCreatedSecret(body.data.secret);
    setNewKeyName('');
    setKeys((prev) => [{
      id: created.id,
      name: created.name,
      prefix: created.tokenPrefix ?? created.token_prefix ?? created.prefix ?? 'ak_',
      scopes: created.scopes ?? ['chat:read', 'chat:write'],
      lastUsedAt: null,
      revokedAt: null,
      createdAt: created.createdAt ?? new Date().toISOString(),
      domainCalls: 0,
      domainUsd: 0,
    }, ...prev]);
    setKeyMsg('Key created. Copy the secret now — it will not be shown again.');
  };

  const revokeKey = async (id: string) => {
    const res = await fetch(`/api/v1/manage/agents/${encodeURIComponent(initial.domain)}/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) { setKeyMsg(`Revoke failed (${res.status}).`); return; }
    setKeys((prev) => prev.map((k) => (k.id === id ? { ...k, revokedAt: new Date().toISOString() } : k)));
    setKeyMsg('Key revoked.');
  };

  const savePause = async (nextPaused: boolean) => {
    setPauseBusy(true);
    setPauseMsg('');
    try {
      const res = await fetch(`/api/v1/manage/agents/${encodeURIComponent(initial.domain)}/pause`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: nextPaused, customMessage: customMessage.trim() || null }),
      });
      if (!res.ok) { setPauseMsg(`Save failed (${res.status}).`); return; }
      const body = await res.json();
      setPaused(body.data.pause.paused);
      setPauseMsg(body.data.pause.paused ? 'Agent paused.' : 'Agent is live.');
    } finally {
      setPauseBusy(false);
    }
  };

  const diffLines = initial.hasUnpublishedChanges
    ? computeSimpleDiff(initial.publishedInstructions, initial.draftInstructions)
    : [];

  return (
    <div data-testid="v1-agent-publish" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Public address + connection test */}
      <section style={box}>
        <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>Public address &amp; connection test</h2>
        <div style={{ fontSize: 13, marginBottom: 8 }}>
          <strong>Public URL:</strong>{' '}
          {initial.publicUrl ? (
            <a href={initial.publicUrl} target="_blank" rel="noreferrer" style={{ color: '#0366d6' }}>{initial.publicUrl}</a>
          ) : (
            <span>No external hostname configured ({initial.endpointBase})</span>
          )}
        </div>
        <button type="button" data-testid="v1-publish-test-btn" style={button} disabled={checkBusy} onClick={() => void runCheck()}>
          {checkBusy ? 'Testing...' : 'Run connection test'}
        </button>
        {checks && (
          <ul data-testid="v1-publish-checks" style={{ fontSize: 12, margin: '8px 0 0', paddingLeft: 18 }}>
            {checks.map((c) => (
              <li key={c.name} style={{ color: c.ok ? '#1a6b1a' : '#a00' }}>
                <strong>{c.ok ? 'PASS' : 'FAIL'}</strong> — {c.name}: {c.detail}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Published version & diff vs draft */}
      <section style={box}>
        <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>Published version</h2>
        <div style={{ fontSize: 13 }}>
          <strong>Live:</strong>{' '}
          {initial.publishedVersion != null
            ? `Version ${initial.publishedVersion} (published ${initial.publishedAt ? new Date(initial.publishedAt).toLocaleString() : 'n/a'})`
            : 'No managed release published yet (falling back to skill file)'}
          {' · '}
          <strong>Draft revision:</strong> {initial.draftRevision}
        </div>
        {initial.hasUnpublishedChanges ? (
          <details open style={{ marginTop: 8, fontSize: 12 }}>
            <summary style={{ cursor: 'pointer', fontWeight: 'bold' }}>Unpublished draft changes{initial.configDiffSummary.length ? ` (${initial.configDiffSummary.join(', ')})` : ''} — diff vs live</summary>
            <pre data-testid="v1-publish-diff" style={{ marginTop: 6, border: '1px solid #ddd', padding: 8, maxHeight: 240, overflowY: 'auto', fontSize: 11 }}>
              {diffLines.map((l, i) => (
                <div key={i} style={{ background: l.kind === 'del' ? '#fee2e2' : l.kind === 'add' ? '#dcfce7' : 'transparent' }}>
                  {l.kind === 'del' ? '- ' : l.kind === 'add' ? '+ ' : '  '}{l.line}
                </div>
              ))}
            </pre>
          </details>
        ) : (
          <p style={{ fontSize: 12, color: '#555', margin: '6px 0 0' }}>Draft matches the published instructions.</p>
        )}
      </section>

      {/* API access */}
      <section style={box}>
        <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>API access</h2>
        <div style={{ fontSize: 12, marginBottom: 8 }}>
          <strong>Endpoint URL:</strong> <code>{endpointUrl}</code>{' '}
          <button type="button" style={button} onClick={() => void copyText('endpoint', endpointUrl)}>
            {copied === 'endpoint' ? 'Copied' : 'Copy URL'}
          </button>
        </div>
        <pre style={{ background: '#f5f5f5', border: '1px solid #ddd', padding: 8, fontSize: 11, overflowX: 'auto' }}>{curlExample}</pre>

        <h3 style={{ fontSize: 13, margin: '12px 0 6px' }}>Named API keys</h3>
        <form onSubmit={(e) => { void createKey(e); }} style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
          <input
            type="text"
            data-testid="v1-publish-key-name"
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            placeholder="Key name (e.g. allerac.ai website)"
            style={{ fontSize: 12, padding: 4, width: 260 }}
          />
          <button type="submit" data-testid="v1-publish-create-key" style={button} disabled={!newKeyName.trim()}>Create API key</button>
        </form>
        {createdSecret && (
          <div data-testid="v1-publish-new-secret" style={{ border: '1px solid #1a6b1a', background: '#f0fdf4', padding: 8, fontSize: 12, marginBottom: 10 }}>
            <strong>Copy this key now (shown once):</strong>{' '}
            <code style={{ wordBreak: 'break-all' }}>{createdSecret}</code>{' '}
            <button type="button" style={button} onClick={() => void copyText('secret', createdSecret)}>
              {copied === 'secret' ? 'Copied' : 'Copy'}
            </button>
          </div>
        )}
        {keyMsg && <p style={{ fontSize: 12, margin: '0 0 8px' }}>{keyMsg}</p>}

        <table data-testid="v1-publish-keys" style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ textAlign: 'left', borderBottom: '1px solid #ccc' }}>
              <th style={{ padding: '4px 8px 4px 0' }}>Name</th>
              <th style={{ padding: '4px 8px' }}>Key (masked)</th>
              <th style={{ padding: '4px 8px' }}>Calls ({initial.domain})</th>
              <th style={{ padding: '4px 8px' }}>Spend ({initial.domain})</th>
              <th style={{ padding: '4px 8px' }}>Last used</th>
              <th style={{ padding: '4px 0' }}>Action</th>
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id} style={{ borderBottom: '1px solid #eee', color: k.revokedAt ? '#888' : '#111' }}>
                <td style={{ padding: '4px 8px 4px 0' }}>{k.name}</td>
                <td style={{ padding: '4px 8px' }}><code>{k.prefix}••••••••</code></td>
                <td style={{ padding: '4px 8px' }}>{k.domainCalls}</td>
                <td style={{ padding: '4px 8px' }}>{formatUsd(k.domainUsd)}</td>
                <td style={{ padding: '4px 8px' }}>{k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : 'never'}</td>
                <td style={{ padding: '4px 0' }}>
                  {k.revokedAt ? (
                    <span>Revoked</span>
                  ) : (
                    <button type="button" style={button} onClick={() => void revokeKey(k.id)}>Revoke</button>
                  )}
                </td>
              </tr>
            ))}
            {keys.length === 0 && (
              <tr><td colSpan={6} style={{ padding: 6, color: '#555' }}>No API keys created yet.</td></tr>
            )}
          </tbody>
        </table>
      </section>

      {/* Pause on/off with custom message */}
      <section data-testid="v1-publish-pause" style={box}>
        <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>On / Off (pause)</h2>
        <p style={{ fontSize: 12, color: '#555', margin: '0 0 8px' }}>
          Current state: <strong>{paused ? 'Paused' : 'Live'}</strong>. While paused, public callers receive the custom message below (or the default locale pause message if blank).
        </p>
        <label style={{ display: 'block', fontSize: 12, marginBottom: 8 }}>
          <div style={{ fontWeight: 'bold', marginBottom: 4 }}>Custom pause message (optional)</div>
          <textarea
            rows={2}
            value={customMessage}
            onChange={(e) => setCustomMessage(e.target.value)}
            placeholder="This assistant is temporarily offline for maintenance."
            style={{ width: '100%', fontSize: 12, boxSizing: 'border-box' }}
          />
        </label>
        <div>
          <button type="button" style={button} disabled={pauseBusy} onClick={() => void savePause(!paused)}>
            {pauseBusy ? 'Saving...' : paused ? 'Resume agent' : 'Pause agent'}
          </button>
          <button type="button" style={button} disabled={pauseBusy} onClick={() => void savePause(paused)}>
            Save custom message
          </button>
          {pauseMsg && <span style={{ fontSize: 12, marginLeft: 8 }}>{pauseMsg}</span>}
        </div>
      </section>
    </div>
  );
}
