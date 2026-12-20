'use client';

import { useCallback, useEffect, useState } from 'react';

interface Question { id: string; question: string; expectedNotes: string | null }
interface ResultRow {
  id: string;
  question: string;
  answer: string;
  durationMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: number | null;
  rating: number | null;
  error: string | null;
}
interface Run {
  id: string;
  mode: 'draft' | 'published';
  releaseVersion: number | null;
  modelId: string | null;
  totalQuestions: number;
  avgDurationMs: number | null;
  totalCostUsd: number;
  goodCount: number;
  badCount: number;
  createdAt: string | null;
  results: ResultRow[];
}

const box: React.CSSProperties = { border: '1px solid #888', padding: 10, background: '#fff' };
const button: React.CSSProperties = { fontSize: 12, padding: '3px 9px', marginRight: 6 };

/** Per-agent Benchmark: manage reference questions and compare runs across releases/models. */
export default function V1AgentBenchmark({ domain }: { domain: string }) {
  const [questions, setQuestions] = useState<Question[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [newQ, setNewQ] = useState('');
  const [newNotes, setNewNotes] = useState('');
  const [mode, setMode] = useState<'draft' | 'published'>('draft');
  const [running, setRunning] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [status, setStatus] = useState('');

  const load = useCallback(async () => {
    const [qRes, rRes] = await Promise.all([
      fetch(`/api/v1/monitor/benchmark/questions?domain=${encodeURIComponent(domain)}`, { cache: 'no-store' }),
      fetch(`/api/v1/monitor/benchmark/runs?domain=${encodeURIComponent(domain)}`, { cache: 'no-store' }),
    ]);
    if (qRes.ok) setQuestions((await qRes.json()).data.questions ?? []);
    if (rRes.ok) {
      const list: Run[] = (await rRes.json()).data.runs ?? [];
      setRuns(list);
      setSelectedRunId((prev) => prev ?? list[0]?.id ?? null);
    }
  }, [domain]);

  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const addQuestion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newQ.trim()) return;
    const res = await fetch('/api/v1/monitor/benchmark/questions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain, question: newQ.trim(), expectedNotes: newNotes.trim() || null }),
    });
    if (!res.ok) { setStatus(`Add question failed (${res.status}).`); return; }
    setNewQ('');
    setNewNotes('');
    setStatus('Reference question added.');
    await load();
  };

  const deleteQuestion = async (id: string) => {
    const res = await fetch(`/api/v1/monitor/benchmark/questions/${id}`, { method: 'DELETE' });
    if (!res.ok) { setStatus(`Delete failed (${res.status}).`); return; }
    await load();
  };

  const runNow = async () => {
    setRunning(true);
    setStatus(`Running benchmark against ${mode}...`);
    try {
      const res = await fetch('/api/v1/monitor/benchmark/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain, mode }),
      });
      const body = await res.json();
      if (!res.ok) { setStatus(body?.error?.message ?? `Benchmark failed (${res.status}).`); return; }
      setSelectedRunId(body.data.run?.id ?? null);
      setStatus('Benchmark run completed.');
      await load();
    } finally {
      setRunning(false);
    }
  };

  const rate = async (resultId: string, rating: -1 | 0 | 1) => {
    const res = await fetch(`/api/v1/monitor/benchmark/results/${resultId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rating }),
    });
    if (res.ok) await load();
  };

  const selectedRun = runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null;

  return (
    <div data-testid="v1-agent-benchmark" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Reference questions */}
      <section style={box}>
        <h2 style={{ fontSize: 14, margin: '0 0 8px' }}>Reference questions ({questions.length})</h2>
        <form onSubmit={(e) => { void addQuestion(e); }} style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
          <input
            type="text"
            data-testid="v1-benchmark-question-input"
            value={newQ}
            onChange={(e) => setNewQ(e.target.value)}
            placeholder="Reference question (e.g. What services does Allerac offer?)"
            style={{ flex: 2, minWidth: 240, fontSize: 12, padding: 4 }}
          />
          <input
            type="text"
            value={newNotes}
            onChange={(e) => setNewNotes(e.target.value)}
            placeholder="Expected criteria (optional)"
            style={{ flex: 1, minWidth: 180, fontSize: 12, padding: 4 }}
          />
          <button type="submit" style={button} disabled={!newQ.trim()}>Add question</button>
        </form>

        {questions.length === 0 ? (
          <p style={{ fontSize: 12, color: '#555', margin: 0 }}>No reference questions yet. Add questions above to benchmark prompt or model changes.</p>
        ) : (
          <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
            <tbody>
              {questions.map((q) => (
                <tr key={q.id} style={{ borderBottom: '1px solid #eee' }}>
                  <td style={{ padding: '4px 8px 4px 0' }}>
                    <strong>{q.question}</strong>
                    {q.expectedNotes && <div style={{ color: '#555', fontSize: 11 }}>Expected: {q.expectedNotes}</div>}
                  </td>
                  <td style={{ width: 80, textAlign: 'right' }}>
                    <button type="button" style={button} onClick={() => void deleteQuestion(q.id)}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
          <label>
            Target:{' '}
            <select value={mode} onChange={(e) => setMode(e.target.value as 'draft' | 'published')} style={{ fontSize: 12 }}>
              <option value="draft">Draft (preview)</option>
              <option value="published">Published release</option>
            </select>
          </label>
          <button
            type="button"
            data-testid="v1-benchmark-run-btn"
            style={button}
            disabled={running || questions.length === 0}
            onClick={() => void runNow()}
          >
            {running ? 'Running...' : 'Run benchmark'}
          </button>
          <span style={{ color: '#555' }}>Benchmark spend is tagged as <code>test</code>.</span>
          {status && <span>{status}</span>}
        </div>
      </section>

      {/* Runs comparison */}
      <section style={box}>
        <h2 style={{ fontSize: 14, margin: '0 0 8px' }}>Runs comparison</h2>
        {runs.length === 0 ? (
          <p style={{ fontSize: 12, color: '#555', margin: 0 }}>No benchmark runs yet.</p>
        ) : (
          <table data-testid="v1-benchmark-runs" style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left', borderBottom: '1px solid #ccc' }}>
                <th style={{ padding: '4px 8px 4px 0' }}>Date</th>
                <th style={{ padding: '4px 8px' }}>Target</th>
                <th style={{ padding: '4px 8px' }}>Model</th>
                <th style={{ padding: '4px 8px' }}>Avg time</th>
                <th style={{ padding: '4px 8px' }}>Total cost</th>
                <th style={{ padding: '4px 8px' }}>Quality</th>
                <th style={{ padding: '4px 0' }}>Inspect</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} style={{ borderBottom: '1px solid #eee', background: selectedRun?.id === r.id ? '#eef4ff' : undefined }}>
                  <td style={{ padding: '4px 8px 4px 0' }}>{r.createdAt ? new Date(r.createdAt).toLocaleString() : 'n/a'}</td>
                  <td style={{ padding: '4px 8px' }}>{r.mode === 'published' ? `published${r.releaseVersion ? ` (v${r.releaseVersion})` : ''}` : 'draft'}</td>
                  <td style={{ padding: '4px 8px' }}>{r.modelId ?? 'n/a'}</td>
                  <td style={{ padding: '4px 8px' }}>{r.avgDurationMs != null ? `${r.avgDurationMs} ms` : 'n/a'}</td>
                  <td style={{ padding: '4px 8px' }}>${r.totalCostUsd.toFixed(6)}</td>
                  <td style={{ padding: '4px 8px' }}>{r.goodCount} good / {r.badCount} bad ({r.totalQuestions} q)</td>
                  <td style={{ padding: '4px 0' }}>
                    <button type="button" style={button} onClick={() => setSelectedRunId(r.id)}>View</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {selectedRun && (
          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <h3 style={{ fontSize: 13, margin: 0 }}>Run answers ({selectedRun.mode}, {selectedRun.modelId ?? 'n/a'})</h3>
            {selectedRun.results.map((res) => (
              <div key={res.id} style={{ border: '1px solid #ddd', padding: 8, fontSize: 12 }}>
                <div><strong>Q:</strong> {res.question}</div>
                <div style={{ whiteSpace: 'pre-wrap', marginTop: 4, background: '#fafafa', padding: 6 }}>
                  {res.error ? <span style={{ color: '#a00' }}>Error: {res.error}</span> : res.answer}
                </div>
                <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8, color: '#555', fontSize: 11 }}>
                  <span>{res.durationMs ?? 0} ms</span>
                  <span>{res.promptTokens ?? 0} in / {res.completionTokens ?? 0} out</span>
                  <span>{res.costUsd != null ? `$${res.costUsd.toFixed(6)}` : 'cost n/a'}</span>
                  <button type="button" style={{ ...button, fontWeight: res.rating === 1 ? 'bold' : 'normal' }} onClick={() => void rate(res.id, res.rating === 1 ? 0 : 1)}>
                    Good {res.rating === 1 ? '✓' : ''}
                  </button>
                  <button type="button" style={{ ...button, fontWeight: res.rating === -1 ? 'bold' : 'normal' }} onClick={() => void rate(res.id, res.rating === -1 ? 0 : -1)}>
                    Bad {res.rating === -1 ? '✗' : ''}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
