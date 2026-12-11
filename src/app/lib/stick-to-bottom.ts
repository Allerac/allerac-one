/** Distance from the bottom (px) at which we still treat the user as following the latest message. */
export const STICK_TO_BOTTOM_THRESHOLD_PX = 80;

export function isScrolledNearBottom(
  el: { scrollHeight: number; scrollTop: number; clientHeight: number },
  threshold = STICK_TO_BOTTOM_THRESHOLD_PX,
): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

export function scrollElementToBottom(el: HTMLElement, behavior: ScrollBehavior = 'auto'): void {
  if (typeof el.scrollTo === 'function') {
    el.scrollTo({ top: el.scrollHeight, behavior });
    return;
  }
  el.scrollTop = el.scrollHeight;
}

/**
 * Call `onSize` when the container's content grows (markdown, images, new children).
 * Observes the first child, because an overflow scroller's own box usually stays fixed.
 * ResizeObserver is missing in some test environments (jsdom); image load and child-list
 * mutations still notify in that case.
 */
export function observeContentSize(container: HTMLElement, onSize: () => void): () => void {
  const RO = typeof ResizeObserver === 'undefined' ? undefined : ResizeObserver;
  const ro = RO ? new RO(() => onSize()) : null;
  let observed: Element | null = null;

  const watchChild = () => {
    const child = container.firstElementChild;
    if (child === observed) return;
    if (observed && ro) ro.unobserve(observed);
    observed = child;
    if (child && ro) ro.observe(child);
  };

  watchChild();
  const mo = new MutationObserver(() => {
    watchChild();
    onSize();
  });
  mo.observe(container, { childList: true });

  const onLoad = (event: Event) => {
    if (event.target instanceof HTMLImageElement) onSize();
  };
  container.addEventListener('load', onLoad, true);

  return () => {
    ro?.disconnect();
    mo.disconnect();
    container.removeEventListener('load', onLoad, true);
  };
}
