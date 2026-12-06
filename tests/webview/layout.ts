// jsdom lays nothing out: these give an element the sizes a browser would, so that the history's
// scrolling (FR-CHAT-22) and virtualizer (SPEC-API-10) can be tested.
import { act } from '@testing-library/preact';
import { vi } from 'vitest';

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

/** A box at `top`, `height` tall, as `getBoundingClientRect` gives it (no widths: none is read). */
export const rect = (top: number, height: number): DOMRect => ({
  x: 0,
  y: top,
  top,
  bottom: top + height,
  left: 0,
  right: 0,
  width: 0,
  height,
  toJSON: () => ({}),
});

/**
 * A small layout for the history: its children stacked, each article `height` px tall (or as
 * `heightOf` says), a spacer as tall as its inline height, anything else 20 px. Offsets count from
 * the history, as when it is the offset parent; `getBoundingClientRect` from the top of the
 * viewport of the history. Returns the box of the history and a function that undoes it.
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
    getBoundingClientRect: Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect'),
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
  Object.defineProperty(proto, 'getBoundingClientRect', {
    configurable: true,
    writable: true,
    value(this: HTMLElement) {
      if (this.parentElement !== history) return rect(0, 0);
      return rect(this.offsetTop - history.scrollTop, height(this));
    },
  });
  return {
    box,
    undo: () => {
      for (const [name, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(proto, name, descriptor);
        else Reflect.deleteProperty(proto, name);
      }
    },
  };
}

/**
 * The padding of the history above and below its content, as in `styles/history.css`: one unit and
 * one line of the grid (#132), at 13 px rounded.
 */
export const PADDING = { top: 10, bottom: 20 };
/** The row of "Jump to latest" below the history: the history is that much shorter while it shows. */
export const JUMP_ROW = 34;

/** What `browser` lays out; change it between frames, as the page would change. */
export interface Page {
  /** The height of the history area; 0 while the webview has no layout yet. */
  clientHeight: number;
  /** The height of a message, by its ID. */
  heightOf: (id: string) => number;
  /**
   * Laid out to the fraction of a pixel, as a browser does: `offsetTop` and `offsetHeight` round
   * to whole pixels, `getBoundingClientRect` does not. Otherwise all three are exact.
   */
  subpixel?: boolean;
}

/**
 * More reads of the layout than this between two frames: the history lays out again and again
 * without the browser getting a frame, so the page hangs (issue #115). The layout fails then.
 */
export const LAYOUT_READS_PER_FRAME = 100_000;

/** A browser-like page around the history: see `browser`. */
export interface Browser {
  page: Page;
  /** The history (`role="log"`). */
  history: () => HTMLElement;
  /**
   * One animation frame: the scroll event, if the position changed since the last one, then the
   * resize observers, for the elements whose size changed (a new element counts as changed).
   */
  frame: () => Promise<void>;
  /** `count` frames. */
  frames: (count: number) => Promise<void>;
  /** The user scrolls (wheel, scroll bar): the position changes now, its event comes in a frame. */
  scroll: (top: number) => Promise<void>;
  /** The view moves to `top` without a scroll event, as when the browser loses the position. */
  place: (top: number) => void;
  /** The pixels of the viewport that show a spacer instead of messages: the blank area. */
  blank: () => number;
  /** How far the viewport is from the bottom of the content. */
  fromBottom: () => number;
  undo: () => void;
}

type Callback = (entries: unknown[], observer: unknown) => void;

/**
 * A browser-like layout of the history, for the whole app: its children stacked below a padding
 * (messages as tall as `page.heightOf` says, spacers as tall as their inline height, anything else
 * 20 px); `scrollTop` clamped to the content whenever it is read, as a browser does after a layout;
 * the `scroll` event asynchronous, once per frame, after the position changed by any means (our
 * own scrolling included); a ResizeObserver that reports in the same frame after the scroll event.
 * Stubs the global `ResizeObserver`: call it before the app starts.
 */
