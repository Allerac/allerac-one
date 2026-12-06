'use client';

import { useEffect, useState } from 'react';
import { getChatModelOverview, type ChatModelOverview } from '@/app/actions/user';

/** Fired after Settings changes a model, so indicators reload. */
export const CHAT_MODEL_CHANGED_EVENT = 'allerac:chat-model-changed';

let overviewRequest: Promise<ChatModelOverview | null> | null = null;

function loadOverview(): Promise<ChatModelOverview | null> {
  overviewRequest ??= getChatModelOverview().catch(() => null);
  return overviewRequest;
}

/** Tells the indicators (taskbar, sidebars) that the configured model changed. */
export function notifyChatModelChanged() {
  overviewRequest = null;
  window.dispatchEvent(new Event(CHAT_MODEL_CHANGED_EVENT));
}

/** The configured model a chat in `domainSlug` starts from: domain model → main model → the Unit's default. */
export function configuredChatModel(overview: ChatModelOverview | null, domainSlug?: string | null): string | null {
  if (!overview) return null;
  const domain = domainSlug ? overview.domainModels.find((row) => row.domainSlug === domainSlug) : undefined;
  return domain?.modelId ?? overview.mainModelId ?? overview.unitModelId;
}

/**
 * The model chats in `domainSlug` are set to use, as the server will pick it
 * (services/llm/chat-model-resolver.ts), for display only. null while loading
 * or when none is set. The server may still skip it (no key, not downloaded):
 * each reply says which model actually answered.
 */
export function useChatModel(domainSlug?: string | null): string | null {
  const [overview, setOverview] = useState<ChatModelOverview | null>(null);

  useEffect(() => {
    let active = true;
    const read = () => { loadOverview().then((next) => { if (active) setOverview(next); }); };
    read();
    window.addEventListener(CHAT_MODEL_CHANGED_EVENT, read);
    return () => {
      active = false;
      window.removeEventListener(CHAT_MODEL_CHANGED_EVENT, read);
    };
  }, []);

  return configuredChatModel(overview, domainSlug);
}
