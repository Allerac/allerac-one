'use client';

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import * as updateActions from '@/app/actions/updates';
import type { SystemUpdate } from '@/app/services/system/update-history';
import { ALLERAC_GITHUB_REPO } from '@/app/lib/allerac-repo';

const GITHUB = `https://github.com/${ALLERAC_GITHUB_REPO}`;
const KNOWN_TRIGGERS = new Set(['manual', 'nightly', 'autodeploy', 'webhook']);
const shortSha = (sha: string | null) => (sha ? sha.slice(0, 7) : '?');

interface UpdateHistoryProps {
  isDarkMode: boolean;
  /** Change it to load the history again. */
  refreshKey?: number;
}

/** The latest updates of this install, recorded by update.sh (admins only). */
export default function UpdateHistory({ isDarkMode, refreshKey = 0 }: UpdateHistoryProps) {
  const t = useTranslations('system');
  const locale = useLocale();
  const [updates, setUpdates] = useState<SystemUpdate[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    updateActions.getUpdateHistory()
      .then((list) => {
        if (cancelled) return;
        setUpdates(list);
        setFailed(false);
      })
      .catch((err) => {
        console.error('Failed to load the update history:', err);
        if (!cancelled) setFailed(true);
      });
    return () => { cancelled = true; };
  }, [refreshKey]);

  const muted = isDarkMode ? 'text-gray-400' : 'text-gray-500';
  const link = `hover:underline ${isDarkMode ? 'text-brand-400' : 'text-brand-600'}`;
  const when = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' });
  const trigger = (value: string | null) =>
    value ? (KNOWN_TRIGGERS.has(value) ? t(`updateTriggers.${value}`) : value) : null;

  let body;
  if (failed) {
    body = <p className={`text-xs ${isDarkMode ? 'text-red-300' : 'text-red-600'}`}>{t('updateHistoryFailed')}</p>;
  } else if (updates === null) {
    body = <p className={`text-xs ${muted}`}>{t('updateHistoryLoading')}</p>;
  } else if (updates.length === 0) {
    body = <p className={`text-xs ${muted}`}>{t('updateHistoryEmpty')}</p>;
  } else {
    body = (
      <ul className="space-y-1 max-h-72 overflow-y-auto">
        {updates.map((update, index) => {
          const ok = update.status === 'succeeded';
          const minutes = Math.max(1, Math.round((Date.parse(update.finishedAt) - Date.parse(update.startedAt)) / 60000));
          const moved = update.fromCommit && update.toCommit && update.fromCommit !== update.toCommit;
          return (
            <li key={update.id}>
              <details open={index === 0} className={`rounded text-xs ${isDarkMode ? 'bg-gray-600/50 text-gray-300' : 'bg-gray-100 text-gray-600'}`}>
                <summary className="cursor-pointer px-2 py-1">
                  <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 align-middle">
                    <span role="img" aria-label={ok ? t('updateSucceeded') : t('updateFailed')}
                      className={ok ? 'text-green-500' : 'text-red-500'}>{ok ? '✓' : '✗'}</span>
                    <time dateTime={update.finishedAt}>{when.format(new Date(update.finishedAt))}</time>
                    <span className="font-mono">{shortSha(update.fromCommit)} → {shortSha(update.toCommit)}</span>
                    {update.release && update.release !== 'unreleased' && (
                      <span className="font-mono">{update.release}</span>
                    )}
                    <span className={muted}>{[trigger(update.triggeredBy), t('updateDuration', { minutes })].filter(Boolean).join(' · ')}</span>
                    {!ok && (
                      <span className={isDarkMode ? 'text-red-300' : 'text-red-600'}>
                        {t('updateFailedAt', { stage: update.failedStage ?? '?' })}
                      </span>
                    )}
                    <span className={muted}>{t('updateChanges', { count: update.changes.length })}</span>
                  </span>
                </summary>
                <div className="px-2 pb-2 pl-6 space-y-1">
                  {update.changes.length === 0 ? (
                    <p className={muted}>{t('updateNoChanges')}</p>
                  ) : (
                    <ul className="space-y-0.5">
                      {update.changes.map((change) => (
                        <li key={change.sha} className="flex items-start gap-2">
                          <a
                            href={change.pr ? `${GITHUB}/pull/${change.pr}` : `${GITHUB}/commit/${encodeURIComponent(change.sha)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={`font-mono flex-shrink-0 ${link}`}
                          >
                            {change.pr ? `#${change.pr}` : change.sha}
                          </a>
                          <span className="break-words min-w-0">{change.title}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {moved && (
                    <a
                      href={`${GITHUB}/compare/${encodeURIComponent(update.fromCommit!)}...${encodeURIComponent(update.toCommit!)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`inline-block ${link}`}
                    >
                      {t('updateCompare')}
                    </a>
                  )}
                  {!ok && update.backupFile && (
                    <p className={`font-mono break-all ${muted}`}>{t('updateBackupFile', { file: update.backupFile })}</p>
                  )}
                </div>
              </details>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section aria-labelledby="update-history-title" className={`mt-4 pt-4 border-t ${isDarkMode ? 'border-gray-600' : 'border-gray-200'}`}>
      <h4 id="update-history-title" className={`text-xs font-medium mb-2 ${isDarkMode ? 'text-gray-300' : 'text-gray-700'}`}>
        {t('updateHistory')}
      </h4>
      {body}
    </section>
  );
}
