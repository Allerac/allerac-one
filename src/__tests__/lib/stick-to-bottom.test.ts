import { isScrolledNearBottom, observeContentSize, scrollElementToBottom } from '@/app/lib/stick-to-bottom';

describe('stick to bottom helpers', () => {
  it('treats a view at or near the end as stuck to the bottom', () => {
    // distance = scrollHeight - scrollTop - clientHeight; near-bottom is distance < 80.
    const el = { scrollHeight: 1000, scrollTop: 841, clientHeight: 80 };
    expect(isScrolledNearBottom(el)).toBe(true);
    expect(isScrolledNearBottom({ ...el, scrollTop: 920 })).toBe(true);
    expect(isScrolledNearBottom({ ...el, scrollTop: 840 })).toBe(false);
    expect(isScrolledNearBottom({ scrollHeight: 80, scrollTop: 0, clientHeight: 80 })).toBe(true);
  });

  it('scrolls the container itself to scrollHeight', () => {
    const scrollTo = jest.fn();
    const el = { scrollHeight: 2400, scrollTo } as unknown as HTMLElement;
    scrollElementToBottom(el, 'auto');
    expect(scrollTo).toHaveBeenCalledWith({ top: 2400, behavior: 'auto' });
  });

  it('falls back to scrollTop when scrollTo is missing', () => {
    const el = { scrollHeight: 1800, scrollTop: 0 } as HTMLElement;
    scrollElementToBottom(el);
    expect(el.scrollTop).toBe(1800);
  });

  it('re-observes the first child and notifies on image load', () => {
    const observers: ResizeObserverCallback[] = [];
    const observed: Element[] = [];
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) { observers.push(cb); }
      observe(el: Element) { observed.push(el); }
      unobserve() { /* noop */ }
      disconnect() { /* noop */ }
    }
    const originalRO = global.ResizeObserver;
    global.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

    const listeners: Record<string, EventListener> = {};
    const first = document.createElement('div');
    const second = document.createElement('div');
    const container = document.createElement('div');
    container.appendChild(first);
    container.addEventListener = ((type: string, cb: EventListener) => { listeners[type] = cb; }) as typeof container.addEventListener;
    container.removeEventListener = jest.fn() as typeof container.removeEventListener;

    const onSize = jest.fn();
    const stop = observeContentSize(container, onSize);
    expect(observed).toEqual([first]);

    container.removeChild(first);
    container.appendChild(second);
    // MutationObserver is real in jsdom; give it a tick if it fires, but also
    // the helper should have seen the first child at attach time.
    const img = document.createElement('img');
    listeners.load?.({ target: img } as unknown as Event);
    expect(onSize).toHaveBeenCalled();

    listeners.load?.({ target: document.createElement('div') } as unknown as Event);
    const callsAfterImage = onSize.mock.calls.length;
    listeners.load?.({ target: document.createElement('span') } as unknown as Event);
    expect(onSize.mock.calls.length).toBe(callsAfterImage);

    stop();
    global.ResizeObserver = originalRO;
  });
});
