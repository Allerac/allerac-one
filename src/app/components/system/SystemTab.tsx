'use client';

import { useState, useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import * as systemActions from '@/app/actions/system';
import * as updateActions from '@/app/actions/updates';
import * as backupActions from '@/app/actions/backup';
import UpdateHistory from './UpdateHistory';

interface SystemData {
  system: {
    hostname: string;
    platform: string;
    arch: string;
    uptime: number;
    nodeVersion: string;
  };
  memory: {
    total: number;
    free: number;
    used: number;
    usedPercent: number;
  };
  cpu: {
    cores: number;
    model: string;
    loadAvg: number[];
  };
  aiModels: {
    github: {
      configured: boolean;
      connected: boolean;
      models: Array<{ id: string; name: string; icon: string; description: string }>;
      error?: string;
    };
    ollama: {
      connected: boolean;
      version?: string;
      models: Array<{ name: string; size: number; modified_at: string }>;
      error?: string;
    };
  };
  embeddings: {
    healthy: boolean;
    provider: string;
    model: string;
    dimensions: number;
    version: string;
    runtimeCompatible: boolean;
    modelInstalled: boolean;
    latencyMs: number;
    queue: {
      active: number;
      queuedInteractive: number;
      queuedBackground: number;
      maxConcurrent: number;
    };
    error?: string;
  };
  database: {
    connected: boolean;
    version?: string;
    tables: {
      conversations: number;
      messages: number;
      memories: number;
      documents: number;
      backups: number;
    };
    error?: string;
  };
  timestamp: string;
}

interface CommitInfo {
  sha: string;
  shortSha: string;
  message: string;
  date: string;
  author: string;
  url: string;
}

interface UpdateStatus {
  currentCommit: string;
  currentDate: string;
  currentRelease: string;
  latestCommit: string | null;
  latestDate: string | null;
  updateAvailable: boolean;
  newCommits: CommitInfo[];
  error?: string;
}

interface BackupInfo {
  filename: string;
  path: string;
  size: number;
  sizeFormatted: string;
  createdAt: Date;
  createdAtFormatted: string;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

interface SystemTabProps {
  isDarkMode: boolean;
  userId?: string;
}

export default function SystemTab({ isDarkMode, userId }: SystemTabProps) {
  const t = useTranslations('system');
  const tBackup = useTranslations('backup');

  const [data, setData] = useState<SystemData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateMessage, setUpdateMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [backupDownloadAllowed, setBackupDownloadAllowed] = useState(false);
  const [isCreatingBackup, setIsCreatingBackup] = useState(false);
  const [isImportingBackup, setIsImportingBackup] = useState(false);
  const [isRestoringBackup, setIsRestoringBackup] = useState<string | null>(null);
  const [backupMessage, setBackupMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    loadDashboard();
    checkUpdates();
    loadBackups();
    const interval = setInterval(loadDashboard, 30000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!backupMessage) return;
    const timer = setTimeout(() => setBackupMessage(null), 4000);
    return () => clearTimeout(timer);
  }, [backupMessage]);

  const loadDashboard = async () => {
    try {
      setIsLoading(true);
      const dashboard = await systemActions.getSystemDashboard();
      setData(dashboard);
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Failed to load system status');
    } finally {
      setIsLoading(false);
    }
  };

  const checkUpdates = async () => {
    setIsCheckingUpdates(true);
    try {
      const status = await updateActions.checkForUpdates();
      setUpdateStatus(status);
    } catch (err: any) {
      console.error('Failed to check updates:', err);
    } finally {
      setIsCheckingUpdates(false);
    }
  };

  const handleUpdate = async () => {
    setIsUpdating(true);
    setUpdateMessage(null);
    try {
      const result = await updateActions.applyUpdate();
      if (result.success) {
        setUpdateMessage({ type: 'success', text: result.message });
        setTimeout(() => checkUpdates(), 10000);
      } else {
        setUpdateMessage({ type: 'error', text: result.message });
      }
    } catch (err: any) {
      setUpdateMessage({ type: 'error', text: err.message || 'Failed to apply update' });
    } finally {
      setIsUpdating(false);
    }
  };

  const loadBackups = async () => {
    try {
      const list = await backupActions.listBackups();
      if (typeof backupActions.isBackupDownloadAllowed === 'function') {
        const allowed = await backupActions.isBackupDownloadAllowed().catch(() => false);
        setBackupDownloadAllowed(allowed);
      }
      setBackups(list);
    } catch (err: any) {
      console.error('Failed to load backups:', err);
    }
  };

  const handleCreateBackup = async () => {
    setIsCreatingBackup(true);
    setBackupMessage(null);
    try {
      const result = await backupActions.createBackup();
      if (result.success) {
        setBackupMessage({ type: 'success', text: tBackup('backupCreated') });
        await loadBackups();
      } else {
        setBackupMessage({ type: 'error', text: result.message });
      }
    } catch (err: any) {
      setBackupMessage({ type: 'error', text: err.message || tBackup('backupFailed') });
    } finally {
      setIsCreatingBackup(false);
    }
  };

  const handleRestoreBackup = async (filename: string) => {
    if (!confirm(tBackup('confirmRestore'))) return;
    setIsRestoringBackup(filename);
    setBackupMessage(null);
    try {
      const result = await backupActions.restoreBackup(filename);
      if (result.success) {
        setBackupMessage({ type: 'success', text: tBackup('backupRestored') });
      } else {
        setBackupMessage({ type: 'error', text: result.message });
      }
    } catch (err: any) {
      setBackupMessage({ type: 'error', text: err.message || tBackup('restoreFailed') });
    } finally {
      setIsRestoringBackup(null);
    }
  };

  const handleDeleteBackup = async (filename: string) => {
    if (!confirm(tBackup('confirmDelete'))) return;
    try {
      const result = await backupActions.deleteBackup(filename);
      if (result.success) {
        setBackupMessage({ type: 'success', text: tBackup('backupDeleted') });
        await loadBackups();
      } else {
        setBackupMessage({ type: 'error', text: result.message });
      }
    } catch (err: any) {
      setBackupMessage({ type: 'error', text: err.message });
    }
  };

  const handleDownloadBackup = async (filename: string) => {
    try {
      const result = await backupActions.downloadBackup(filename);
      if (result.success && result.data) {
        const byteCharacters = atob(result.data);
        const byteNumbers = new Array(byteCharacters.length);
        for (let i = 0; i < byteCharacters.length; i++) {
          byteNumbers[i] = byteCharacters.charCodeAt(i);
        }
        const byteArray = new Uint8Array(byteNumbers);
        const blob = new Blob([byteArray], { type: 'application/sql' });
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        window.URL.revokeObjectURL(url);
      } else {
        setBackupMessage({ type: 'error', text: result.message || 'Download failed' });
      }
    } catch (err: any) {
      setBackupMessage({ type: 'error', text: err.message });
    }
  };

  const handleImportBackup = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setIsImportingBackup(true);
    setBackupMessage(null);
    try {
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          const content = e.target?.result as string;
          const base64 = content.includes(',') ? content.split(',')[1] : content;
          const result = await backupActions.uploadBackup(base64, file.name);
          if (result.success) {
            setBackupMessage({ type: 'success', text: tBackup('backupImported') });
            await loadBackups();
          } else {
            setBackupMessage({ type: 'error', text: result.message });
          }
        } catch (err: any) {
          setBackupMessage({ type: 'error', text: err.message || tBackup('importFailed') });
        } finally {
          setIsImportingBackup(false);
        }
      };
      reader.onerror = () => {
        setBackupMessage({ type: 'error', text: tBackup('importFailed') });
        setIsImportingBackup(false);
      };
      reader.readAsDataURL(file);
    } catch (err: any) {
      setBackupMessage({ type: 'error', text: err.message || tBackup('importFailed') });
      setIsImportingBackup(false);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  if (isLoading && !data) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-brand-500"></div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={`p-4 rounded-lg ${isDarkMode ? 'bg-red-900/30 text-red-300' : 'bg-red-50 text-red-600'}`}>
        {error}
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      {/* System info + updates */}
      <div className={`p-4 rounded-lg md:col-span-2 ${isDarkMode ? 'bg-gray-700/50' : 'bg-gray-50'}`}>
        <h3 className={`text-sm font-medium mb-4 flex items-center gap-2 ${isDarkMode ? 'text-gray-300' : 'text-gray-700'}`}>
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
          </svg>
          {t('systemInfo')}
          <button
            onClick={loadDashboard}
            disabled={isLoading}
            className={`ml-auto p-1 rounded transition-colors ${isDarkMode ? 'hover:bg-gray-600 text-gray-400' : 'hover:bg-gray-200 text-gray-500'}`}
            title="Refresh"
          >
            <svg className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
          </button>
        </h3>

        {data.timestamp && (
          <p className={`text-xs mb-3 ${isDarkMode ? 'text-gray-500' : 'text-gray-400'}`}>
            {new Date(data.timestamp).toLocaleTimeString()}
          </p>
        )}

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
          <div className={`p-3 rounded ${isDarkMode ? 'bg-gray-600/50' : 'bg-gray-100'}`}>
            <div className={`text-xs mb-1 ${isDarkMode ? 'text-gray-400' : 'text-gray-500'}`}>{t('hostname')}</div>
            <div className={`font-medium truncate ${isDarkMode ? 'text-gray-200' : 'text-gray-800'}`}>{data.system.hostname}</div>
          </div>
          <div className={`p-3 rounded ${isDarkMode ? 'bg-gray-600/50' : 'bg-gray-100'}`}>
            <div className={`text-xs mb-1 ${isDarkMode ? 'text-gray-400' : 'text-gray-500'}`}>{t('platform')}</div>
            <div className={`font-medium ${isDarkMode ? 'text-gray-200' : 'text-gray-800'}`}>{data.system.platform}</div>
          </div>
          <div className={`p-3 rounded ${isDarkMode ? 'bg-gray-600/50' : 'bg-gray-100'}`}>
            <div className={`text-xs mb-1 ${isDarkMode ? 'text-gray-400' : 'text-gray-500'}`}>{t('uptime')}</div>
            <div className={`font-medium ${isDarkMode ? 'text-gray-200' : 'text-gray-800'}`}>{formatUptime(data.system.uptime)}</div>
          </div>
          <div className={`p-3 rounded ${isDarkMode ? 'bg-gray-600/50' : 'bg-gray-100'}`}>
            <div className={`text-xs mb-1 ${isDarkMode ? 'text-gray-400' : 'text-gray-500'}`}>CPU</div>
            <div className={`font-medium ${isDarkMode ? 'text-gray-200' : 'text-gray-800'}`}>{data.cpu.cores} {t('cores')}</div>
          </div>
        </div>

        <div className="mt-4">
          <div className="flex justify-between text-sm mb-1">
            <span className={isDarkMode ? 'text-gray-400' : 'text-gray-500'}>{t('memory')}</span>
            <span className={isDarkMode ? 'text-gray-200' : 'text-gray-800'}>
              {formatBytes(data.memory.used)} / {formatBytes(data.memory.total)} ({data.memory.usedPercent}%)
            </span>
          </div>
          <div className={`h-2 rounded-full ${isDarkMode ? 'bg-gray-600' : 'bg-gray-200'}`}>
            <div
              className={`h-full rounded-full ${
                data.memory.usedPercent > 90 ? 'bg-red-500' :
                data.memory.usedPercent > 70 ? 'bg-yellow-500' : 'bg-green-500'
              }`}
              style={{ width: `${data.memory.usedPercent}%` }}
            />
          </div>
        </div>

        <div className={`mt-4 pt-4 border-t ${isDarkMode ? 'border-gray-600' : 'border-gray-200'}`}>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 sm:gap-4 text-sm">
              <span className={isDarkMode ? 'text-gray-400' : 'text-gray-500'}>
                Release: <span className={`font-mono ${isDarkMode ? 'text-gray-200' : 'text-gray-800'}`}>
                  {updateStatus?.currentRelease || 'unreleased'}
                </span>
              </span>
              <span className={isDarkMode ? 'text-gray-400' : 'text-gray-500'}>
                Build: <span className={`font-mono ${isDarkMode ? 'text-gray-200' : 'text-gray-800'}`}>
                  {updateStatus?.currentCommit || 'unknown'}
                </span>
              </span>
              {updateStatus?.updateAvailable && (
                <span className="px-2 py-0.5 rounded-full text-xs bg-green-500/20 text-green-400">
                  {updateStatus.newCommits.length} {t('updateAvailable')}
                </span>
              )}
              {updateStatus?.error && (
                <span className="px-2 py-0.5 rounded-full text-xs bg-yellow-500/20 text-yellow-400">
                  {updateStatus.error}
                </span>
              )}
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => { setHistoryRefresh((n) => n + 1); checkUpdates(); }}
                disabled={isCheckingUpdates}
                className={`flex-1 sm:flex-initial px-3 py-1.5 rounded-lg text-xs transition-colors flex items-center justify-center gap-1 ${
                  isDarkMode
                    ? 'bg-gray-600 hover:bg-gray-500 text-gray-200'
                    : 'bg-gray-200 hover:bg-gray-300 text-gray-800'
                }`}
              >
                {isCheckingUpdates ? (
                  <div className="animate-spin rounded-full h-3 w-3 border-b-2 border-current"></div>
                ) : (
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                )}
                {t('checkNow')}
              </button>
              {updateStatus?.updateAvailable && (
                <button
                  onClick={handleUpdate}
                  disabled={isUpdating}
                  className="flex-1 sm:flex-initial px-3 py-1.5 rounded-lg text-xs bg-brand-900 hover:bg-brand-800 text-white transition-colors flex items-center justify-center gap-1 disabled:opacity-50"
                >
                  {isUpdating && <div className="animate-spin rounded-full h-3 w-3 border-b-2 border-white"></div>}
                  {t('prepareUpdate')}
                </button>
              )}
            </div>
          </div>
          {updateStatus?.updateAvailable && updateStatus.newCommits.length > 0 && (
            <div className="mt-2 space-y-1 max-h-32 overflow-y-auto">
              {updateStatus.newCommits.map((commit) => (
                <div key={commit.sha} className={`text-xs px-2 py-1 rounded flex items-start gap-2 ${isDarkMode ? 'bg-gray-600/50 text-gray-300' : 'bg-gray-100 text-gray-600'}`}>
                  <span className={`font-mono flex-shrink-0 ${isDarkMode ? 'text-brand-400' : 'text-brand-600'}`}>{commit.shortSha}</span>
                  <span className="truncate">{commit.message}</span>
                </div>
              ))}
            </div>
          )}
          {updateMessage && (
            <div className={`mt-2 p-2 rounded text-xs break-all ${
              updateMessage.type === 'success'
                ? isDarkMode ? 'bg-green-900/30 text-green-300' : 'bg-green-100 text-green-700'
                : isDarkMode ? 'bg-red-900/30 text-red-300' : 'bg-red-100 text-red-700'
            }`}>
              {updateMessage.text}
            </div>
          )}
        </div>
        <UpdateHistory isDarkMode={isDarkMode} refreshKey={historyRefresh} />
      </div>

      {/* Database */}
      <div className={`p-4 rounded-lg md:col-span-2 ${isDarkMode ? 'bg-gray-700/50' : 'bg-gray-50'}`}>
        <h3 className={`text-sm font-medium mb-3 flex items-center gap-2 ${isDarkMode ? 'text-gray-300' : 'text-gray-700'}`}>
          Local embeddings
          <span className={`ml-auto px-2 py-0.5 rounded-full text-xs ${
            data.embeddings.healthy ? 'bg-green-500/20 text-green-400' : 'bg-red-500/20 text-red-400'
          }`}>
            {data.embeddings.healthy ? 'healthy' : 'degraded'}
          </span>
        </h3>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm">
          <div><span className={isDarkMode ? 'text-gray-400' : 'text-gray-500'}>Runtime</span><div>{data.embeddings.provider}</div></div>
          <div><span className={isDarkMode ? 'text-gray-400' : 'text-gray-500'}>Model</span><div className="font-mono">{data.embeddings.model}</div></div>
          <div><span className={isDarkMode ? 'text-gray-400' : 'text-gray-500'}>Vector space</span><div>{data.embeddings.dimensions}d · {data.embeddings.version}</div></div>
          <div><span className={isDarkMode ? 'text-gray-400' : 'text-gray-500'}>Health latency</span><div>{data.embeddings.latencyMs} ms</div></div>
        </div>
        <div className={`mt-3 text-xs ${isDarkMode ? 'text-gray-400' : 'text-gray-500'}`}>
          Queue: {data.embeddings.queue.active} active, {data.embeddings.queue.queuedInteractive} interactive,
          {' '}{data.embeddings.queue.queuedBackground} background · concurrency {data.embeddings.queue.maxConcurrent}
        </div>
        {data.embeddings.error && (
          <div className={`mt-2 text-xs ${isDarkMode ? 'text-red-300' : 'text-red-600'}`}>{data.embeddings.error}</div>
        )}
      </div>

      {/* Database */}
      <div className={`p-4 rounded-lg md:col-span-2 ${isDarkMode ? 'bg-gray-700/50' : 'bg-gray-50'}`}>
        <h3 className={`text-sm font-medium mb-3 flex items-center gap-2 ${isDarkMode ? 'text-gray-300' : 'text-gray-700'}`}>
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4m0 5c0 2.21-3.582 4-8 4s-8-1.79-8-4" />
          </svg>
          {t('database')}
          <span className={`ml-auto px-2 py-0.5 rounded-full text-xs ${
            data.database.connected ? 'bg-green-500/20 text-green-400' : 'bg-red-500/20 text-red-400'
          }`}>
            {data.database.connected ? t('connected') : t('disconnected')}
          </span>
        </h3>
        {data.database.connected ? (
          <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 sm:gap-4">
            {Object.entries(data.database.tables).map(([table, count]) => (
              <div key={table} className={`text-center p-2 sm:p-3 rounded ${isDarkMode ? 'bg-gray-600/50' : 'bg-gray-100'}`}>
                <div className={`text-lg sm:text-2xl font-bold ${isDarkMode ? 'text-gray-100' : 'text-gray-800'}`}>
                  {count.toLocaleString()}
                </div>
                <div className={`text-[10px] sm:text-xs capitalize truncate ${isDarkMode ? 'text-gray-400' : 'text-gray-500'}`}>
                  {table}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className={`text-sm ${isDarkMode ? 'text-red-400' : 'text-red-500'}`}>
            {data.database.error || t('notConnected')}
          </p>
        )}
        {data.database.version && (
          <p className={`text-xs mt-3 ${isDarkMode ? 'text-gray-500' : 'text-gray-400'}`}>
            {data.database.version}
          </p>
        )}
      </div>

      {/* Backups */}
      <div className={`p-4 rounded-lg md:col-span-2 ${isDarkMode ? 'bg-gray-700/50' : 'bg-gray-50'}`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
          <h3 className={`text-sm font-medium flex items-center gap-2 ${isDarkMode ? 'text-gray-300' : 'text-gray-700'}`}>
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" />
            </svg>
            {tBackup('title')}
            <span className={`ml-2 px-2 py-0.5 rounded-full text-xs ${isDarkMode ? 'bg-gray-600 text-gray-300' : 'bg-gray-200 text-gray-600'}`}>
              {backups.length}
            </span>
          </h3>
          <div className="flex gap-2">
            <input type="file" ref={fileInputRef} accept=".sql" onChange={handleImportBackup} className="hidden" />
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={isImportingBackup}
              className={`flex-1 sm:flex-initial px-3 py-1.5 rounded-lg text-sm transition-colors flex items-center justify-center gap-2 ${
                isDarkMode ? 'bg-gray-600 hover:bg-gray-500 text-gray-200' : 'bg-gray-200 hover:bg-gray-300 text-gray-800'
              } disabled:opacity-50`}
            >
              {isImportingBackup && <div className="animate-spin rounded-full h-3 w-3 border-b-2 border-current"></div>}
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
              </svg>
              <span className="hidden sm:inline">{isImportingBackup ? tBackup('importing') : tBackup('import')}</span>
            </button>
            <button
              onClick={handleCreateBackup}
              disabled={isCreatingBackup}
              className="flex-1 sm:flex-initial px-3 py-1.5 rounded-lg text-sm bg-brand-900 hover:bg-brand-800 text-white transition-colors disabled:bg-gray-600 flex items-center justify-center gap-2"
            >
              {isCreatingBackup && <div className="animate-spin rounded-full h-3 w-3 border-b-2 border-white"></div>}
              <span className="hidden sm:inline">{isCreatingBackup ? tBackup('creating') : tBackup('create')}</span>
              <span className="sm:hidden">+</span>
            </button>
          </div>
        </div>

        {backupMessage && (
          <div className={`mb-3 p-2 rounded-lg text-sm ${
            backupMessage.type === 'success'
              ? isDarkMode ? 'bg-green-900/30 text-green-300' : 'bg-green-50 text-green-700'
              : isDarkMode ? 'bg-red-900/30 text-red-300' : 'bg-red-50 text-red-700'
          }`}>
            {backupMessage.text}
          </div>
        )}

        {!backupDownloadAllowed && (
          <p className={`text-xs mb-3 ${isDarkMode ? 'text-amber-300' : 'text-amber-800'}`}>
            Backup downloads are disabled in private mode. Automated server-side backups continue running; host and backup storage can still access database dumps, so encrypted backup storage is recommended.
          </p>
        )}

        {backups.length === 0 ? (
          <p className={`text-sm ${isDarkMode ? 'text-gray-400' : 'text-gray-500'}`}>
            {tBackup('noBackups')}
          </p>
        ) : (
          <div className="space-y-2 max-h-48 overflow-y-auto">
            {backups.map((backup) => (
              <div key={backup.filename} className={`p-2.5 sm:p-3 rounded-lg ${isDarkMode ? 'bg-gray-600/50' : 'bg-gray-100'}`}>
                <div className="flex items-start sm:items-center justify-between gap-2">
                  <div className="flex-1 min-w-0">
                    <div className={`text-xs sm:text-sm font-medium truncate ${isDarkMode ? 'text-gray-200' : 'text-gray-800'}`}>
                      {backup.filename}
                    </div>
                    <div className={`text-xs ${isDarkMode ? 'text-gray-400' : 'text-gray-500'}`}>
                      {backup.sizeFormatted} • {backup.createdAtFormatted}
                    </div>
                  </div>
                  <div className="flex items-center gap-0.5 sm:gap-1 flex-shrink-0">
                    {backupDownloadAllowed && (
                      <button
                        onClick={() => handleDownloadBackup(backup.filename)}
                        className={`p-1.5 sm:p-2 rounded transition-colors ${isDarkMode ? 'hover:bg-gray-500 text-gray-300' : 'hover:bg-gray-200 text-gray-600'}`}
                        title={tBackup('download')}
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                        </svg>
                      </button>
                    )}
                    <button
                      onClick={() => handleRestoreBackup(backup.filename)}
                      disabled={isRestoringBackup === backup.filename}
                      className={`p-1.5 sm:p-2 rounded transition-colors ${isDarkMode ? 'hover:bg-gray-500 text-gray-300' : 'hover:bg-gray-200 text-gray-600'}`}
                      title={tBackup('restore')}
                    >
                      {isRestoringBackup === backup.filename ? (
                        <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-current"></div>
                      ) : (
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                        </svg>
                      )}
                    </button>
                    <button
                      onClick={() => handleDeleteBackup(backup.filename)}
                      className={`p-1.5 sm:p-2 rounded transition-colors ${isDarkMode ? 'hover:bg-red-900/50 text-red-400' : 'hover:bg-red-100 text-red-500'}`}
                      title={tBackup('delete')}
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