export function browser(page: Page): Browser {
  // Attributes are read by name: `dataset` and `style` in jsdom walk and parse all the attributes
  // on every access, and the layout is read thousands of times (issue #174).
  const isHistory = (element: Element): boolean =>
    element instanceof HTMLElement && element.getAttribute('data-oc-id') === 'chat.history';
  /** The history, looked up again only when the one found has left the document. */
  let found: HTMLElement | undefined;
  const find = (): HTMLElement | undefined => {
    if (!found?.isConnected) {
      found = document.querySelector<HTMLElement>('[data-oc-id="chat.history"]') ?? undefined;
    }
    return found;
  };
  const history = (): HTMLElement => {
    const element = find();
    if (!element) throw new Error('no history');
    return element;
  };
  /** Jump to latest is the history's sibling, in the same area. */
  const jumpShown = (): boolean =>
    [...(find()?.parentElement?.children ?? [])].some(
      (child) => child.getAttribute('data-oc-id') === 'chat.jump-to-latest',
    );
  const height = (element: HTMLElement): number => {
    const id = element.getAttribute('data-message-id');
    if (id !== null) return page.heightOf(id);
    if (element.getAttribute('aria-hidden') === 'true') {
      const inline = /height:\s*([^;]+)/.exec(element.getAttribute('style') ?? '');
      return Number.parseFloat(inline?.[1] ?? '') || 0;
    }
    return 20;
  };
  const content = (element: HTMLElement): number =>
    PADDING.top +
    [...element.children].reduce(
      (sum, child) => sum + (child instanceof HTMLElement ? height(child) : 0),
      0,
    ) +
    PADDING.bottom;
  /** The viewport of the history: the area, less the row of Jump to latest while it shows. */
  const clientHeight = () => Math.max(0, page.clientHeight - (jumpShown() ? JUMP_ROW : 0));
  const scrollHeight = (element: HTMLElement) => Math.max(clientHeight(), content(element));

  /** The scroll position, within the content as it was last laid out. */
  let position = 0;
  let pending = false;
  /** Moves to `top`, clamped to the content as it is now; a change makes a scroll event pending. */
  const move = (element: HTMLElement, top: number): number => {
    const next = Math.max(0, Math.min(top, scrollHeight(element) - clientHeight()));
    if (next !== position) pending = true;
    position = next;
    return position;
  };

  const proto = HTMLElement.prototype;
  const elementProto = Element.prototype;
  const saved: [object, string, PropertyDescriptor | undefined][] = [
    [proto, 'offsetTop', Object.getOwnPropertyDescriptor(proto, 'offsetTop')],
    [proto, 'offsetHeight', Object.getOwnPropertyDescriptor(proto, 'offsetHeight')],
    [
      proto,
      'getBoundingClientRect',
      Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect'),
    ],
    [elementProto, 'scrollTop', Object.getOwnPropertyDescriptor(elementProto, 'scrollTop')],
    [elementProto, 'scrollHeight', Object.getOwnPropertyDescriptor(elementProto, 'scrollHeight')],
    [elementProto, 'clientHeight', Object.getOwnPropertyDescriptor(elementProto, 'clientHeight')],
  ];
  /** Reads of the layout since the last frame (see LAYOUT_READS_PER_FRAME). */
  let reads = 0;
  const read = () => {
    reads++;
    if (reads > LAYOUT_READS_PER_FRAME) {
      throw new Error(
        `${String(LAYOUT_READS_PER_FRAME)} layout reads without a frame: the history lays out without end`,
      );
    }
  };
  const whole = (value: number) => (page.subpixel === true ? Math.round(value) : value);
  /** Where a child of the history begins in its content, exact. */
  const topOf = (element: HTMLElement): number => {
    let top = PADDING.top;
    for (let sibling = element.previousElementSibling; sibling;) {
      if (sibling instanceof HTMLElement) top += height(sibling);
      sibling = sibling.previousElementSibling;
    }
    return top;
  };
  Object.defineProperty(proto, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      read();
      if (isHistory(this)) return clientHeight();
      return this.parentElement && isHistory(this.parentElement) ? whole(height(this)) : 0;
    },
  });
  Object.defineProperty(proto, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      read();
      if (!this.parentElement || !isHistory(this.parentElement)) return 0;
      return whole(topOf(this));
    },
  });
  Object.defineProperty(proto, 'getBoundingClientRect', {
    configurable: true,
    writable: true,
    value(this: HTMLElement) {
      read();
      const parent = this.parentElement;
      if (!parent || !isHistory(parent)) return rect(0, 0);
      return rect(topOf(this) - position, height(this));
    },
  });
  Object.defineProperty(elementProto, 'scrollHeight', {
    configurable: true,
    get(this: Element) {
      return isHistory(this) ? scrollHeight(this as HTMLElement) : 0;
    },
  });
  Object.defineProperty(elementProto, 'clientHeight', {
    configurable: true,
    get(this: Element) {
      return isHistory(this) ? clientHeight() : 0;
    },
  });
  Object.defineProperty(elementProto, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      return isHistory(this) ? move(this as HTMLElement, position) : 0;
    },
    set(this: Element, value: number) {
      if (isHistory(this)) move(this as HTMLElement, value);
    },
  });

  /** The observers and the size each saw last of the elements it observes. */
  const observers = new Set<{ callback: Callback; sizes: Map<Element, number> }>();
  class FakeResizeObserver {
    private readonly entry: { callback: Callback; sizes: Map<Element, number> };
    constructor(callback: Callback) {
      this.entry = { callback, sizes: new Map() };
      observers.add(this.entry);
    }
    observe(element: Element) {
      if (!this.entry.sizes.has(element)) this.entry.sizes.set(element, -1);
    }
    unobserve(element: Element) {
      this.entry.sizes.delete(element);
    }
    disconnect() {
      this.entry.sizes.clear();
    }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);

  const sizeOf = (element: Element): number =>
    element instanceof HTMLElement && element.isConnected ? element.offsetHeight : 0;
  const frame = async () => {
    reads = 0;
    const element = document.querySelector<HTMLElement>('[data-oc-id="chat.history"]');
    if (element) move(element, position);
    if (element && pending) {
      pending = false;
      await act(() => {
        element.dispatchEvent(new Event('scroll'));
      });
    }
    for (const observer of observers) {
      const changed: unknown[] = [];
      for (const [target, size] of observer.sizes) {
        const now = sizeOf(target);
        if (now !== size) {
          observer.sizes.set(target, now);
          changed.push({ target });
        }
      }
      if (changed.length > 0) {
        await act(() => {
          observer.callback(changed, observer);
        });
      }
    }
  };
  const frames = async (count: number) => {
    for (let index = 0; index < count; index++) await frame();
  };
  return {
    page,
    history,
    frame,
    frames,
    place: (top: number) => {
      move(history(), top);
      pending = false;
    },
    scroll: async (top: number) => {
      history().scrollTop = top;
      await frame();
    },
    blank: () => {
      const element = history();
      const top = element.scrollTop;
      const bottom = top + element.clientHeight;
      let blank = 0;
      for (const child of element.children) {
        if (!(child instanceof HTMLElement) || child.getAttribute('aria-hidden') !== 'true') {
          continue;
        }
        const start = child.offsetTop;
        const end = start + child.offsetHeight;
        blank += Math.max(0, Math.min(end, bottom) - Math.max(start, top));
      }
      return blank;
    },
    fromBottom: () => {
      const element = history();
      return element.scrollHeight - element.scrollTop - element.clientHeight;
    },
    undo: () => {
      for (const [target, name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(target, name, descriptor);
        else Reflect.deleteProperty(target, name);
      }
      observers.clear();
      vi.unstubAllGlobals();
    },
  };
}
