import pool from '@/app/clients/db';

/** One change an update brought: a first-parent commit of main, with its PR. */
export interface UpdateChange {
  sha: string;
  pr: number | null;
  title: string;
}

/** One run of update.sh, as recorded by scripts/lib/update-history.sh. */
export interface SystemUpdate {
  id: string;
  startedAt: string;
  finishedAt: string;
  fromCommit: string | null;
  toCommit: string | null;
  status: 'succeeded' | 'failed';
  failedStage: string | null;
  release: string | null;
  backupFile: string | null;
  triggeredBy: string | null;
  changes: UpdateChange[];
}

const MAX_LIMIT = 50;
const UNDEFINED_TABLE = '42P01';

function toChanges(value: unknown): UpdateChange[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const { sha, pr, title } = item as Record<string, unknown>;
    if (typeof sha !== 'string' || typeof title !== 'string') return [];
    return [{ sha, pr: typeof pr === 'number' && Number.isInteger(pr) ? pr : null, title }];
  });
}

const iso = (value: unknown) => (value instanceof Date ? value : new Date(String(value))).toISOString();

/**
 * The latest updates of this install, newest first. An install whose
 * migration 162 has not run yet has no history: an empty list.
 */
export async function listRecentUpdates(limit = 10): Promise<SystemUpdate[]> {
  const bounded = Math.min(Math.max(Math.trunc(limit) || 1, 1), MAX_LIMIT);
  try {
    const result = await pool.query(
      `SELECT id, started_at, finished_at, from_commit, to_commit, status, failed_stage,
              release, backup_file, triggered_by, changes
       FROM system_updates
       ORDER BY finished_at DESC, id DESC
       LIMIT $1`,
      [bounded],
    );
    return result.rows.map(row => ({
      id: String(row.id),
      startedAt: iso(row.started_at),
      finishedAt: iso(row.finished_at),
      fromCommit: row.from_commit ?? null,
      toCommit: row.to_commit ?? null,
      status: row.status === 'succeeded' ? 'succeeded' : 'failed',
      failedStage: row.failed_stage ?? null,
      release: row.release ?? null,
      backupFile: row.backup_file ?? null,
      triggeredBy: row.triggered_by ?? null,
      changes: toChanges(row.changes),
    }));
  } catch (error) {
    if ((error as { code?: string }).code === UNDEFINED_TABLE) return [];
    throw error;
  }
}
