'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  V1Badge,
  V1Button,
  V1Card,
  V1ConfirmButton,
  V1EmptyState,
  V1Notice,
  V1Segmented,
  type V1BadgeTone,
} from './v1-ui';

interface Source {
  documentId: string;
  filename: string;
  sourceType: string;
  status: string;
  fileSize: number | null;
  uploadedAt: string | null;
  inPublished: boolean;
  inDraft: boolean;
  disabledInPublished?: boolean;
  disabledInDraft?: boolean;
  draftChanged: boolean;
  deleted: boolean;
}

interface Knowledge {
  managed: boolean;
  sources: Source[];
  reindex: { status: string; processed: number; total: number; error: string | null; targetModel: string | null } | null;
}

interface Hit { documentId: string; filename: string; chunkIndex: number; content: string; similarity: number }

function stateInfo(s: Source): { label: string; tone: V1BadgeTone } {
  if (s.deleted) return { label: 'Deleted', tone: 'bad' };
  if (s.status !== 'completed') return { label: s.status, tone: 'warn' };
  if (s.disabledInDraft && s.disabledInPublished) return { label: 'Disabled · published', tone: 'neutral' };
  if (s.disabledInDraft && !s.disabledInPublished) return { label: 'Disabled in draft', tone: 'warn' };
  if (!s.disabledInDraft && s.disabledInPublished) return { label: 'Re-enabled in draft', tone: 'draft' };
  if (s.inDraft && !s.inPublished) return { label: 'Draft only · not published', tone: 'draft' };
  if (s.inDraft && s.draftChanged) return { label: 'Updated in draft', tone: 'draft' };
  if (s.inPublished && !s.inDraft) return { label: 'Removed from draft', tone: 'warn' };
  if (s.inPublished) return { label: 'Published', tone: 'ok' };
  return { label: 'Live', tone: 'ok' };
}

/** V1 Knowledge tab: sources, add, disable/enable, delete with confirmation, retrieval test and local re-index. */
export interface RemoteKnowledgeBridge {
  state: 'live' | 'private' | 'unenrolled' | 'unreachable';
  message: string;
}

