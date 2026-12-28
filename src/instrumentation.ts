export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { validateRuntimeConfig } = await import('./lib/runtime-config');
    validateRuntimeConfig();

    // Install console interceptor first so skill sync logs are captured
    const { installConsoleInterceptor } = await import('./lib/logger');
    installConsoleInterceptor();

    const { syncSystemSkills } = await import('./app/services/skills/system-skills-loader');
    await syncSystemSkills();

    // V2.1: unpublished internal Control Plane Bridge listener (flag-gated).
    const { startControlPlaneBridgeServer } = await import('./app/lib/control-plane-bridge-server');
    startControlPlaneBridgeServer();

    // DISABLE_BACKGROUND_WORKERS (legacy) disables both the in-app agent runner and
    // the scheduler logger. DISABLE_AGENT_RUNNER disables only the runner — set by
    // docker-compose on `app` now that the runner lives in the agent-worker container.
    const workersDisabled = process.env.DISABLE_BACKGROUND_WORKERS === 'true';
    const runnerDisabled = workersDisabled || process.env.DISABLE_AGENT_RUNNER === 'true';

    if (!runnerDisabled) {
      // Start background agent worker runner
      const { getWorkerRunner } = await import('./app/services/agents/worker-runner.service');
      getWorkerRunner().start();
    }

    if (!workersDisabled) {
      // Poll job_executions and emit to log buffer so scheduler activity appears in /logs
      startSchedulerLogger();

      // Re-embed notes whose semantic index is missing or stale, slowly and in the background.
      const { startNoteReindexSweep } = await import('./app/services/notes/note-reindex-sweep');
      startNoteReindexSweep();

      // Parse [[Page]] links of notes written before link tracking existed.
      const { startNoteLinksBackfill } = await import('./app/services/notes/note-links-backfill');
      startNoteLinksBackfill();

      // Embed new or changed memories for semantic recall, slowly and in the background.
      const { startMemoryIndexSweep } = await import('./app/services/knowledge/memory-index-sweep');
      startMemoryIndexSweep();

      // Pick up late replies from paired Units (unified inbox, federation P4c).
      const { startInboxPollSweep } = await import('./federation/inbox-poller');
      void startInboxPollSweep();

      // Control Tower heartbeat: liveness and status of paired Units (federation P4d).
      const { startControlTowerHeartbeat } = await import('./federation/control-tower.heartbeat');
      void startControlTowerHeartbeat();

      // V1: daily 30-day purge of public conversations (flag-gated).
      const { startConversationPurge } = await import('./app/lib/v1-traces');
      startConversationPurge();

      // V1: local re-index jobs for knowledge (flag-gated).
      const { startReindexWorker } = await import('./app/lib/v1-knowledge');
      startReindexWorker();
    }
  }
}

async function startSchedulerLogger() {
  const g = globalThis as any;
  if (g.__allerac_scheduler_logger_started) return;
  g.__allerac_scheduler_logger_started = true;

  try {
    // Advisory lock (session-level): só 1 worker Next.js faz polling.
    // Chave fixa = hash de 'allerac_scheduler_logger'. Não-bloqueante — retorna false se outro worker já tem.
    const pool = (await import('./app/clients/db')).default;
    const { rows: [{ acquired }] } = await pool.query(
      'SELECT pg_try_advisory_lock(1952936801) AS acquired'
    );
    if (!acquired) return;
  } catch {
    return;
  }

  let lastSeenEpoch = (Date.now() / 1000).toString();
  let lastSeenId = '';

  const poll = async () => {
    try {
      const pool = (await import('./app/clients/db')).default;
      const result = await pool.query(
        `SELECT je.id, je.status, je.result, je.started_at, je.completed_at,
                EXTRACT(EPOCH FROM je.completed_at)::text AS completed_epoch,
                sj.name
         FROM job_executions je
         JOIN scheduled_jobs sj ON sj.id = je.job_id
         WHERE EXTRACT(EPOCH FROM je.completed_at) > $1::numeric
            OR (
              EXTRACT(EPOCH FROM je.completed_at) = $1::numeric
              AND je.id::text > $2
            )
         ORDER BY je.completed_at ASC, je.id::text ASC`,
        [lastSeenEpoch, lastSeenId]
      );

      for (const row of result.rows) {
        const duration = row.completed_at && row.started_at
          ? `${((new Date(row.completed_at).getTime() - new Date(row.started_at).getTime()) / 1000).toFixed(1)}s`
          : '';
        const resultSnippet = row.result
          ? row.result.replace(/\n/g, ' ').slice(0, 120) + (row.result.length > 120 ? '…' : '')
          : '';
        const icon = row.status === 'completed' ? '✓' : '✗';
        const msg = `[Scheduler] ${icon} "${row.name}" ${duration}${resultSnippet ? ` — ${resultSnippet}` : ''}`;
        if (row.status === 'failed') console.error(msg);
        else console.log(msg);
        lastSeenEpoch = row.completed_epoch;
        lastSeenId = row.id;
      }
    } catch { /* silent — DB might not be ready yet */ }
  };

  // Start após 10s para DB conectar, depois poll a cada 15s
  setTimeout(() => {
    poll();
    setInterval(poll, 15_000);
  }, 10_000);
}
