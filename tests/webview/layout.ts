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
      box.scrollTop = Math.max(0, Math.min(value, element.scrollHeight - element.clientHeight));
    },
  });
  return box;
}

/** The user scrolls `element` to `top`: the browser sets it and fires `scroll`. */
export function scrollTo(element: HTMLElement, top: number): void {
  element.scrollTop = top;
  element.dispatchEvent(new Event('scroll'));
}

/**
 * A small layout for the history: its children stacked, each article `height` px tall (or as
 * `heightOf` says), a spacer as tall as its inline height, anything else 20 px. Offsets count from
 * the history, as when it is the offset parent. Returns the box of the history and a function
 * that undoes it.
 */
export function stack(
  history: HTMLElement,
  heightOf: (article: HTMLElement) => number,
  clientHeight = 500,
): { box: Box; undo: () => void } {
  const proto = HTMLElement.prototype;
  const saved = {
    offsetTop: Object.getOwnPropertyDescriptor(proto, 'offsetTop'),
    offsetHeight: Object.getOwnPropertyDescriptor(proto, 'offsetHeight'),
  };
  const height = (element: HTMLElement): number => {
    if (element.dataset.messageId !== undefined) return heightOf(element);
    if (element.getAttribute('aria-hidden') === 'true' && element.parentElement === history) {
      return Number.parseFloat(element.style.height) || 0;
    }
    return 20;
  };
  Object.defineProperty(proto, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement === history ? height(this) : 0;
    },
  });
  Object.defineProperty(proto, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.parentElement !== history) return 0;
      let top = 0;
      for (
        let sibling = this.previousElementSibling;
        sibling;
        sibling = sibling.previousElementSibling
      ) {
        if (sibling instanceof HTMLElement) top += height(sibling);
      }
      return top;
    },
  });
  const box = { scrollHeight: 0, clientHeight, scrollTop: 0 };
  layOut(history, box);
  Object.defineProperty(history, 'scrollHeight', {
    configurable: true,
    get: () =>
      [...history.children].reduce(
        (sum, child) => sum + (child instanceof HTMLElement ? height(child) : 0),
        0,
      ),
  });
  return {
    box,
    undo: () => {
      for (const [name, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(proto, name, descriptor);
      }
    },
  };
}
