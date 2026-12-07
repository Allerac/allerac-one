'use client';

import { useCallback, useEffect, useRef, type RefObject, type UIEvent } from 'react';
import { isScrolledNearBottom, observeContentSize, scrollElementToBottom } from '@/app/lib/stick-to-bottom';

/**
 * Pin an overflow container to the bottom unless the user has scrolled up.
 * `mountedKey` should change when the scroller first appears in the DOM
 * (for example the conversation id, or `messages.length > 0`).
 */
export function useStickToBottom(
  containerRef: RefObject<HTMLElement | null>,
  mountedKey?: unknown,
) {
  const stickToBottomRef = useRef(true);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = containerRef.current;
    if (el) scrollElementToBottom(el, behavior);
  }, [containerRef]);

  const onScroll = useCallback((event: UIEvent<HTMLElement>) => {
    stickToBottomRef.current = isScrolledNearBottom(event.currentTarget);
  }, []);

  /** Jump to the end, keep following late layout, and cancel the rAF on cleanup. */
  const pinToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    stickToBottomRef.current = true;
    scrollToBottom(behavior);
    const frame = requestAnimationFrame(() => {
      if (stickToBottomRef.current) scrollToBottom('auto');
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollToBottom]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    return observeContentSize(el, () => {
      if (stickToBottomRef.current) scrollElementToBottom(el, 'auto');
    });
  }, [containerRef, mountedKey]);

  return { scrollToBottom, onScroll, pinToBottom, stickToBottomRef };
}
