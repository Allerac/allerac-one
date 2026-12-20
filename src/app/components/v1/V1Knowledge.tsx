'use client';

import { useCallback, useEffect, useState } from 'react';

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

const button: React.CSSProperties = { fontSize: 12, padding: '2px 8px', marginRight: 6 };

function stateOf(s: Source): string {
  if (s.deleted) return 'deleted';
  if (s.status !== 'completed') return s.status;
  if (s.disabledInDraft && s.disabledInPublished) return 'disabled (published)';
  if (s.disabledInDraft && !s.disabledInPublished) return 'disabled in draft (not published)';
  if (!s.disabledInDraft && s.disabledInPublished) return 're-enabled in draft';
  if (s.inDraft && !s.inPublished) return 'draft only (not published)';
  if (s.inDraft && s.draftChanged) return 'updated in draft';
  if (s.inPublished && !s.inDraft) return 'removed from draft';
  if (s.inPublished) return 'published';
  return 'live';
}

/** V1 Knowledge tab: sources, add, delete, retrieval test and local re-index. */
export default function V1Knowledge({ domain }: { domain: string }) {
  const base = `/api/v1/manage/agents/${encodeURIComponent(domain)}/knowledge`;
  const [data, setData] = useState<Knowledge | null>(null);
  const [status, setStatus] = useState('');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState<'draft' | 'published'>('draft');
  const [hits, setHits] = useState<Hit[] | null>(null);

  const load = useCallback(async () => {
    const res = await fetch(base, { cache: 'no-store' });
    if (!res.ok) { setStatus(`Could not load knowledge (${res.status}).`); return; }
    setData((await res.json()).data.knowledge);
  }, [base]);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const addText = async () => {
    const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, text }) });
    setStatus(res.ok ? 'Source added to the draft.' : `Could not add the source (${res.status}).`);
    if (res.ok) { setTitle(''); setText(''); }
    await load();
  };

  const upload = async (file: File) => {
    const form = new FormData();
    form.set('file', file);
    const res = await fetch(base, { method: 'POST', body: form });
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
    if (!res.ok) { setStatus(`Update failed (${res.status}).`); return; }
    setStatus(next ? 'Source disabled in draft (not retrieved once published).' : 'Source re-enabled in draft.');
    await load();
  };

  const remove = async (id: string) => {
    const res = await fetch(`${base}/sources/${id}`, { method: 'DELETE' });
    setStatus(res.ok ? 'Source deleted. A rollback will not restore it.' : `Could not delete the source (${res.status}).`);
    await load();
  };

  const test = async () => {
    const res = await fetch(`${base}/retrieval-test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, revision }) });
    if (!res.ok) { setStatus(`Retrieval test failed (${res.status}).`); return; }
    setHits((await res.json()).data.hits);
  };

  const reindex = async () => {
    const res = await fetch(`${base}/reindex`, { method: 'POST' });
    setStatus(res.ok ? 'Re-index queued.' : `Could not queue the re-index (${res.status}).`);
    await load();
  };

  return (
    <section data-testid="v1-knowledge" style={{ marginTop: 20, fontFamily: 'Arial, sans-serif', fontSize: 13 }}>
      <h2 style={{ fontSize: 16 }}>Knowledge: {domain}</h2>
      {data && !data.managed && <p>Publish the agent instructions once before managing its knowledge.</p>}
      <table data-testid="v1-knowledge-sources" style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%', maxWidth: 900 }}>
        <thead><tr><th align="left">Source</th><th align="left">Type</th><th align="left">State</th><th align="left">Added</th><th /></tr></thead>
        <tbody>
          {(data?.sources ?? []).map((s) => (
            <tr key={s.documentId}>
              <td style={{ padding: 3 }}>{s.filename}</td>
              <td style={{ padding: 3 }}>{s.sourceType}</td>
              <td style={{ padding: 3 }}>{stateOf(s)}</td>
              <td style={{ padding: 3 }}>{s.uploadedAt ? s.uploadedAt.slice(0, 16).replace('T', ' ') : ''}</td>
              <td style={{ padding: 3 }}>
                {!s.deleted && s.inDraft && (
                  <button type="button" data-testid="v1-knowledge-toggle-disable" style={button} onClick={() => void toggleDisabled(s)}>
                    {s.disabledInDraft ? 'Enable' : 'Disable'}
                  </button>
                )}
                {!s.deleted && <button type="button" style={button} onClick={() => void remove(s.documentId)}>Delete</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 style={{ fontSize: 14, marginTop: 16 }}>Add a source to the draft</h3>
      <div>
        <input aria-label="Source title" placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} style={{ fontSize: 12, marginRight: 6 }} />
        <input aria-label="Upload file" type="file" accept=".txt,.md,.pdf,.doc,.docx" onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }} style={{ fontSize: 12 }} />
      </div>
      <textarea aria-label="Source text" value={text} onChange={(e) => setText(e.target.value)} rows={4} style={{ width: '100%', maxWidth: 900, fontSize: 12, marginTop: 6 }} />
      <div><button type="button" style={button} onClick={() => void addText()} disabled={!text.trim()}>Add text</button></div>

      <h3 style={{ fontSize: 14, marginTop: 16 }}>Retrieval test</h3>
      <input aria-label="Retrieval question" placeholder="Question" value={query} onChange={(e) => setQuery(e.target.value)} style={{ fontSize: 12, marginRight: 6 }} />
      <select aria-label="Revision" value={revision} onChange={(e) => setRevision(e.target.value === 'published' ? 'published' : 'draft')} style={{ fontSize: 12, marginRight: 6 }}>
        <option value="draft">Draft</option>
        <option value="published">Published</option>
      </select>
      <button type="button" style={button} onClick={() => void test()} disabled={!query.trim()}>Find chunks</button>
      {hits && (
        <ol data-testid="v1-knowledge-hits" style={{ fontSize: 12 }}>
          {hits.length === 0 && <li>No chunks found.</li>}
          {hits.map((h, i) => <li key={i}>{h.filename} #{h.chunkIndex} ({h.similarity}): {h.content.slice(0, 200)}</li>)}
        </ol>
      )}

      <h3 style={{ fontSize: 14, marginTop: 16 }}>Local re-index</h3>
      <p data-testid="v1-knowledge-reindex" style={{ fontSize: 12 }}>
        {data?.reindex ? `${data.reindex.status}: ${data.reindex.processed}/${data.reindex.total}${data.reindex.targetModel ? ` (${data.reindex.targetModel})` : ''}${data.reindex.error ? ` - ${data.reindex.error}` : ''}` : 'No re-index yet.'}
      </p>
      <button type="button" style={button} onClick={() => void reindex()}>Re-index with local embeddings</button>
      <button type="button" style={button} onClick={() => void load()}>Refresh</button>
      {status && <p data-testid="v1-knowledge-status" style={{ fontSize: 12 }}>{status}</p>}
    </section>
  );
}
