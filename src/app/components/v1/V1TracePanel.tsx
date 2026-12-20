'use client';

export interface V1TraceRecord {
  id: string;
  messageId: string | null;
  requestId: string | null;
  releaseId: string | null;
  preview: boolean;
  mode: string | null;
  model: string | null;
  provider: string | null;
  modelAttempts: Array<{ model: string; reason: string | null }>;
  toolSteps: Array<{ name: string; ok: boolean | null }>;
  durationMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: number | null;
  error: string | null;
}

export default function V1TracePanel({ trace, open = true }: { trace: V1TraceRecord; open?: boolean }) {
  return (
    <details data-testid="v1-trace-panel" open={open} style={{ marginTop: 4, background: '#f3f4f6', border: '1px solid #ddd', padding: 6, fontSize: 12 }}>
      <summary style={{ cursor: 'pointer', fontWeight: 'bold' }}>Trace</summary>
      <div><strong>Request:</strong> {trace.requestId ?? 'n/a'}</div>
      <div>
        <strong>Model:</strong> {trace.model ?? 'n/a'} ({trace.provider ?? 'n/a'}) · <strong>mode:</strong> {trace.mode ?? 'normal'}
        {trace.preview ? ' · draft preview' : ''}
      </div>
      <div><strong>Release:</strong> {trace.releaseId ?? 'none'}</div>
      <div>
        <strong>Model attempts:</strong>{' '}
        {trace.modelAttempts.length ? trace.modelAttempts.map((a) => `${a.model} (${a.reason ?? 'ok'})`).join(', ') : 'none'}
      </div>
      <div>
        <strong>Tools:</strong>{' '}
        {trace.toolSteps.length ? trace.toolSteps.map((s) => `${s.name}${s.ok === false ? ' (failed)' : ''}`).join(', ') : 'none'}
      </div>
      <div>
        <strong>Duration:</strong> {trace.durationMs ?? 0} ms ·{' '}
        <strong>Tokens:</strong> {trace.promptTokens ?? 0} in / {trace.completionTokens ?? 0} out ·{' '}
        <strong>Cost:</strong> {trace.costUsd == null ? 'unknown' : `$${trace.costUsd.toFixed(6)}`}
      </div>
      {trace.error && <div style={{ color: '#a00' }}><strong>Error:</strong> {trace.error}</div>}
    </details>
  );
}
