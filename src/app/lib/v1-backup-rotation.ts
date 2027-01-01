/**
 * V1 backup rotation at 30 days (decision D8).
 *
 * Off unless ALLERAC_V1_SYSTEM_APPS_ENABLED === "true" or
 * ALLERAC_V1_TRACES_ENABLED === "true". When off, nothing is read or deleted.
 *
 * Persisted and restart-safe via v1_maintenance_jobs (row-locked FOR UPDATE,
 * skipped when the last successful run finished less than 20 hours ago).
 */

import fs from 'fs/promises';
import path from 'path';
import pool from '@/app/clients/db';
import { isSystemAppsEnabled } from '@/app/lib/v1-system-apps';
import { isTracesEnabled } from '@/app/lib/v1-traces';

export const BACKUP_RETENTION_DAYS = 30;
const ROTATION_JOB = 'backup_rotation';
const BACKUP_FILENAME_PATTERN = /^allerac-backup-[a-zA-Z0-9.-]{1,180}\.sql$/;

export function isBackupRotationEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return isSystemAppsEnabled(env) || isTracesEnabled(env);
}

export interface BackupRotationResult {
  ran: boolean;
  deleted: number;
  deletedFiles: string[];
  reason?: string;
}

export async function runBackupRotation(options: {
  backupDir?: string;
  force?: boolean;
  now?: Date;
} = {}): Promise<BackupRotationResult> {
  if (!isBackupRotationEnabled()) {
    return { ran: false, deleted: 0, deletedFiles: [], reason: 'disabled' };
  }

  const backupDir = options.backupDir ?? (process.env.BACKUP_DIR || '/app/backups');
  const nowMs = (options.now ?? new Date()).getTime();
  const cutoffMs = nowMs - BACKUP_RETENTION_DAYS * 86_400_000;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO v1_maintenance_jobs (name) VALUES ($1) ON CONFLICT (name) DO NOTHING',
      [ROTATION_JOB],
    );
    const job = await client.query(
      'SELECT last_finished_at, last_status FROM v1_maintenance_jobs WHERE name = $1 FOR UPDATE',
      [ROTATION_JOB],
    );
    const last = job.rows[0]?.last_finished_at ? new Date(job.rows[0].last_finished_at).getTime() : 0;
    if (!options.force && job.rows[0]?.last_status === 'ok' && nowMs - last < 20 * 3_600_000) {
      await client.query('COMMIT');
      return { ran: false, deleted: 0, deletedFiles: [], reason: 'already_ran_today' };
    }
    await client.query(
      'UPDATE v1_maintenance_jobs SET last_started_at = NOW(), runs = runs + 1 WHERE name = $1',
      [ROTATION_JOB],
    );

    const deletedFiles: string[] = [];
    let entries: string[] = [];
    try {
      entries = await fs.readdir(backupDir);
    } catch {
      entries = [];
    }

    for (const file of entries) {
      if (!BACKUP_FILENAME_PATTERN.test(file)) continue;
      const fullPath = path.join(backupDir, file);
      try {
        const stats = await fs.stat(fullPath);
        if (!stats.isFile()) continue;
        if (stats.mtimeMs < cutoffMs) {
          await fs.unlink(fullPath);
          deletedFiles.push(file);
        }
      } catch {
        // Ignore individual file stat/unlink errors; keep rotating remaining files.
      }
    }

    await client.query(
      `UPDATE v1_maintenance_jobs
       SET last_finished_at = NOW(), last_status = 'ok', last_detail = $2::jsonb
       WHERE name = $1`,
      [ROTATION_JOB, JSON.stringify({ deleted: deletedFiles.length })],
    );
    await client.query('COMMIT');
    if (deletedFiles.length > 0) {
      console.log(`[v1-backup-rotation] Rotated ${deletedFiles.length} backup(s) older than ${BACKUP_RETENTION_DAYS} days.`);
    }
    return { ran: true, deleted: deletedFiles.length, deletedFiles };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const message = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
    await pool.query(
      `UPDATE v1_maintenance_jobs SET last_finished_at = NOW(), last_status = 'error', last_detail = $2::jsonb WHERE name = $1`,
      [ROTATION_JOB, JSON.stringify({ error: message })],
    ).catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
