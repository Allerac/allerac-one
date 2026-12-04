'use server';

import fs from 'fs/promises';
import path from 'path';
import { requireCurrentAdmin } from '@/app/lib/auth-session';
import { readBuildInfo } from '@/app/lib/build-info';
import { ALLERAC_GITHUB_REPO } from '@/app/lib/allerac-repo';
import { listRecentUpdates, type SystemUpdate } from '@/app/services/system/update-history';

const GITHUB_REPO = ALLERAC_GITHUB_REPO;
const GITHUB_API = 'https://api.github.com';

export interface CommitInfo {
  sha: string;
  shortSha: string;
  message: string;
  date: string;
  author: string;
  url: string;
}

export interface UpdateStatus {
  currentCommit: string;
  currentDate: string;
  currentRelease: string;
  latestCommit: string | null;
  latestDate: string | null;
  updateAvailable: boolean;
  newCommits: CommitInfo[];
  error?: string;
}

/**
 * Fetch latest commits from GitHub main branch
 */
async function getLatestCommits(since?: string): Promise<CommitInfo[]> {
  try {
    let url = `${GITHUB_API}/repos/${GITHUB_REPO}/commits?sha=main&per_page=10`;
    if (since && since !== 'unknown') {
      url += `&since=${since}`;
    }

    const response = await fetch(url, {
      headers: {
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'Allerac-One-Updater',
      },
      cache: 'no-store',
    });

    if (!response.ok) {
      throw new Error(`GitHub API error: ${response.status}`);
    }

    const data = await response.json();
    return data.map((item: any) => ({
      sha: item.sha,
      shortSha: item.sha.substring(0, 7),
      message: item.commit.message.split('\n')[0],
      date: item.commit.author.date,
      author: item.commit.author.name,
      url: item.html_url,
    }));
  } catch (error: any) {
    console.error('Error fetching commits:', error);
    return [];
  }
}

/**
 * Check for updates by comparing local build commit with remote HEAD
 */
export async function checkForUpdates(): Promise<UpdateStatus> {
  await requireCurrentAdmin();
  try {
    const buildInfo = await readBuildInfo();
    const commits = await getLatestCommits();

    if (commits.length === 0) {
      return {
        currentCommit: buildInfo.commit,
        currentDate: buildInfo.date,
        currentRelease: buildInfo.release,
        latestCommit: null,
        latestDate: null,
        updateAvailable: false,
        newCommits: [],
      };
    }

    const latestCommit = commits[0];

    // If we don't know our commit, we can't compare
    if (buildInfo.commit === 'unknown') {
      return {
        currentCommit: buildInfo.commit,
        currentDate: buildInfo.date,
        currentRelease: buildInfo.release,
        latestCommit: latestCommit.shortSha,
        latestDate: latestCommit.date,
        updateAvailable: false,
        newCommits: [],
        error: 'Build info not available. Rebuild with latest install script to enable updates.',
      };
    }

    // Find new commits (those after our current commit)
    const currentIndex = commits.findIndex(c => c.sha.startsWith(buildInfo.commit) || c.shortSha === buildInfo.commit);
    const newCommits = currentIndex > 0 ? commits.slice(0, currentIndex) :
                       currentIndex === -1 ? commits : [];

    const updateAvailable = newCommits.length > 0;

    return {
      currentCommit: buildInfo.commit,
      currentDate: buildInfo.date,
      currentRelease: buildInfo.release,
      latestCommit: latestCommit.shortSha,
      latestDate: latestCommit.date,
      updateAvailable,
      newCommits,
    };
  } catch (error: any) {
    const buildInfo = await readBuildInfo();
    return {
      currentCommit: buildInfo.commit,
      currentDate: buildInfo.date,
      currentRelease: buildInfo.release,
      latestCommit: null,
      latestDate: null,
      updateAvailable: false,
      newCommits: [],
      error: error.message,
    };
  }
}

/**
 * The latest updates of this install (recorded by update.sh), newest first.
 * Admins only.
 */
export async function getUpdateHistory(): Promise<SystemUpdate[]> {
  await requireCurrentAdmin();
  return listRecentUpdates(10);
}

/**
 * Get current version from package.json (kept for backward compatibility)
 */
export async function getCurrentVersion(): Promise<string> {
  await requireCurrentAdmin();
  try {
    const packageJsonPath = path.join(process.cwd(), 'package.json');
    const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf-8'));
    return packageJson.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Apply update by creating a flag file that triggers the host to run update.sh
 * A cron job or systemd service on the host should monitor /app/backups/.update-requested
 */
export async function applyUpdate(): Promise<{ success: boolean; message: string }> {
  'use server';
  await requireCurrentAdmin();
  
  try {
    // Create a flag file that signals the host to run update
    const flagFile = '/app/backups/.update-requested';
    await fs.writeFile(flagFile, new Date().toISOString());
    
    return {
      success: true,
      message: 'Update requested. Run on host: cd ~/allerac-one && ./update.sh'
    };
  } catch (error: any) {
    return {
      success: false,
      message: error.message || 'Failed to request update'
    };
  }
}
