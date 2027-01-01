'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { AgentPublishData } from '@/app/lib/v1-agent-page';
import { formatUsd } from './v1-format';
import {
  V1Badge,
  V1Button,
  V1Card,
  V1ConfirmButton,
  V1EmptyState,
  V1Notice,
} from './v1-ui';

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

const DEFAULT_CHECKLIST = [
  'Unit responds',
  'Public URL opens',
  'Gateway and model respond',
  'RAG reachable',
];

export interface RemotePublishBridge {
  state: 'live' | 'private' | 'unenrolled' | 'unreachable';
  message: string;
}

export default function V1AgentPublish({
  initial,
  remoteBridge = null,
}: {
  initial: AgentPublishData;
  remoteBridge?: RemotePublishBridge | null;
}) {
  const [keys, setKeys] = useState(initial.apiKeys);
  const [newKeyName, setNewKeyName] = useState('');
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [keyMsg, setKeyMsg] = useState('');
  const [keyMsgTone, setKeyMsgTone] = useState<'info' | 'ok' | 'bad'>('info');
  const [showCurls, setShowCurls] = useState(false);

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
  -d '{"domainSlug":"${initial.domain}","title":"Website chat"}'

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
      setKeyMsgTone('bad');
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
    setKeyMsgTone('ok');
    setKeyMsg('Key created. Copy the secret now — it will not be shown again.');
  };

  const revokeKey = async (id: string) => {
    const res = await fetch(`/api/v1/manage/agents/${encodeURIComponent(initial.domain)}/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) {
      setKeyMsgTone('bad');
      setKeyMsg(`Revoke failed (${res.status}).`);
      return;
    }
    setKeys((prev) => prev.map((k) => (k.id === id ? { ...k, revokedAt: new Date().toISOString() } : k)));
    setKeyMsgTone('ok');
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

  if (remoteBridge?.state === 'private') {
    return (
      <div data-testid="v1-publish-private-wall" className="v1-col">
        <V1Notice tone="info" role="status">
          <strong>Private Unit:</strong> Private Units are strictly read-only on the Control Plane Bridge. Manage releases, API keys, and pause settings directly on the Unit.
        </V1Notice>
      </div>
    );
  }

  if (remoteBridge && remoteBridge.state !== 'live') {
    return (
      <div data-testid="v1-publish-remote-unavailable" className="v1-col">
        <V1EmptyState
          title={remoteBridge.state === 'unenrolled' ? 'Remote Publish unavailable' : 'Unit unreachable'}
          description="Publish status, API keys, and pause controls for this remote Unit will appear here once the Control Plane Bridge is connected. Nothing is read from or written to this installation's local database."
        />
      </div>
    );
  }

  return (
    <div className="v1-col">
      {remoteBridge?.state === 'live' && (
        <div data-testid="v1-publish-remote-live">
          <V1Notice tone="info">
            Remote Publish: managing releases, public API keys, and pause state on Unit <strong>{initial.domain}</strong> over the Control Plane Bridge (Bridge: Live).
          </V1Notice>
        </div>
      )}
    <div data-testid="v1-agent-publish" className="v1-row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
      {/* Left column: Published version & API access */}
      <div className="v1-col v1-grow v1-publish-main">
        <V1Card
          title="Published version"
          badge={
            initial.hasUnpublishedChanges
              ? <V1Badge tone="draft">Unpublished draft changes</V1Badge>
              : <V1Badge tone="ok">In sync</V1Badge>
          }
          actions={
            <Link href={`/agents/${encodeURIComponent(initial.domain)}/configure`} className="v1-btn">
              Edit in Configure
            </Link>
          }
        >
          <div className="v1-small">
            <strong>Live:</strong>{' '}
            {initial.publishedVersion != null
              ? `Version ${initial.publishedVersion} (published ${initial.publishedAt ? new Date(initial.publishedAt).toLocaleString() : 'n/a'})`
              : 'No managed release published yet (falling back to skill file)'}
            {' · '}
            <strong>Draft revision:</strong> {initial.draftRevision}
          </div>

          {initial.hasUnpublishedChanges ? (
            <details open style={{ marginTop: 10 }}>
              <summary className="v1-small" style={{ cursor: 'pointer', fontWeight: 'bold' }}>
                Diff vs live
                {initial.configDiffSummary.length ? ` (${initial.configDiffSummary.join(', ')})` : ''}
              </summary>
              <pre
                data-testid="v1-publish-diff"
                className="v1-pre"
                style={{ marginTop: 8, maxHeight: 240, overflowY: 'auto' }}
              >
                {diffLines.map((l, i) => (
                  <span
                    key={i}
                    className={l.kind === 'del' ? 'v1-diff-del' : l.kind === 'add' ? 'v1-diff-add' : undefined}
                    style={l.kind === 'same' ? { display: 'block' } : undefined}
                  >
                    {l.kind === 'del' ? '- ' : l.kind === 'add' ? '+ ' : '  '}{l.line}
                  </span>
                ))}
              </pre>
            </details>
          ) : (
            <p className="v1-small v1-muted" style={{ margin: '8px 0 0' }}>
              Draft matches the published instructions.
            </p>
          )}
        </V1Card>

        <V1Card title="API access">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
            <span className="v1-small">
              <strong>Endpoint URL:</strong> <code className="v1-code">{endpointUrl}</code>
            </span>
            <V1Button size="sm" onClick={() => void copyText('endpoint', endpointUrl)}>
              {copied === 'endpoint' ? 'Copied' : 'Copy URL'}
            </V1Button>
            <button
              type="button"
              className="v1-link v1-small v1-ml-auto"
              onClick={() => setShowCurls((v) => !v)}
            >
              {showCurls ? 'Hide example curls ↑' : 'Show example curls ↓'}
            </button>
          </div>

          {showCurls && (
            <pre className="v1-pre" style={{ marginBottom: 12 }}>{curlExample}</pre>
          )}

          <h3 style={{ marginTop: 4 }}>Named API keys</h3>
          <form onSubmit={(e) => { void createKey(e); }} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
            <input
              type="text"
              data-testid="v1-publish-key-name"
              className="v1-input"
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              placeholder="Key name (e.g. allerac.ai website)"
              style={{ width: 280, maxWidth: '100%' }}
            />
            <V1Button type="submit" variant="primary" data-testid="v1-publish-create-key" disabled={!newKeyName.trim()}>
              Create API key
            </V1Button>
          </form>

          {createdSecret && (
            <div data-testid="v1-publish-new-secret" style={{ marginBottom: 10 }}>
              <V1Notice tone="ok">
                <div style={{ fontWeight: 'bold', marginBottom: 4 }}>
                  Copy this key now. It is shown only once.
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <code className="v1-code" style={{ wordBreak: 'break-all' }}>{createdSecret}</code>
                  <V1Button size="sm" onClick={() => void copyText('secret', createdSecret)}>
                    {copied === 'secret' ? 'Copied' : 'Copy'}
                  </V1Button>
                </div>
              </V1Notice>
            </div>
          )}

          {keyMsg && !createdSecret && (
            <div style={{ marginBottom: 10 }}>
              <V1Notice tone={keyMsgTone} role="status">{keyMsg}</V1Notice>
            </div>
          )}

          <div className="v1-publish-keys-scroll" style={{ overflowX: 'auto' }}>
            <table data-testid="v1-publish-keys" className="v1-table">
              <thead>
                <tr>
                  <th className="v1-publish-key-name">Name</th>
                  <th>Key (masked)</th>
                  <th className="v1-num">Calls</th>
                  <th className="v1-num">Spend</th>
                  <th>Last used</th>
                  <th className="v1-num">Action</th>
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.id} style={{ color: k.revokedAt ? '#888' : undefined }}>
                    <td className="v1-publish-key-name" style={{ fontWeight: 500 }}>{k.name}</td>
                    <td><code className="v1-code">{k.prefix}••••••••</code></td>
                    <td className="v1-num">{k.domainCalls}</td>
                    <td className="v1-num">{formatUsd(k.domainUsd)}</td>
                    <td className="v1-muted">{k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : 'never'}</td>
                    <td className="v1-num">
                      {k.revokedAt ? (
                        <V1Badge tone="neutral">Revoked</V1Badge>
                      ) : (
                        <V1ConfirmButton
                          label="Revoke"
                          confirmPrompt="Revoke key?"
                          confirmLabel="Revoke"
                          onConfirm={() => revokeKey(k.id)}
                        />
                      )}
                    </td>
                  </tr>
                ))}
                {keys.length === 0 && (
                  <tr>
                    <td colSpan={6} className="v1-muted">No API keys created yet.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </V1Card>
      </div>

      {/* Right column: Public address + On / Off (pause) */}
      <div className="v1-col v1-publish-side" style={{ width: 360, flex: '0 0 auto', maxWidth: '100%' }}>
        <V1Card title="Public address">
          <div className="v1-small v1-long-text" style={{ marginBottom: 10 }}>
            <strong>Public URL:</strong>{' '}
            {initial.publicUrl ? (
              <a href={initial.publicUrl} target="_blank" rel="noreferrer" className="v1-link">
                {initial.publicUrl}
              </a>
            ) : (
              <span className="v1-muted">
                No external hostname configured ({initial.endpointBase})
              </span>
            )}
          </div>
          <V1Button data-testid="v1-publish-test-btn" disabled={checkBusy} onClick={() => void runCheck()}>
            {checkBusy ? 'Testing…' : 'Run connection test'}
          </V1Button>

          {checks ? (
            <ul
              data-testid="v1-publish-checks"
              style={{ listStyle: 'none', margin: '12px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}
            >
              {checks.map((c) => (
                <li key={c.name} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }} className="v1-small">
                  <V1Badge tone={c.ok ? 'ok' : 'bad'}>{c.ok ? 'pass' : 'fail'}</V1Badge>
                  <span>
                    <strong>{c.name}</strong>
                    {c.detail ? <span className="v1-muted"> — {c.detail}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <ul
              style={{ listStyle: 'none', margin: '12px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}
            >
              {DEFAULT_CHECKLIST.map((item) => (
                <li key={item} style={{ display: 'flex', alignItems: 'center', gap: 8 }} className="v1-small">
                  <V1Badge tone="neutral">not run</V1Badge>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          )}
        </V1Card>

        <div data-testid="v1-publish-pause">
          <V1Card title="On / Off (pause)">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span className="v1-small">Current state:</span>
              <V1Badge tone={paused ? 'warn' : 'ok'}>{paused ? 'Paused' : 'Live'}</V1Badge>
            </div>
            <p className="v1-xs v1-muted" style={{ margin: '0 0 10px' }}>
              Same pause as Overview. While paused, callers receive the message below or the default pause message if blank.
            </p>
            <div className="v1-field" style={{ marginBottom: 10 }}>
              <label className="v1-label" htmlFor="v1-pause-msg">Custom pause message (optional)</label>
              <textarea
                id="v1-pause-msg"
                className="v1-textarea"
                rows={2}
                value={customMessage}
                onChange={(e) => setCustomMessage(e.target.value)}
                placeholder="This assistant is temporarily offline for maintenance."
              />
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <V1Button disabled={pauseBusy} onClick={() => void savePause(!paused)}>
                {pauseBusy ? 'Saving…' : paused ? 'Resume agent' : 'Pause agent'}
              </V1Button>
              <V1Button disabled={pauseBusy} onClick={() => void savePause(paused)}>
                Save custom message
              </V1Button>
            </div>
            {pauseMsg && <p className="v1-xs v1-muted" style={{ margin: '8px 0 0' }}>{pauseMsg}</p>}
          </V1Card>
        </div>
      </div>
    </div>
    </div>
  );
}
