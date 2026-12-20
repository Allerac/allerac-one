'use client';

import { useCallback, useEffect, useState } from 'react';

interface Draft { domainSlug: string; revision: number; instructions: string; updatedAt: string | null }
interface Release { id: string; version: number; instructions: string; publishedAt: string; active: boolean }

const box: React.CSSProperties = { border: '1px solid #888', padding: 12, marginTop: 16, background: '#fff' };
const button: React.CSSProperties = { fontSize: 12, padding: '4px 10px', marginRight: 6 };

/** V1 Configure (instructions first): draft, publish, version history and rollback. Admins only. */
export default function V1Configure({ domain }: { domain: string }) {
  const base = `/api/v1/manage/agents/${encodeURIComponent(domain)}`;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [text, setText] = useState('');
  const [releases, setReleases] = useState<Release[]>([]);
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState('');
  const [question, setQuestion] = useState('');

  const load = useCallback(async () => {
    const res = await fetch(`${base}/releases`, { cache: 'no-store' });
    if (!res.ok) { setMessage(`Could not load (${res.status}).`); return; }
    const body = await res.json();
    setDraft(body.data.draft);
    setText(body.data.draft.instructions);
    setReleases(body.data.releases);
  }, [base]);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const save = async () => {
    if (!draft) return;
    const res = await fetch(`${base}/draft`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instructions: text, baseRevision: draft.revision }),
    });
    const body = await res.json();
    if (res.status === 409) {
      setMessage('The draft was changed elsewhere. The newer draft is shown.');
      setDraft(body.error.details.draft);
      setText(body.error.details.draft.instructions);
      return;
    }
    if (!res.ok) { setMessage(`Save failed (${res.status}).`); return; }
    setDraft(body.data.draft);
    setMessage(`Draft saved (revision ${body.data.draft.revision}).`);
  };

  const publish = async () => {
    const res = await fetch(`${base}/publish`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: draft?.revision ?? null, idempotencyKey: crypto.randomUUID() }),
    });
    const body = await res.json();
    if (!res.ok) { setMessage(body.error?.message ?? `Publish failed (${res.status}).`); return; }
    setMessage(`Version ${body.data.release.version} is live.`);
    await load();
  };

  const rollback = async (releaseId: string) => {
    const res = await fetch(`${base}/rollback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ releaseId }),
    });
    if (!res.ok) { setMessage(`Rollback failed (${res.status}).`); return; }
    setMessage('Rolled back.');
    await load();
  };

  const test = async () => {
    setPreview('Running...');
    const res = await fetch(`${base}/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: question, instructions: text }),
    });
    const body = await res.json();
    setPreview(res.ok ? body.data.preview.content : (body.error?.message ?? `Preview failed (${res.status}).`));
  };

  const active = releases.find((r) => r.active);

  return (
    <section data-testid="v1-configure" style={box}>
      <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>Configure: Instructions</h2>
      <p style={{ fontSize: 12, margin: '0 0 8px' }}>
        Draft revision {draft?.revision ?? '-'} · Live: {active ? `version ${active.version}` : 'not published (skill file)'}
      </p>
      <textarea
        data-testid="v1-configure-instructions"
        aria-label="Instructions"
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={12}
        style={{ width: '100%', fontFamily: 'monospace', fontSize: 12 }}
      />
      <div style={{ marginTop: 8 }}>
        <button type="button" style={button} onClick={() => void save()}>Save draft</button>
        <button type="button" style={button} onClick={() => void publish()}>Publish changes</button>
      </div>
      <div style={{ marginTop: 12 }}>
        <input
          aria-label="Test question"
          placeholder="Test question"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          style={{ fontSize: 12, padding: 4, width: '60%', marginRight: 6 }}
        />
        <button type="button" style={button} onClick={() => void test()} disabled={!question.trim()}>Test draft</button>
        {preview && <pre data-testid="v1-configure-preview" style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{preview}</pre>}
      </div>
      {message && <p data-testid="v1-configure-message" style={{ fontSize: 12 }}>{message}</p>}
      <h3 style={{ fontSize: 13, margin: '12px 0 4px' }}>Version history</h3>
      <table data-testid="v1-configure-history" style={{ fontSize: 12, borderCollapse: 'collapse' }}>
        <tbody>
          {releases.map((r) => (
            <tr key={r.id}>
              <td style={{ padding: '2px 12px 2px 0' }}>Version {r.version}{r.active ? ' (live)' : ''}</td>
              <td style={{ padding: '2px 12px 2px 0' }}>{new Date(r.publishedAt).toISOString().slice(0, 16).replace('T', ' ')}</td>
              <td>{!r.active && <button type="button" style={button} onClick={() => void rollback(r.id)}>Roll back</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
