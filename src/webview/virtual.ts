// The virtualizer of the history (SPEC-CHAT-03, SPEC-API-10, ADR-3): only the messages near the
// viewport are in the DOM; the others are stood in for by two spacers of their height. Heights
// vary and grow while a message streams: each rendered message is measured, the others count
// with the average of the measured ones until they are. Scroll anchoring (the view does not move
// when content above it changes) is the history's part (history.tsx): it keeps the first visible
// message where it was. Pure logic, no DOM: tests/webview/virtual.test.ts drives it.

/** The height of a message that was never measured, before any was. */
export const DEFAULT_HEIGHT = 120;

/** The measured heights of the messages, by ID. */
export class Heights {
  private readonly measured = new Map<string, number>();
  private total = 0;

  /** Records a measured height; 0 (not laid out) is no measurement. Whether it changed. */
  set(key: string, height: number): boolean {
    if (!(height > 0)) return false;
    const before = this.measured.get(key);
    if (before === height) return false;
    this.total += height - (before ?? 0);
    this.measured.set(key, height);
    return true;
  }

  /** The measured height, else the average of those measured. */
  get(key: string): number {
    return this.measured.get(key) ?? this.estimate();
  }

  estimate(): number {
    return this.measured.size === 0 ? DEFAULT_HEIGHT : this.total / this.measured.size;
  }

  /** Forgets the messages that are gone. */
  keep(keys: ReadonlySet<string>): void {
    for (const [key, height] of this.measured) {
      if (!keys.has(key)) {
        this.total -= height;
        this.measured.delete(key);
      }
    }
  }
}

/** Which messages are rendered: `start` to `end` (exclusive), and the heights of the rest. */
export interface Range {
  start: number;
  end: number;
  /** The height of the messages before `start`. */
  before: number;
  /** The height of the messages from `end` on. */
  after: number;
}

/** Everything rendered: no layout yet (a hidden webview, the tests' jsdom) or nothing to skip. */
export const all = (count: number): Range => ({ start: 0, end: count, before: 0, after: 0 });

/**
 * The messages that overlap the viewport (`top`, `height`, in the coordinates of the list) plus
 * `overscan` pixels above and below; at least one message when there are any.
 */
export function visibleRange(
  keys: readonly string[],
  heights: Heights,
  top: number,
  height: number,
  overscan: number,
): Range {
  const from = Math.max(0, top - overscan);
  const to = top + height + overscan;
  let offset = 0;
  let start = -1;
  let end = keys.length;
  let before = 0;
  for (let index = 0; index < keys.length; index++) {
    const size = heights.get(keys[index] ?? '');
    if (start === -1 && offset + size > from) {
      start = index;
      before = offset;
    }
    if (start !== -1 && offset >= to) {
      end = index;
      break;
    }
    offset += size;
  }
  if (start === -1) {
    // Scrolled past the end (the list shrank): the last message.
    start = Math.max(0, keys.length - 1);
    before = offset - (keys.length > 0 ? heights.get(keys[start] ?? '') : 0);
  }
  end = Math.max(end, Math.min(keys.length, start + 1));
  let after = 0;
  for (let index = end; index < keys.length; index++) after += heights.get(keys[index] ?? '');
  return { start, end, before, after };
}

/** Whether two ranges render the same messages with the same spacers. */
export function sameRange(a: Range, b: Range): boolean {
  return a.start === b.start && a.end === b.end && a.before === b.before && a.after === b.after;
}

/** Where a message begins in the list, from the heights; undefined for a message not listed. */
export function offsetOf(
  keys: readonly string[],
  heights: Heights,
  key: string,
): number | undefined {
  let offset = 0;
  for (const candidate of keys) {
    if (candidate === key) return offset;
    offset += heights.get(candidate);
  }
  return undefined;
}

/** The message at `offset` in the list, from the heights, and where it begins; none for an empty list. */
export function keyAt(
  keys: readonly string[],
  heights: Heights,
  offset: number,
): { key: string; start: number } | undefined {
  let start = 0;
  for (const [index, key] of keys.entries()) {
    const size = heights.get(key);
    if (start + size > offset || index === keys.length - 1) return { key, start };
    start += size;
  }
  return undefined;
}

/** What the history renders: a spacer, messages by index and spacers between, a spacer. */
export interface Plan {
  before: number;
  items: (number | { gap: number })[];
  after: number;
}

/**
 * The messages of `range`, plus the one at `keep` (it holds the focus) where it is, with a spacer
 * between it and the range: a message with the focus is never unmounted by scrolling
 * (SPEC-PLAT-02).
 */
export function plan(range: Range, keys: readonly string[], heights: Heights, keep?: number): Plan {
  const items: Plan['items'] = [];
  for (let index = range.start; index < range.end; index++) items.push(index);
  if (keep === undefined || keep < 0 || keep >= keys.length) {
    return { before: range.before, items, after: range.after };
  }
  if (keep >= range.start && keep < range.end) {
    return { before: range.before, items, after: range.after };
  }
  const sum = (from: number, to: number) => {
    let total = 0;
    for (let index = from; index < to; index++) total += heights.get(keys[index] ?? '');
    return total;
  };
  if (keep < range.start) {
    return {
      before: sum(0, keep),
      items: [keep, { gap: sum(keep + 1, range.start) }, ...items],
      after: range.after,
    };
  }
  return {
    before: range.before,
    items: [...items, { gap: sum(range.end, keep) }, keep],
    after: sum(keep + 1, keys.length),
  };
}

/**
 * Before the viewport is known (a webview that has just loaded or was shown again): the last
 * `count` messages, where the history opens, and a spacer for the others.
 */
export function lastRange(keys: readonly string[], heights: Heights, count: number): Range {
  const start = Math.max(0, keys.length - count);
  let before = 0;
  for (let index = 0; index < start; index++) before += heights.get(keys[index] ?? '');
  return { start, end: keys.length, before, after: 0 };
}
