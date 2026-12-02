// jsdom lays nothing out: these give an element the sizes a browser would, so that the history's
// scrolling (FR-CHAT-22) and virtualizer (SPEC-API-10) can be tested.

export interface Box {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
}

/**
 * Gives `element` a scroll box. `scrollTop` is kept and clamped like a browser does it; the
 * returned box can be changed to make the content grow.
 */
export function layOut(element: HTMLElement, box: Box): Box {
  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    get: () => box.scrollHeight,
  });
  Object.defineProperty(element, 'clientHeight', {
    configurable: true,
    get: () => box.clientHeight,
  });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => box.scrollTop,
    set: (value: number) => {
      box.scrollTop = Math.max(0, Math.min(value, box.scrollHeight - box.clientHeight));
    },
  });
  return box;
}

/** The user scrolls `element` to `top`: the browser sets it and fires `scroll`. */
export function scrollTo(element: HTMLElement, top: number): void {
  element.scrollTop = top;
  element.dispatchEvent(new Event('scroll'));
}
