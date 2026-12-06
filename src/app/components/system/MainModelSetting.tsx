'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import ModelSelector from '../chat/ModelSelector';
import { MODELS } from '@/app/services/llm/models';
import {
  clearDomainModel,
  getChatModelOverview,
  saveSelectedModel,
  type ChatModelOverview,
} from '@/app/actions/user';
import { notifyChatModelChanged } from '@/app/hooks/useChatModel';

const modelName = (id: string | null) => (id ? MODELS.find((model) => model.id === id)?.name ?? id : '');

/**
 * Settings → the main chat model, stored on the server: every chat (web,
 * Clippy, domain panels, Telegram) uses it unless a domain has its own model.
 * Saves on change. Also lists the domains with their own model.
 */
export default function MainModelSetting({ isDarkMode }: { isDarkMode: boolean }) {
  const t = useTranslations('chatModelSettings');
  const [overview, setOverview] = useState<ChatModelOverview | null>(null);
  const [status, setStatus] = useState<{ kind: 'saved' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setOverview(await getChatModelOverview());
    } catch {
      setStatus({ kind: 'error', text: t('loadFailed') });
    }
  }, [t]);

  useEffect(() => {
    load();
    // The model used to live in the browser only; the server's choice is the one that counts.
    localStorage.removeItem('selected_model');
  }, [load]);

  const save = async (modelId: string | null) => {
    setBusy(true);
    setStatus(null);
    try {
      const result = await saveSelectedModel(modelId);
      if (!result.success) throw new Error();
      setOverview((prev) => (prev ? { ...prev, mainModelId: modelId } : prev));
      setStatus({ kind: 'saved', text: t('saved') });
      notifyChatModelChanged();
    } catch {
      setStatus({ kind: 'error', text: t('saveFailed') });
    } finally {
      setBusy(false);
    }
  };

  const resetDomain = async (domainSlug: string) => {
    setBusy(true);
    setStatus(null);
    try {
      const result = await clearDomainModel(domainSlug);
      if (!result.success) throw new Error(result.error);
      await load();
      notifyChatModelChanged();
    } catch {
      setStatus({ kind: 'error', text: t('saveFailed') });
    } finally {
      setBusy(false);
    }
  };

  const muted = isDarkMode ? 'text-gray-400' : 'text-gray-500';
  const unitName = modelName(overview?.unitModelId ?? null);

  return (
    <div data-testid="main-model-setting">
      <label className={`block text-sm font-medium mb-2 ${isDarkMode ? 'text-gray-300' : 'text-gray-700'}`}>
        {t('title')}
      </label>

      {!overview ? (
        <p className={`text-xs ${muted}`}>{status?.text ?? t('loading')}</p>
      ) : (
        <>
          <ModelSelector
            selectedModel={overview.mainModelId ?? ''}
            onModelChange={(modelId) => { if (!busy && modelId !== overview.mainModelId) save(modelId); }}
            isDarkMode={isDarkMode}
          />

          <p className={`text-xs mt-1.5 ${muted}`}>
            {overview.mainModelId
              ? t('hint')
              : unitName ? t('notSetUnit', { model: unitName }) : t('notSetNoUnit')}
          </p>

          {overview.mainModelId && (
            <button
              type="button"
              onClick={() => save(null)}
              disabled={busy}
              className="mt-1 text-xs text-brand-600 hover:underline disabled:opacity-50"
            >
              {unitName ? t('useUnitDefault', { model: unitName }) : t('clear')}
            </button>
          )}

          {status && (
            <p role="status" className={`text-xs mt-1 ${status.kind === 'saved' ? 'text-green-600' : 'text-red-500'}`}>
              {status.text}
            </p>
          )}

          {overview.domainModels.length > 0 && (
            <div className={`mt-3 rounded-md border p-2.5 ${isDarkMode ? 'border-gray-700' : 'border-gray-200'}`}>
              <p className={`text-xs mb-1.5 ${muted}`}>{t('domainsTitle')}</p>
              <ul className="space-y-1">
                {overview.domainModels.map((row) => (
                  <li key={row.domainSlug} className="flex flex-wrap items-center gap-x-2 text-xs">
                    <span className={isDarkMode ? 'text-gray-200' : 'text-gray-800'}>{row.domainSlug}</span>
                    <span className={muted}>→ {modelName(row.modelId)}</span>
                    {row.localOnly ? (
                      <span className={muted}>{t('localOnly')}</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => resetDomain(row.domainSlug)}
                        disabled={busy}
                        className="text-brand-600 hover:underline disabled:opacity-50"
                      >
                        {t('useMainModel')}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <Link href="/domains" className="mt-1.5 inline-block text-xs text-brand-600 hover:underline">
                {t('openDomains')}
              </Link>
            </div>
          )}
        </>
      )}
    </div>
  );
}
