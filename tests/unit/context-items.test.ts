// SPEC-CHAT-09 (#168): the chips row holds each item once and at most 100.
import { describe, expect, it } from 'vitest';
import {
  contextItemOf,
  contextItemsOf,
  contextKey,
  mergeContextItems,
  sentContextItems,
  viewChipOf,
  viewChipsOf,
} from '../../src/chat/contextItems';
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

describe('the sensitive badge in contextItemOf and viewChipOf (#196)', () => {
  const env = { kind: 'file', uri: 'file:///work/.env', label: '.env' };

  it('keeps it from a saved state, and only as true', () => {
    expect(contextItemOf({ ...env, sensitive: true })).toEqual({ ...env, sensitive: true });
    expect(contextItemOf({ ...env, ignored: true, unsaved: true, sensitive: true })).toEqual({
      ...env,
      ignored: true,
      unsaved: true,
      sensitive: true,
    });
    for (const value of [false, 'true', 1, null, {}, []]) {
      expect(contextItemOf({ ...env, sensitive: value }), JSON.stringify(value)).toEqual(env);
    }
    expect(contextItemOf(env)).toEqual(env);
  });

  it('keeps it on folders and lines, and never on an agent', () => {
    expect(
      contextItemOf({ kind: 'folder', uri: 'file:///work/.ssh', label: '.ssh/', sensitive: true }),
    ).toEqual({ kind: 'folder', uri: 'file:///work/.ssh', label: '.ssh/', sensitive: true });
    expect(contextItemOf({ ...env, kind: 'selection', start: 1, end: 2, sensitive: true })).toEqual(
      { ...env, kind: 'selection', start: 1, end: 2, sensitive: true },
    );
    expect(
      contextItemOf({ kind: 'agent', name: 'build', label: 'build', sensitive: true }),
    ).toEqual({ kind: 'agent', name: 'build', label: 'build' });
  });

  it('is kept by a list of items, a send and a sent chip, and does not tell items apart', () => {
    const item = { ...env, sensitive: true };
    expect(contextItemsOf([item, file(1)])).toEqual([item, file(1)]);
    expect(sentContextItems([item])).toEqual([item]);
    expect(contextKey(item as ContextItem)).toBe(contextKey(env as ContextItem));
    expect(viewChipOf({ kind: 'file', label: '.env', sensitive: true })).toEqual({
      kind: 'file',
      label: '.env',
      sensitive: true,
    });
    expect(
      viewChipOf({ kind: 'selection', label: '.env', start: 1, end: 2, sensitive: true }),
    ).toEqual({ kind: 'selection', label: '.env', start: 1, end: 2, sensitive: true });
    expect(viewChipOf({ kind: 'file', label: '.env', sensitive: 'yes' })).toEqual({
      kind: 'file',
      label: '.env',
    });
    expect(viewChipOf({ kind: 'agent', label: 'build', sensitive: true })).toEqual({
      kind: 'agent',
      label: 'build',
    });
  });
});

describe('viewChipOf and viewChipsOf (the chips of a sent message, #195)', () => {
  it('takes a file, a folder, an agent and a line range, a copy with its known fields only', () => {
    expect(viewChipOf({ kind: 'file', label: 'a.ts', uri: 'file:///a.ts', x: 1 })).toEqual({
      kind: 'file',
      label: 'a.ts',
    });
    expect(viewChipOf({ kind: 'folder', label: 'src/' })).toEqual({
      kind: 'folder',
      label: 'src/',
    });
    expect(viewChipOf({ kind: 'agent', label: 'reviewer' })).toEqual({
      kind: 'agent',
      label: 'reviewer',
    });
    expect(viewChipOf({ kind: 'selection', label: 'a.ts', start: 3, end: 10 })).toEqual({
      kind: 'selection',
      label: 'a.ts',
      start: 3,
      end: 10,
    });
    expect(viewChipOf({ kind: 'selection', label: 'a.ts', start: 4, end: 4 })).toEqual({
      kind: 'selection',
      label: 'a.ts',
      start: 4,
      end: 4,
    });
  });

  it('drops what is no chip: a bad kind, a bad label, bad lines', () => {
    for (const value of [
      undefined,
      null,
      'a.ts',
      [],
      {},
      { kind: 'link', label: 'a' },
      { kind: 'file' },
      { kind: 'file', label: '' },
      { kind: 'file', label: 7 },
      { kind: 'file', label: 'x'.repeat(4097) },
      { kind: 'selection', label: 'a.ts' },
      { kind: 'selection', label: 'a.ts', start: 10, end: 3 },
      { kind: 'selection', label: 'a.ts', start: 0, end: 3 },
      { kind: 'selection', label: 'a.ts', start: 1.5, end: 3 },
      { kind: 'selection', label: 'a.ts', start: 1, end: Number.MAX_SAFE_INTEGER + 2 },
      { kind: 'selection', label: 'a.ts', start: '1', end: '3' },
    ]) {
      expect(viewChipOf(value)).toBeUndefined();
    }
  });

  it('takes a label of 1 and of 4,096 characters', () => {
    expect(viewChipOf({ kind: 'agent', label: 'a' })?.label).toBe('a');
    expect(viewChipOf({ kind: 'agent', label: 'x'.repeat(4096) })?.label).toHaveLength(4096);
  });

  it('keeps the chips in order, drops the ones that are none, at most 200', () => {
    expect(
      viewChipsOf([{ kind: 'file', label: 'a' }, { kind: 'nope' }, { kind: 'agent', label: 'b' }]),
    ).toEqual([
      { kind: 'file', label: 'a' },
      { kind: 'agent', label: 'b' },
    ]);
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ kind: 'file', label: `f${String(index)}` }));
    expect(viewChipsOf(many(200))).toHaveLength(200);
    expect(viewChipsOf(many(201))).toHaveLength(200);
    expect(viewChipsOf(many(1000))).toHaveLength(200);
    expect(viewChipsOf(many(1000))?.[199]?.label).toBe('f199');
  });

  it('is none for anything but a list with a chip in it', () => {
    for (const value of [undefined, null, 'a', {}, [], [{ kind: 'nope' }]]) {
      expect(viewChipsOf(value)).toBeUndefined();
    }
  });
});