export default function V1Knowledge({
  domain,
  remoteBridge = null,
}: {
  domain: string;
  remoteBridge?: RemoteKnowledgeBridge | null;
}) {
  const base = `/api/v1/manage/agents/${encodeURIComponent(domain)}/knowledge`;
  const remoteBlocked = Boolean(remoteBridge && remoteBridge.state !== 'live');
  const [data, setData] = useState<Knowledge | null>(null);
  const [status, setStatus] = useState('');
  const [statusTone, setStatusTone] = useState<'info' | 'ok' | 'bad'>('info');
  const [addMode, setAddMode] = useState<'upload' | 'note'>('upload');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState<'draft' | 'published'>('draft');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    if (remoteBlocked) return;
    const res = await fetch(base, { cache: 'no-store' });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Could not load knowledge (${res.status}).`);
      return;
    }
    setData((await res.json()).data.knowledge);
  }, [base, remoteBlocked]);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const addText = async () => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, text }),
    });
    setStatusTone(res.ok ? 'ok' : 'bad');
    setStatus(res.ok ? 'Source added to the draft.' : `Could not add the source (${res.status}).`);
    if (res.ok) { setTitle(''); setText(''); }
    await load();
  };

  const upload = async (file: File) => {
    const form = new FormData();
    form.set('file', file);
    const res = await fetch(base, { method: 'POST', body: form });
    setStatusTone(res.ok ? 'ok' : 'bad');
    setStatus(res.ok ? 'Source added to the draft.' : `Could not add the source (${res.status}).`);
    await load();
  };

  const toggleDisabled = async (s: Source) => {
    const next = !s.disabledInDraft;
    const res = await fetch(`${base}/sources/${s.documentId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ disabled: next }),
    });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Update failed (${res.status}).`);
      return;
    }
    setStatusTone('ok');
    setStatus(next ? 'Source disabled in draft (not retrieved once published).' : 'Source re-enabled in draft.');
    await load();
  };

  const remove = async (id: string) => {
    const res = await fetch(`${base}/sources/${id}`, { method: 'DELETE' });
    setStatusTone(res.ok ? 'ok' : 'bad');
    setStatus(res.ok ? 'Source deleted. A rollback will not restore it.' : `Could not delete the source (${res.status}).`);
    await load();
  };

  const test = async () => {
    const res = await fetch(`${base}/retrieval-test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, revision }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      const reason = typeof body?.error?.message === 'string' ? body.error.message : '';
      setStatusTone('bad');
      setStatus(reason ? `Retrieval test failed (${res.status}): ${reason}` : `Retrieval test failed (${res.status}).`);
      return;
    }
    setHits((await res.json()).data.hits);
  };

  const reindex = async () => {
    const res = await fetch(`${base}/reindex`, { method: 'POST' });
    setStatusTone(res.ok ? 'ok' : 'bad');
    setStatus(res.ok ? 'Re-index queued.' : `Could not queue the re-index (${res.status}).`);
    await load();
  };

  const sources = data?.sources ?? [];
  const draftOnlyCount = sources.filter((s) => !s.deleted && s.inDraft && !s.inPublished).length;

  if (remoteBridge?.state === 'private') {
    return (
      <div data-testid="v1-knowledge-private-wall" className="v1-col">
        <V1Notice tone="info" role="status">
          <strong>Private Unit:</strong> Private Units keep their knowledge strictly private and read-only on the Control Plane Bridge. Manage knowledge directly on the Unit.
        </V1Notice>
      </div>
    );
  }

  if (remoteBridge && remoteBridge.state !== 'live') {
    return (
      <div data-testid="v1-knowledge-remote-unavailable" className="v1-col">
        <V1EmptyState
          title={remoteBridge.state === 'unenrolled' ? 'Remote Knowledge unavailable' : 'Unit unreachable'}
          description="Knowledge sources for this remote Unit will appear here once the Control Plane Bridge is connected. Nothing is read from or written to this installation's local database."
        />
      </div>
    );
  }

  return (
    <div data-testid="v1-knowledge" className="v1-col">
      {remoteBridge?.state === 'live' && (
        <div data-testid="v1-knowledge-remote-live">
          <V1Notice tone="info">
            Remote Knowledge: managing RAG sources on Unit <strong>{domain}</strong> over the Control Plane Bridge (Bridge: Live).
          </V1Notice>
        </div>
      )}
      <div className="v1-row-wrap" style={{ alignItems: 'center' }}>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 'bold' }}>Knowledge sources</h2>
        {draftOnlyCount > 0 && (
          <V1Badge tone="draft">{draftOnlyCount} draft only</V1Badge>
        )}
        <span className="v1-ml-auto v1-muted v1-small">
          Changes to sources go into the draft and go live on Publish.
        </span>
        <Link href={`/agents/${encodeURIComponent(domain)}/configure`} className="v1-btn">
          Review &amp; publish &rarr;
        </Link>
      </div>

      {data && !data.managed && (
        <V1Notice tone="warn">
          Publish the agent instructions once before managing its knowledge.
        </V1Notice>
      )}

      {status && (
        <div data-testid="v1-knowledge-status">
          <V1Notice tone={statusTone} role="status">{status}</V1Notice>
        </div>
      )}

      <div className="v1-card" style={{ padding: 0, overflowX: 'auto' }}>
        {sources.length === 0 ? (
          <div style={{ padding: 16 }}>
            <V1EmptyState
              title="No knowledge sources yet"
              description="Upload a document or write a note below to add reference material to this agent's draft."
            />
          </div>
        ) : (
          <table data-testid="v1-knowledge-sources" className="v1-table" role="table">
            <thead role="rowgroup">
              <tr role="row">
                <th role="columnheader">Source</th>
                <th role="columnheader">Type</th>
                <th role="columnheader">State</th>
                <th role="columnheader">Added</th>
                <th role="columnheader" className="v1-num">Actions</th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {sources.map((s) => {
                const st = stateInfo(s);
                return (
                  <tr key={s.documentId} role="row">
                    <td role="cell" className="v1-long-text" style={{ fontWeight: 500 }}>{s.filename}</td>
                    <td role="cell">{s.sourceType}</td>
                    <td role="cell"><V1Badge tone={st.tone}>{st.label}</V1Badge></td>
                    <td role="cell" className="v1-muted">
                      {s.uploadedAt ? s.uploadedAt.slice(0, 16).replace('T', ' ') : ''}
                    </td>
                    <td role="cell" className="v1-num">
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                        {!s.deleted && s.inDraft && (
                          <V1Button
                            size="sm"
                            data-testid="v1-knowledge-toggle-disable"
                            onClick={() => void toggleDisabled(s)}
                          >
                            {s.disabledInDraft ? 'Enable' : 'Disable'}
                          </V1Button>
                        )}
                        {!s.deleted && (
                          <V1ConfirmButton
                            label="Delete"
                            confirmPrompt="Delete source?"
                            confirmLabel="Delete"
                            onConfirm={() => remove(s.documentId)}
                          />
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="v1-row" style={{ flexWrap: 'wrap' }}>
        <V1Card title="Add a source to the draft" className="v1-grow" style={{ minWidth: 280 }}>
          <div style={{ marginBottom: 10 }}>
            <V1Segmented
              ariaLabel="Add source mode"
              value={addMode}
              onChange={setAddMode}
              options={[
                { value: 'upload', label: 'Upload file' },
                { value: 'note', label: 'Write a note' },
              ]}
            />
          </div>

          {addMode === 'upload' ? (
            <div
              className="v1-empty"
              style={{
                padding: 26,
                borderColor: dragging ? '#4c1d95' : undefined,
                background: dragging ? '#f3eefe' : undefined,
              }}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const f = e.dataTransfer.files?.[0];
                if (f) void upload(f);
              }}
            >
              <input
                ref={fileInputRef}
                aria-label="Upload file"
                type="file"
                accept=".txt,.md,.pdf,.doc,.docx"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void upload(f);
                  e.target.value = '';
                }}
              />
              <div>
                <strong>Drop a file here</strong> or{' '}
                <button
                  type="button"
                  className="v1-link"
                  onClick={() => fileInputRef.current?.click()}
                >
                  choose a file
                </button>
              </div>
              <div className="v1-xs v1-muted" style={{ marginTop: 4 }}>
                PDF, Word, text, markdown
              </div>
            </div>
          ) : (
            <div className="v1-col" style={{ gap: 10 }}>
              <div className="v1-field">
                <label className="v1-label" htmlFor="v1-knowledge-title">Title</label>
                <input
                  id="v1-knowledge-title"
                  aria-label="Source title"
                  className="v1-input"
                  placeholder="e.g. Service overview"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </div>
              <div className="v1-field">
                <label className="v1-label" htmlFor="v1-knowledge-text">Content</label>
                <textarea
                  id="v1-knowledge-text"
                  aria-label="Source text"
                  className="v1-textarea"
                  placeholder="Paste or write reference text..."
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  rows={4}
                />
              </div>
              <div>
                <V1Button variant="primary" onClick={() => void addText()} disabled={!text.trim()}>
                  Add text
                </V1Button>
              </div>
            </div>
          )}
        </V1Card>

        <V1Card title="Retrieval test" className="v1-grow" style={{ minWidth: 300 }}>
          <div className="v1-muted v1-xs" style={{ marginBottom: 8 }}>
            See which chunks the agent would find, without spending a full answer.
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              aria-label="Retrieval question"
              className="v1-input v1-grow"
              placeholder="Question"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <V1Segmented
              ariaLabel="Revision"
              value={revision}
              onChange={setRevision}
              options={[
                { value: 'draft', label: 'Draft' },
                { value: 'published', label: 'Published' },
              ]}
            />
            <V1Button variant="primary" onClick={() => void test()} disabled={!query.trim()}>
              Find chunks
            </V1Button>
          </div>
          {hits == null ? (
            <div className="v1-empty" style={{ marginTop: 10 }}>
              Results appear here with source, chunk number and similarity.
            </div>
          ) : (
            <ol data-testid="v1-knowledge-hits" style={{ fontSize: 12, margin: '10px 0 0', paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {hits.length === 0 && <li className="v1-muted">No chunks found.</li>}
              {hits.map((h, i) => (
                <li key={i}>
                  <strong className="v1-long-text">{h.filename}</strong> #{h.chunkIndex}{' '}
                  <V1Badge tone="neutral">{typeof h.similarity === 'number' ? h.similarity.toFixed(3) : h.similarity}</V1Badge>{' '}
                  <span className="v1-muted">{h.content.slice(0, 200)}</span>
                </li>
              ))}
            </ol>
          )}
        </V1Card>

        <V1Card title="Local re-index" style={{ width: 300, flex: '0 0 auto' }}>
          <div data-testid="v1-knowledge-reindex" className="v1-small v1-muted">
            {data?.reindex
              ? `${data.reindex.status}: ${data.reindex.processed}/${data.reindex.total}${data.reindex.targetModel ? ` (${data.reindex.targetModel})` : ''}${data.reindex.error ? ` - ${data.reindex.error}` : ''}`
              : 'No re-index yet.'}
          </div>
          <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
            <V1Button onClick={() => void reindex()}>Re-index with local embeddings</V1Button>
            <V1Button size="sm" onClick={() => void load()}>Refresh</V1Button>
          </div>
        </V1Card>
      </div>
    </div>
  );
}
