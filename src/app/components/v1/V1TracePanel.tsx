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

export default function V1TracePanel({
  trace,
  open = true,
  collapsible = true,
}: {
  trace: V1TraceRecord;
  open?: boolean;
  collapsible?: boolean;
}) {
  const body = (
    <div style={{ marginTop: collapsible ? 6 : 0 }}>
      <dl className="v1-kv">
        <dt>Model</dt>
        <dd className="v1-long-text">
          {trace.model ?? 'n/a'} ({trace.provider ?? 'n/a'}) &middot; mode: {trace.mode ?? 'normal'}
          {trace.preview ? ' · draft preview' : ''}
        </dd>
        <dt>Model attempts</dt>
        <dd className="v1-long-text">
          {trace.modelAttempts.length
            ? trace.modelAttempts.map((a) => `${a.model} (${a.reason ?? 'ok'})`).join(', ')
            : 'none'}
        </dd>
        <dt>Tools</dt>
        <dd className="v1-long-text">
          {trace.toolSteps.length
            ? trace.toolSteps.map((s) => `${s.name}${s.ok === false ? ' (failed)' : ''}`).join(', ')
            : 'none'}
        </dd>
        <dt>Duration</dt>
        <dd>{trace.durationMs ?? 0} ms</dd>
        <dt>Tokens</dt>
        <dd>{trace.promptTokens ?? 0} in / {trace.completionTokens ?? 0} out</dd>
        <dt>Cost</dt>
        <dd>{trace.costUsd == null ? 'unknown' : `$${trace.costUsd.toFixed(6)}`}</dd>
      </dl>
      <div className="v1-xs v1-muted v1-long-text" style={{ marginTop: 8 }}>
        Request: {trace.requestId ?? 'n/a'} &middot; Release: {trace.releaseId ?? 'none'}
      </div>
      {trace.error && (
        <div className="v1-notice v1-notice-bad v1-long-text" style={{ marginTop: 8 }}>
          <strong>Error:</strong> {trace.error}
        </div>
      )}
    </div>
  );

  if (!collapsible) {
    return (
      <div data-testid="v1-trace-panel">
        {body}
      </div>
    );
  }

  return (
    <details
      data-testid="v1-trace-panel"
      open={open}
      style={{
        marginTop: 8,
        background: '#f6f6f8',
        border: '1px solid #e3e3e8',
        borderRadius: 3,
        padding: '6px 10px',
        fontSize: 12,
      }}
    >
      <summary style={{ cursor: 'pointer', fontWeight: 'bold', color: '#4c1d95' }}>Trace</summary>
      {body}
    </details>
  );
}
