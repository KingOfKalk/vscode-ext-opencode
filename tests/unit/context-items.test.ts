// SPEC-CHAT-09 (#168): the chips row holds each item once and at most 100.
import { describe, expect, it } from 'vitest';
import { contextKey, mergeContextItems } from '../../src/chat/contextItems';
import { type ContextItem, MAX_CONTEXT_ITEMS } from '../../src/chat/protocol';

const file = (index: number): ContextItem => ({
  kind: 'file',
  uri: `file:///work/f${String(index)}.ts`,
  label: `f${String(index)}.ts`,
});
const files = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => file(from + index));

describe('mergeContextItems', () => {
  it('adds 0, 1 and n items after those there, in order', () => {
    expect(mergeContextItems([], [])).toEqual({ items: [], dropped: 0 });
    expect(mergeContextItems([], [file(1)])).toEqual({ items: [file(1)], dropped: 0 });
    expect(mergeContextItems(files(0, 2), files(2, 18))).toEqual({
      items: files(0, 20),
      dropped: 0,
    });
  });

  it('holds each file, folder, range and agent once, whatever its label or badges', () => {
    const selection: ContextItem = {
      kind: 'selection',
      uri: 'file:///a.ts',
      label: 'a',
      start: 1,
      end: 2,
    };
    const result = mergeContextItems(
      [file(1), selection],
      [
        { kind: 'file', uri: 'file:///work/f1.ts', label: 'other', ignored: true },
        { ...selection, label: 'b' },
        { ...selection, end: 3 },
        { kind: 'folder', uri: 'file:///work/f1.ts', label: 'f1' },
        { kind: 'agent', name: 'explore', label: 'explore' },
        { kind: 'agent', name: 'explore', label: 'Explore' },
      ],
    );
    expect(result.items.map(contextKey)).toHaveLength(5);
    expect(result.dropped).toBe(0);
  });

  it('keeps 100 and counts what did not fit: 100 + 1, and 1,000 at once', () => {
    expect(mergeContextItems(files(0, MAX_CONTEXT_ITEMS), [file(1000)])).toEqual({
      items: files(0, MAX_CONTEXT_ITEMS),
      dropped: 1,
    });
    const huge = mergeContextItems([file(-1)], files(0, 1000));
    expect(huge.items).toHaveLength(MAX_CONTEXT_ITEMS);
    expect(huge.dropped).toBe(1000 - (MAX_CONTEXT_ITEMS - 1));
  });
});
