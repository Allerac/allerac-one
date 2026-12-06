'use client';

import { useTranslations } from 'next-intl';
import type { MessageModel } from '@/app/types';

const SKIP_REASONS = new Set(['unknown_model', 'missing_key', 'not_installed', 'local_only']);

/** Under an assistant reply: which model wrote it, and any fallback or skipped model. */
export default function ModelBadge({ model, isDarkMode }: { model: MessageModel; isDarkMode: boolean }) {
  const t = useTranslations('chat.model');
  const muted = isDarkMode ? 'text-gray-500' : 'text-gray-400';
  const warn = isDarkMode ? 'text-amber-400' : 'text-amber-700';
  const where = model.local ? t('local') : t('cloud');
  const skipped = model.skipped ?? [];
  const reason = (value: string) => (SKIP_REASONS.has(value) ? t(`reasons.${value}`) : value);

  return (
    <div className="mt-1 text-xs flex flex-wrap items-center gap-x-2 gap-y-0.5" data-testid="model-badge">
      <span className={model.fallback ? warn : muted} title={model.id}>
        {t('answeredBy', { name: model.name ?? model.id, where })}
      </span>
      {model.fallback && (
        <span role="note" className={warn}>
          {model.failedModel ? t('fallbackFrom', { failed: model.failedModel }) : t('fallback')}
        </span>
      )}
      {skipped.length > 0 && (
        <span role="note" className={warn}>
          {t('skipped', { list: skipped.map((s) => `${s.modelId} (${reason(s.reason)})`).join(', ') })}
        </span>
      )}
    </div>
  );
}
