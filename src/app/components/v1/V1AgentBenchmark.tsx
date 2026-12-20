'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  V1Badge,
  V1Button,
  V1Card,
  V1ConfirmButton,
  V1EmptyState,
  V1Notice,
  V1Segmented,
} from './v1-ui';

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
  const [statusTone, setStatusTone] = useState<'info' | 'ok' | 'bad'>('info');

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
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Add question failed (${res.status}).`);
      return;
    }
    setNewQ('');
    setNewNotes('');
    setStatusTone('ok');
    setStatus('Reference question added.');
    await load();
  };

  const deleteQuestion = async (id: string) => {
    const res = await fetch(`/api/v1/monitor/benchmark/questions/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      setStatusTone('bad');
      setStatus(`Delete failed (${res.status}).`);
      return;
    }
    setStatusTone('ok');
    setStatus('Reference question removed.');
    await load();
  };

  const runNow = async () => {
    setRunning(true);
    setStatusTone('info');
    setStatus(`Running benchmark against ${mode}...`);
    try {
      const res = await fetch('/api/v1/monitor/benchmark/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain, mode }),
      });
      const body = await res.json();
      if (!res.ok) {
        setStatusTone('bad');
        setStatus(body?.error?.message ?? `Benchmark failed (${res.status}).`);
        return;
      }
      setSelectedRunId(body.data.run?.id ?? null);
      setStatusTone('ok');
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
    <div data-testid="v1-agent-benchmark" className="v1-col">
      {status && <V1Notice tone={statusTone} role="status">{status}</V1Notice>}

      <div className="v1-row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <V1Card
          title="Reference questions"
          badge={<V1Badge tone="neutral">{questions.length}</V1Badge>}
          style={{ width: 390, flex: '0 0 auto', maxWidth: '100%' }}
        >
          <form onSubmit={(e) => { void addQuestion(e); }} className="v1-col" style={{ gap: 8, marginBottom: 14 }}>
            <div className="v1-field">
              <label className="v1-label" htmlFor="v1-bench-q">Question</label>
              <input
                id="v1-bench-q"
                type="text"
                className="v1-input"
                data-testid="v1-benchmark-question-input"
                value={newQ}
                onChange={(e) => setNewQ(e.target.value)}
                placeholder="e.g. What services does Allerac offer?"
              />
            </div>
            <div className="v1-field">
              <label className="v1-label" htmlFor="v1-bench-notes">Expected criteria (optional)</label>
              <input
                id="v1-bench-notes"
                type="text"
                className="v1-input"
                value={newNotes}
                onChange={(e) => setNewNotes(e.target.value)}
                placeholder="e.g. Mentions custom agents, automations, private self-hosted AI"
              />
            </div>
            <div>
              <V1Button type="submit" disabled={!newQ.trim()}>Add question</V1Button>
            </div>
          </form>

          {questions.length === 0 ? (
            <V1EmptyState
              title="No reference questions yet"
              description="Add questions above to benchmark prompt or model changes."
            />
          ) : (
            <table className="v1-table" style={{ marginBottom: 14 }}>
              <thead>
                <tr>
                  <th>Question</th>
                  <th className="v1-num" />
                </tr>
              </thead>
              <tbody>
                {questions.map((q) => (
                  <tr key={q.id}>
                    <td>
                      <div style={{ fontWeight: 'bold' }}>{q.question}</div>
                      {q.expectedNotes && (
                        <div className="v1-xs v1-muted" style={{ marginTop: 2 }}>
                          Expected: {q.expectedNotes}
                        </div>
                      )}
                    </td>
                    <td className="v1-num">
                      <V1ConfirmButton
                        label="Remove"
                        confirmPrompt="Remove?"
                        confirmLabel="Remove"
                        onConfirm={() => deleteQuestion(q.id)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div style={{ borderTop: '1px solid #ececf0', paddingTop: 12 }}>
            <div className="v1-label" style={{ marginBottom: 6 }}>Run against</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <V1Segmented
                ariaLabel="Benchmark target"
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'draft', label: 'Draft' },
                  { value: 'published', label: 'Published' },
                ]}
              />
              <V1Button
                variant="primary"
                data-testid="v1-benchmark-run-btn"
                disabled={running || questions.length === 0}
                onClick={() => void runNow()}
              >
                {running ? 'Running…' : 'Run benchmark'}
              </V1Button>
            </div>
            <div className="v1-xs v1-muted" style={{ marginTop: 6 }}>
              Benchmark spend is tagged as test.
            </div>
          </div>
        </V1Card>

        <V1Card title="Runs comparison" className="v1-grow" style={{ minWidth: 360 }}>
          {runs.length === 0 ? (
            <V1EmptyState
              title="No benchmark runs yet"
              description="Add reference questions, choose Draft or Published, then run the benchmark. Runs appear here so you can compare quality, cost and time across changes."
            />
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="v1-table" data-testid="v1-benchmark-runs">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Target</th>
                    <th>Model</th>
                    <th className="v1-num">Avg time</th>
                    <th className="v1-num">Total cost</th>
                    <th className="v1-num">Quality</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((r) => {
                    const isSel = selectedRun?.id === r.id;
                    return (
                      <tr
                        key={r.id}
                        className={`v1-row-clickable ${isSel ? 'v1-row-selected' : ''}`.trim()}
                        onClick={() => setSelectedRunId(r.id)}
                      >
                        <td>{r.createdAt ? r.createdAt.slice(0, 16).replace('T', ' ') : ''}</td>
                        <td>
                          <V1Badge tone={r.mode === 'draft' ? 'draft' : 'ok'}>
                            {r.mode === 'draft' ? 'Draft' : `Published${r.releaseVersion ? ` v${r.releaseVersion}` : ''}`}
                          </V1Badge>
                        </td>
                        <td>{r.modelId ?? 'n/a'}</td>
                        <td className="v1-num">{r.avgDurationMs != null ? `${r.avgDurationMs} ms` : 'n/a'}</td>
                        <td className="v1-num">${r.totalCostUsd.toFixed(4)}</td>
                        <td className="v1-num">
                          <span style={{ color: '#166534' }}>{r.goodCount} good</span>
                          {' / '}
                          <span style={{ color: r.badCount > 0 ? '#a00' : '#5b5b66' }}>{r.badCount} bad</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {selectedRun && (
            <div className="v1-col" style={{ marginTop: 14, gap: 10 }}>
              <h3 style={{ margin: 0 }}>
                Run answers ({selectedRun.mode}, {selectedRun.modelId ?? 'n/a'})
              </h3>
              {selectedRun.results.map((res) => (
                <div
                  key={res.id}
                  style={{
                    border: '1px solid #e3e3e8',
                    borderRadius: 4,
                    padding: 10,
                    background: '#fff',
                  }}
                >
                  <div className="v1-small"><strong>Q:</strong> {res.question}</div>
                  <div
                    className="v1-small"
                    style={{
                      whiteSpace: 'pre-wrap',
                      marginTop: 6,
                      background: '#f6f6f8',
                      border: '1px solid #ececf0',
                      borderRadius: 3,
                      padding: 8,
                    }}
                  >
                    {res.error ? <span style={{ color: '#a00' }}>Error: {res.error}</span> : res.answer}
                  </div>
                  <div
                    className="v1-xs v1-muted"
                    style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}
                  >
                    <span>{res.durationMs ?? 0} ms</span>
                    <span>{res.promptTokens ?? 0} in / {res.completionTokens ?? 0} out</span>
                    <span>{res.costUsd != null ? `$${res.costUsd.toFixed(6)}` : 'cost n/a'}</span>
                    <div className="v1-ml-auto" style={{ display: 'flex', gap: 6 }}>
                      <V1Button
                        size="sm"
                        variant={res.rating === 1 ? 'primary' : 'secondary'}
                        onClick={() => void rate(res.id, res.rating === 1 ? 0 : 1)}
                      >
                        Good {res.rating === 1 ? '✓' : ''}
                      </V1Button>
                      <V1Button
                        size="sm"
                        variant={res.rating === -1 ? 'destructive' : 'secondary'}
                        onClick={() => void rate(res.id, res.rating === -1 ? 0 : -1)}
                      >
                        Bad {res.rating === -1 ? '✗' : ''}
                      </V1Button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </V1Card>
      </div>
    </div>
  );
}
