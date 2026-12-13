// SPEC-CHG-01, SPEC-CHG-02 (data), FR-CHG-01, FR-CHG-18: the review manager. Which turns it reads
// and when (a burst of steps is one read, the end of a turn one more and the whole files once),
// what it keeps (a bounded cache), what it drops (a deleted session, a committed revert), a resync,
// no snapshots, the kinds of changes and the diff answers. A real session store, a fake client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiffQuery } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { MAX_DIFF_CHARS, MAX_DIFF_LINES, MAX_VIEW_CHANGES } from '../../src/chat/protocol';
import { BeforeDocuments, beforeParts, DiffOpener } from '../../src/review/documents';
import {
  COALESCE_MS,
  cutPatch,
  DEFAULT_MAX_TEXT_SIZE_KB,
  MAX_CONCURRENT_READS,
  maxTextBytes,
  type ReviewClient,
  ReviewManager,
  RETRY_AFTER_MS,
  sideBytes,
  utf8Length,
} from '../../src/review/manager';
import { REVIEW_KEY, ReviewStates } from '../../src/review/states';
import { SessionStore, UNKNOWN_TURN } from '../../src/store/store';
import { mock, Uri } from './vscode-mock';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1_000 + counter, data, raw: {} };
};

const log = { debug: vi.fn<(m: string) => void>(), warn: vi.fn<(m: string) => void>() };

/** A git patch of a whole file: every line of `before` removed, every line of `after` added. */
function wholePatch(path: string, before: string[], after: string[]): string {
  const head = `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n`;
  const lines = [...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)];
  return `${head}@@ -1,${String(before.length)} +1,${String(after.length)} @@\n${lines.join('\n')}\n`;
}

/** A file diff as OpenCode sends it. */
function diff(path: string, extra: Partial<Record<string, unknown>> = {}): Json {
  return {
    file: path,
    status: 'modified',
    additions: 1,
    deletions: 1,
    patch: wholePatch(path, ['old'], ['new']),
    ...extra,
  };
}

/** A fake client: `diffs` answers each read; every call is recorded. */
function fakeClient(diffs: (sessionID: string, query: DiffQuery) => Json[] | Promise<Json[]>) {
  const calls: { sessionID: string; query: DiffQuery }[] = [];
  const messages = vi.fn<(sessionID: string) => Promise<Json[]>>(() => Promise.resolve([]));
  const client: ReviewClient = {
    sessionDiff: (sessionID, query) => {
      calls.push({ sessionID, query });
      return Promise.resolve(diffs(sessionID, query));
    },
    messages,
  };
  return { client, calls, messages };
}

let store: SessionStore;

function apply(...events: ApiEvent[]): void {
  for (const event of events) store.applyEvent(event);
}

const created = (id: string, extra: Json = {}) =>
  ev('session.created', { sessionID: id, location: { directory: '/work' }, ...extra });

/** A user message delivered to an idle session: a new turn. */
function startTurn(id: string, user: string, type: 'user' | 'synthetic' = 'user'): void {
  apply(
    ev('session.inbox.enqueued', {
      sessionID: id,
      inboxID: user,
      item: { type, payload: { text: 'go' }, delivery: 'steer' },
    }),
    ev('session.execution.started', { sessionID: id }),
    ev('session.inbox.delivered', { sessionID: id, inboxID: user }),
  );
}

let steps = 0;
/** A step that ended, with the files it changed (and a snapshot unless `snapshot` is false). */
function step(id: string, files: string[] | undefined, snapshot = true): void {
  steps++;
  apply(
    ev('session.step.ended', {
      sessionID: id,
      assistantMessageID: `msg_a${String(steps)}`,
      finish: 'stop',
      cost: 0,
      tokens: {},
      ...(snapshot ? { snapshot: `snap${String(steps)}` } : {}),
      ...(files ? { files } : {}),
    }),
  );
}

const endTurn = (id: string) => apply(ev('session.execution.succeeded', { sessionID: id }));

/** Lets queued promise chains run. */
const flush = () => vi.advanceTimersByTimeAsync(0);

let manager: ReviewManager | undefined;
function managerOf(
  client: ReviewClient | undefined,
  extra: Partial<ConstructorParameters<typeof ReviewManager>[0]> = {},
) {
  manager = new ReviewManager({
    store,
    client: () => client,
    log,
    maxTextBytes: () => maxTextBytes(undefined),
    ...extra,
  });
  return manager;
}

beforeEach(() => {
  vi.useFakeTimers();
  store = new SessionStore(log);
  log.debug.mockClear();
  log.warn.mockClear();
  apply(created('ses_a'));
});
afterEach(() => {
  manager?.dispose();
  manager = undefined;
  vi.useRealTimers();
});

describe('maxTextBytes: opencode.diff.maxTextSizeKB (FR-CHG-18)', () => {
  it('takes a whole number from 1 to 10,240 KB, anything else is the default of 512 KB', () => {
    expect(maxTextBytes(1)).toBe(1024);
    expect(maxTextBytes(512)).toBe(512 * 1024);
    expect(maxTextBytes(10_240)).toBe(10_240 * 1024);
    for (const bad of [undefined, null, 0, -1, 10_241, 1.5, '512', Number.NaN, Infinity]) {
      expect(maxTextBytes(bad), String(bad)).toBe(DEFAULT_MAX_TEXT_SIZE_KB * 1024);
    }
  });
});

describe('cutPatch (SPEC-CHG-03): 5,000 lines or 1 MB, "N more lines"', () => {
  it('keeps an empty patch, one line and a patch at the limits whole', () => {
    expect(cutPatch('')).toEqual({ patch: '' });
    expect(cutPatch('@@ -1 +1 @@\n')).toEqual({ patch: '@@ -1 +1 @@\n' });
    const exact = `${Array.from({ length: MAX_DIFF_LINES }, () => '+x').join('\n')}\n`;
    expect(cutPatch(exact)).toEqual({ patch: exact });
  });

  it('cuts after 5,000 lines and counts the rest (a 50,000-line patch)', () => {
    const lines = Array.from({ length: 50_000 }, (_, i) => `+line ${String(i)}`);
    const cut = cutPatch(`${lines.join('\n')}\n`);
    expect(cut.moreLines).toBe(45_000);
    expect(cut.patch.split('\n')).toHaveLength(MAX_DIFF_LINES + 1);
    expect(cut.patch.endsWith('+line 4999\n')).toBe(true);
    expect(cut.cutLine).toBeUndefined();
  });

  it('cuts at 1 MB of whole lines, and cuts a first line longer than 1 MB', () => {
    const line = `+${'a'.repeat(1000)}`;
    const many = `${Array.from({ length: 2000 }, () => line).join('\n')}\n`;
    const cut = cutPatch(many);
    expect(cut.patch.length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
    expect(cut.moreLines).toBeGreaterThan(0);
    expect(cut.patch.split('\n').every((kept) => kept === '' || kept === line)).toBe(true);

    const huge = `+${'b'.repeat(MAX_DIFF_CHARS * 2)}\n+next\n`;
    const one = cutPatch(huge);
    expect(one.cutLine).toBe(true);
    expect(one.moreLines).toBe(1);
    expect(one.patch.length).toBe(MAX_DIFF_CHARS);
  });
});

describe('sideBytes and utf8Length (FR-CHG-18: the size of a change)', () => {
  it('counts the bytes of each side of a whole-file patch, with CRLF, no newline at the end and Unicode', () => {
    expect(sideBytes(wholePatch('a', ['one', 'two'], ['one!']), 'before')).toBe(8);
    expect(sideBytes(wholePatch('a', ['one', 'two'], ['one!']), 'after')).toBe(5);
    expect(sideBytes('@@ -1 +1 @@\n-a\r\n+b\r\n', 'after')).toBe(3);
    expect(sideBytes('@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+bb\n', 'before')).toBe(1);
    expect(sideBytes('@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+bb\n', 'after')).toBe(3);
    expect(sideBytes('@@ -0,0 +1 @@\n+ä😀\n', 'after')).toBe(7);
    // No hunk: an empty file, or the placeholder of a file past the 10 MB cap.
    expect(sideBytes('Index: a\n===\n--- a\t\n+++ a\t\n', 'after')).toBe(0);
    expect(utf8Length('aä€😀')).toBe(1 + 2 + 3 + 4);
    expect(utf8Length('\ud800')).toBe(3);
  });
});

describe('ReviewManager: which turns it reads, and when (SPEC-CHG-01)', () => {
  it('reads nothing for a turn without changed files (0 files), and lists it empty', async () => {
    const { client, calls } = fakeClient(() => []);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', undefined);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 4);
    expect(calls).toEqual([]);
    expect(review.changes('ses_a', 'msg_u1')).toMatchObject({
      state: 'ready',
      changes: [],
      final: true,
    });
    expect(calls).toEqual([]);
  });

  it('an earlier turn without changes, sent since the history was read, is not running while the next runs', async () => {
    const { client, calls } = fakeClient(() => []);
    const review = managerOf(client);
    store.registerOpenSessions(() => ['ses_a']);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', undefined);
    endTurn('ses_a');
    startTurn('ses_a', 'msg_u2');
    step('ses_a', undefined);
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 4);
    expect(calls).toEqual([]);
    // Ended and empty: nothing to read, also while the next turn runs.
    expect(review.changes('ses_a', 'msg_u1')).toMatchObject({
      state: 'ready',
      changes: [],
      final: true,
    });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls).toEqual([]);
  });

  it('reads a running turn once per burst: 50 steps with files are at most 2 reads; the end reads once more and the whole files once', async () => {
    let release: (() => void) | undefined;
    const { client, calls } = fakeClient((_id, query) =>
      query.context === 3 && calls.length === 1
        ? new Promise<Json[]>((resolve) => {
            release = () => resolve([diff('a.ts')]);
          })
        : [diff('a.ts')],
    );
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    for (let i = 0; i < 25; i++) step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ sessionID: 'ses_a', query: { from: 'msg_u1', context: 3 } });
    // More steps while the first read runs: one more read after it.
    for (let i = 0; i < 25; i++) step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 4);
    expect(calls).toHaveLength(1);
    release?.();
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 4);
    expect(calls).toHaveLength(2);
    expect(review.changes('ses_a', 'msg_u1')).toMatchObject({ state: 'ready', final: false });

    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 4);
    expect(calls.slice(2).map((call) => call.query)).toEqual([
      { from: 'msg_u1', context: 3 },
      { from: 'msg_u1' },
    ]);
    expect(review.changes('ses_a', 'msg_u1')).toMatchObject({ final: true });
    // A final turn is never read again.
    review.changes('ses_a', 'msg_u1');
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 4);
    expect(calls).toHaveLength(4);
  });

  it('lists 1, 30 and 1,000 files in OpenCode path order, with their kinds, counts and sizes', async () => {
    for (const count of [1, 30, 1000]) {
      const files = Array.from({ length: count }, (_, i) => `f${String(i).padStart(4, '0')}.txt`);
      const { client } = fakeClient(() =>
        files.map((file, i) =>
          diff(file, {
            status: i % 3 === 0 ? 'added' : i % 3 === 1 ? 'deleted' : 'modified',
            patch:
              i % 3 === 0
                ? wholePatch(file, [], ['x'])
                : i % 3 === 1
                  ? wholePatch(file, ['yy'], [])
                  : wholePatch(file, ['old'], ['new']),
          }),
        ),
      );
      const review = managerOf(client);
      const user = `msg_u${String(count)}`;
      startTurn('ses_a', user);
      step('ses_a', files);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS * 2);
      const changes = review.changes('ses_a', user);
      expect(changes?.changes.map((change) => change.path)).toEqual(files);
      expect(changes?.changes[0]).toMatchObject({ kind: 'added', size: 2, binary: false });
      if (count > 1) expect(changes?.changes[1]).toMatchObject({ kind: 'deleted', size: 3 });
      const view = review.viewChanges('ses_a', user);
      expect(view?.files).toHaveLength(Math.min(count, MAX_VIEW_CHANGES));
      expect(view?.moreChanges).toBe(
        count > MAX_VIEW_CHANGES ? count - MAX_VIEW_CHANGES : undefined,
      );
      expect(view?.files[0]).toEqual({
        path: files[0],
        kind: 'added',
        added: 1,
        removed: 1,
        size: 2,
        state: 'unreviewed',
      });
      review.dispose();
    }
  });

  it('marks binary, too large and truncated changes (FR-CHG-18), and answers their diffs without a text diff', async () => {
    const big = Array.from({ length: 3 }, () => 'x'.repeat(600));
    const { client } = fakeClient((_id, query) => [
      diff('img.png', { status: 'added', additions: 0, deletions: 0, patch: '' }),
      diff('big.txt', {
        patch:
          query.context === 3
            ? wholePatch('big.txt', ['a'], ['b'])
            : wholePatch('big.txt', [], big),
      }),
      diff('late.txt', {
        additions: 2,
        patch:
          query.context === 3
            ? wholePatch('late.txt', ['a'], ['b'])
            : `Index: late.txt\n${'='.repeat(67)}\n--- late.txt\t\n+++ late.txt\t\n`,
      }),
    ]);
    const review = managerOf(client, { maxTextBytes: () => 1024 });
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['img.png', 'big.txt', 'late.txt']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 2);
    const view = review.viewChanges('ses_a', 'msg_u1');
    expect(view?.files).toEqual([
      { path: 'img.png', kind: 'added', added: 0, removed: 0, binary: true, state: 'unreviewed' },
      {
        path: 'big.txt',
        kind: 'modified',
        added: 1,
        removed: 1,
        size: 1803,
        tooLarge: true,
        state: 'unreviewed',
      },
      // Truncated: no content before the change for the native diff editor either (SPEC-CHG-04).
      {
        path: 'late.txt',
        kind: 'modified',
        added: 2,
        removed: 1,
        noBefore: true,
        state: 'unreviewed',
      },
    ]);
    expect(review.changes('ses_a', 'msg_u1')?.changes[2]).toMatchObject({ truncated: true });
    expect(await review.diff('ses_a', 'msg_u1', 'img.png', 'compact')).toEqual({
      turn: 'msg_u1',
      path: 'img.png',
      view: 'compact',
      reason: 'binary',
    });
    expect(await review.diff('ses_a', 'msg_u1', 'big.txt', 'whole')).toMatchObject({
      reason: 'tooLarge',
    });
    expect(await review.diff('ses_a', 'msg_u1', 'big.txt', 'whole')).not.toHaveProperty('patch');
    // Truncated: the whole file is past the cap, the compact patch stands in.
    expect(await review.diff('ses_a', 'msg_u1', 'late.txt', 'whole')).toEqual({
      turn: 'msg_u1',
      path: 'late.txt',
      view: 'compact',
      reason: 'truncated',
      patch: wholePatch('late.txt', ['a'], ['b']),
    });
  });

  it('answers a diff only for a change it lists: an unknown turn, path or session gets nothing', async () => {
    const { client } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 2);
    expect(review.hasChange('ses_a', 'msg_u1', 'a.ts')).toBe(true);
    for (const [session, turn, path] of [
      ['ses_a', 'msg_u1', 'b.ts'],
      ['ses_a', 'msg_u1', '../etc/passwd'],
      ['ses_a', 'msg_u9', 'a.ts'],
      ['ses_b', 'msg_u1', 'a.ts'],
    ] as const) {
      expect(review.hasChange(session, turn, path)).toBe(false);
      expect(await review.diff(session, turn, path, 'compact')).toBeUndefined();
    }
    expect(await review.diff('ses_a', 'msg_u1', 'a.ts', 'compact')).toEqual({
      turn: 'msg_u1',
      path: 'a.ts',
      view: 'compact',
      patch: wholePatch('a.ts', ['old'], ['new']),
    });
  });

  it('keeps at most 100 turns in its cache: 1,000 turns, the least recently used go and are read again when asked for', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    for (let i = 0; i < 1000; i++) {
      startTurn('ses_a', `msg_u${String(i)}`);
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    expect(review.cacheSize.turns).toBe(100);
    const reads = calls.length;
    expect(review.changes('ses_a', 'msg_u999')?.final).toBe(true);
    expect(calls).toHaveLength(reads);
    expect(review.changes('ses_a', 'msg_u0')).toMatchObject({ state: 'loading', reading: true });
    await flush();
    expect(calls.length).toBeGreaterThan(reads);
    expect(review.changes('ses_a', 'msg_u0')?.state).toBe('ready');
    expect(review.cacheSize.turns).toBe(100);
  });

  it('keeps at most its characters of patches: one turn past the bound stays, older ones go', async () => {
    const { client } = fakeClient(() => [
      diff('a.ts', { patch: `@@ -1 +1 @@\n+${'x'.repeat(1000)}\n` }),
    ]);
    const review = managerOf(client, { limits: { chars: 3000 } });
    for (const user of ['msg_u1', 'msg_u2', 'msg_u3']) {
      startTurn('ses_a', user);
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    expect(review.cacheSize.turns).toBe(1);
    expect(review.cacheSize.chars).toBeLessThanOrEqual(3000);
  });

  it('reads a running turn again after a resync, and ends it if its execution ended meanwhile', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls).toHaveLength(1);
    // The stream dropped; the turn ended while it was down.
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls.slice(1).map((call) => call.query)).toEqual([
      { from: 'msg_u1', context: 3 },
      { from: 'msg_u1' },
    ]);
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
    // A final turn stays as it is through a resync.
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    review.changes('ses_a', 'msg_u1');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls).toHaveLength(3);
  });

  it('a resync in the middle of a running turn reads it again', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: { ses_a: { type: 'running' } },
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.query).toEqual({ from: 'msg_u1', context: 3 });
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(false);
  });

  it('drops the cache of a deleted session and tells its listeners', async () => {
    const { client } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    const told = vi.fn();
    review.onDidChange(told);
    apply(ev('session.deleted', { sessionID: 'ses_a' }));
    expect(told).toHaveBeenCalledWith('ses_a', 'msg_u1');
    expect(review.cacheSize).toEqual({ turns: 0, chars: 0 });
    expect(review.changes('ses_a', 'msg_u1')).toBeUndefined();
    expect(review.hasChange('ses_a', 'msg_u1', 'a.ts')).toBe(false);
  });

  it('drops the turns a committed revert dropped (P7)', async () => {
    const { client } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    for (const user of ['msg_u1', 'msg_u2', 'msg_u3']) {
      startTurn('ses_a', user);
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    expect(review.cacheSize.turns).toBe(3);
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_u2' }));
    expect(review.hasChange('ses_a', 'msg_u1', 'a.ts')).toBe(true);
    expect(review.hasChange('ses_a', 'msg_u2', 'a.ts')).toBe(false);
    expect(review.hasChange('ses_a', 'msg_u3', 'a.ts')).toBe(false);
  });

  it('snapshots off: the diff is empty and the steps have no snapshot (F4)', async () => {
    const { client, calls } = fakeClient(() => []);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', undefined, false);
    endTurn('ses_a');
    expect(review.changes('ses_a', 'msg_u1')).toMatchObject({ state: 'snapshotsOff', changes: [] });
    expect(calls).toEqual([]);
    // A turn the index does not know, read when asked for: [] without snapshots.
    expect(review.changes('ses_a', 'msg_old')?.state).toBe('loading');
    await flush();
    expect(review.viewChanges('ses_a', 'msg_old')).toEqual({
      turn: 'msg_old',
      state: 'snapshotsOff',
      files: [],
    });
  });

  it('a turn no diff names is unavailable: a synthetic turn, an unknown or reverted message (404), an assistant message (400)', async () => {
    const { client, calls } = fakeClient((_id, query) => {
      if (query.from === 'msg_gone')
        throw new OpenCodeError(404, 'MessageNotFoundError', 'gone', {});
      throw new OpenCodeError(400, 'InvalidRequestError', 'not a user message', {});
    });
    const review = managerOf(client);
    apply(
      ev('session.inbox.enqueued', {
        sessionID: 'ses_a',
        inboxID: 'msg_syn',
        item: { type: 'synthetic', payload: { text: 'result' }, delivery: 'steer' },
      }),
      ev('session.execution.started', { sessionID: 'ses_a' }),
      ev('session.inbox.delivered', { sessionID: 'ses_a', inboxID: 'msg_syn' }),
    );
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.changes('ses_a', 'msg_syn')?.state).toBe('unavailable');
    expect(calls).toEqual([]);
    for (const turn of ['msg_gone', 'msg_assistant']) {
      review.changes('ses_a', turn);
      await flush();
      // Not final: a resync reads it again (minor 6 of review 1).
      expect(review.changes('ses_a', turn)).toMatchObject({ state: 'unavailable', final: false });
    }
  });

  it('a read that failed is tried again on the next ask after a while, and logs no path', async () => {
    let fail = true;
    const { client, calls } = fakeClient(() => {
      if (fail) throw new OpenCodeError(500, 'http.500', 'boom', {});
      return [diff('secret/path.ts')];
    });
    const review = managerOf(client);
    review.changes('ses_a', 'msg_u1');
    await flush();
    expect(review.changes('ses_a', 'msg_u1')?.state).toBe('failed');
    expect(calls).toHaveLength(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    review.changes('ses_a', 'msg_u1');
    await flush();
    expect(review.changes('ses_a', 'msg_u1')?.state).toBe('ready');
    const logged = [...log.debug.mock.calls, ...log.warn.mock.calls].flat().join('\n');
    expect(logged).not.toContain('secret');
  });

  it('names a running turn whose user message it did not see (connected in the middle) from the history', async () => {
    const { client, calls, messages } = fakeClient(() => [diff('a.ts')]);
    messages.mockResolvedValue([
      { id: 'msg_a', type: 'assistant', time: { created: 30 }, content: [] },
      { id: 'msg_steered', type: 'user', text: 'and this', time: { created: 20 } },
      { id: 'msg_first', type: 'user', text: 'go', time: { created: 10 } },
      { id: 'msg_idle', type: 'idle', time: { created: 5 } },
    ]);
    const review = managerOf(client);
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls[0]?.query).toEqual({ from: 'msg_first', context: 3 });
    expect(store.runningTurn('ses_a')?.id).toBe('msg_first');
    expect(review.changes('ses_a', 'msg_first')?.changes).toHaveLength(1);
  });

  it('reads a child session eagerly only while its chat editor is open', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    managerOf(client);
    apply(created('ses_child', { parentID: 'ses_a' }));
    startTurn('ses_child', 'msg_c1');
    step('ses_child', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls).toEqual([]);
    store.registerOpenSessions(() => ['ses_child']);
    step('ses_child', ['b.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls.map((call) => call.sessionID)).toEqual(['ses_child']);
  });

  it('shows the review states of the metadata, and tells its listeners when they change elsewhere', async () => {
    const { client } = fakeClient(() => [diff('a.ts'), diff('b.ts'), diff('c.ts')]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts', 'b.ts', 'c.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    const told = vi.fn();
    review.onDidChange(told);
    apply(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: {
          other: { kept: true },
          [REVIEW_KEY]: {
            turns: { msg_u1: { at: 1, files: { 'a.ts': 'accepted', 'b.ts': 'discarded' } } },
          },
        },
      }),
    );
    expect(told).toHaveBeenCalledWith('ses_a', 'msg_u1');
    expect(review.viewChanges('ses_a', 'msg_u1')?.files.map((file) => file.state)).toEqual([
      'accepted',
      'discarded',
      'unreviewed',
    ]);
  });

  it('pages a turn of 1,001 files by 1,000 for the changes panel, from one read (#254)', async () => {
    const files = Array.from({ length: 1001 }, (_, i) => `f${String(i).padStart(4, '0')}.txt`);
    const { client, calls } = fakeClient(() => files.map((file) => diff(file)));
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', files);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 2);
    const reads = calls.length;
    const first = review.viewChanges('ses_a', 'msg_u1', 0);
    expect(first?.files).toHaveLength(MAX_VIEW_CHANGES);
    expect(first?.files[0]?.path).toBe(files[0]);
    expect(first?.moreChanges).toBe(1);
    const second = review.viewChanges('ses_a', 'msg_u1', 1);
    expect(second?.files.map((file) => file.path)).toEqual([files[1000]]);
    expect(second?.moreChanges).toBeUndefined();
    // A page past the end lists nothing; a page that is no whole number is the first.
    expect(review.viewChanges('ses_a', 'msg_u1', 2)?.files).toEqual([]);
    for (const bad of [-1, 0.5, Number.NaN, Infinity]) {
      expect(review.viewChanges('ses_a', 'msg_u1', bad)?.files[0]?.path, String(bad)).toBe(
        files[0],
      );
    }
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 2);
    expect(calls).toHaveLength(reads);
  });

  it('gives the paths of a turn only from the cache, and counts its reviewed ones, reading nothing (#254)', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts'), diff('b.ts'), diff('c.ts')]);
    const review = managerOf(client);
    // Not read yet: no paths, nothing read.
    expect(review.cachedPaths('ses_a', 'msg_u0')).toBeUndefined();
    expect(review.reviewedOf('ses_a', 'msg_u0', [])).toBe(0);
    expect(calls).toEqual([]);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts', 'b.ts', 'c.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    const reads = calls.length;
    expect(review.cachedPaths('ses_a', 'msg_u1')).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(review.reviewedOf('ses_a', 'msg_u1', ['a.ts', 'b.ts', 'c.ts'])).toBe(0);
    apply(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: {
          [REVIEW_KEY]: {
            turns: { msg_u1: { at: 1, files: { 'a.ts': 'accepted', 'b.ts': 'discarded' } } },
          },
        },
      }),
    );
    expect(review.reviewedOf('ses_a', 'msg_u1', ['a.ts', 'b.ts', 'c.ts'])).toBe(2);
    expect(review.reviewedOf('ses_a', 'msg_u1', ['c.ts'])).toBe(0);
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 2);
    expect(calls).toHaveLength(reads);
    review.dispose();
    expect(review.cachedPaths('ses_a', 'msg_u1')).toBeUndefined();
    expect(review.reviewedOf('ses_a', 'msg_u1', ['a.ts'])).toBe(0);
  });

  it('writes review states only for changes it lists', async () => {
    const { client } = fakeClient(() => [diff('a.ts')]);
    const set = vi.fn<ReviewStates['set']>(() => Promise.resolve());
    const review = managerOf(client, { states: { set } });
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await review.setStates('ses_a', 'msg_u1', new Map([['b.ts', 'accepted']]));
    expect(set).not.toHaveBeenCalled();
    await review.setStates(
      'ses_a',
      'msg_u1',
      new Map([
        ['a.ts', 'accepted'],
        ['b.ts', 'accepted'],
      ]),
    );
    expect(set).toHaveBeenCalledWith(
      'ses_a',
      'msg_u1',
      expect.any(Number),
      new Map([['a.ts', 'accepted']]),
    );
  });

  it('reads nothing without a client, and reads after the next resync', async () => {
    const link: { client?: ReviewClient } = {};
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const review = new ReviewManager({
      store,
      client: () => link.client,
      log,
      maxTextBytes: () => 1024,
    });
    manager = review;
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.changes('ses_a', 'msg_u1')?.state).toBe('loading');
    link.client = client;
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    review.changes('ses_a', 'msg_u1');
    await flush();
    expect(calls.length).toBeGreaterThan(0);
    expect(review.changes('ses_a', 'msg_u1')?.state).toBe('ready');
  });
});

describe('review 1 of the review manager', () => {
  const snapshot = (active: Json = {}) =>
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active,
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });

  it('B1: Stop after a write lists the files: a failed step names them, and the ended turn is read', async () => {
    const files = ['a.ts', 'b.ts', 'c.ts'];
    const { client, calls } = fakeClient(() => files.map((file) => diff(file)));
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    apply(
      ev('session.step.failed', {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_a_stop',
        error: { type: 'aborted', message: 'Stopped' },
        snapshot: 'snap',
        files,
      }),
      ev('session.execution.interrupted', { sessionID: 'ses_a' }),
    );
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls.length).toBeGreaterThan(0);
    expect(review.changes('ses_a', 'msg_u1')?.changes.map((change) => change.path)).toEqual(files);
  });

  it('M1, M2: a commit older than the index drops the indexed turns and the turns read from the history', async () => {
    const { client } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    // A turn read when asked for (not in the index), and one in the index.
    review.changes('ses_a', 'msg_004');
    await flush();
    startTurn('ses_a', 'msg_006');
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.cacheSize.turns).toBe(2);
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_002' }));
    expect(review.cacheSize.turns).toBe(0);
    expect(store.reviewTurns('ses_a')).toEqual([]);
    expect(review.hasChange('ses_a', 'msg_006', 'a.ts')).toBe(false);
    expect(review.hasChange('ses_a', 'msg_004', 'a.ts')).toBe(false);
  });

  it('M3: a commit at a step of a final turn reads that turn again', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    step('ses_a', ['b.ts']);
    const boundary = `msg_a${String(steps)}`;
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
    const before = calls.length;
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: boundary }));
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(false);
    await flush();
    expect(calls.slice(before).map((call) => call.query)).toEqual([
      { from: 'msg_u1', context: 3 },
      { from: 'msg_u1' },
    ]);
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
  });

  it('M4: an unnamed turn after an ended one starts fresh, and is named also for a session read only when asked', async () => {
    const { client, messages } = fakeClient(() => [diff('new.ts')]);
    managerOf(client);
    apply(created('ses_child', { parentID: 'ses_a' }));
    apply(ev('session.execution.started', { sessionID: 'ses_child' }));
    step('ses_child', ['old.ts']);
    endTurn('ses_child');
    messages.mockResolvedValue([
      { id: 'msg_c2', type: 'user', text: 'go', time: { created: 20 } },
      { id: 'msg_idle', type: 'idle', time: { created: 10 } },
    ]);
    apply(ev('session.execution.started', { sessionID: 'ses_child' }));
    step('ses_child', ['new.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(store.reviewTurn('ses_child', 'msg_c2')).toMatchObject({
      open: true,
      paths: new Set(['new.ts']),
    });
  });

  it('M5: a resync while the session works keeps the next turn out of the old one, and reads the old one once it ended', async () => {
    const { client, calls, messages } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    snapshot({ ses_a: { type: 'running' } });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    // Still the newest turn of a working session: not read as ended.
    expect(calls.map((call) => call.query)).toEqual([
      { from: 'msg_u1', context: 3 },
      { from: 'msg_u1', context: 3 },
    ]);
    // Another turn began while the stream was down.
    messages.mockResolvedValue([
      { id: 'msg_u2', type: 'user', text: 'next', time: { created: 30 } },
      { id: 'msg_idle', type: 'idle', time: { created: 20 } },
      { id: 'msg_u1', type: 'user', text: 'go', time: { created: 10 } },
    ]);
    step('ses_a', ['b.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(store.reviewTurn('ses_a', 'msg_u1')?.paths).toEqual(new Set(['a.ts']));
    expect(store.runningTurn('ses_a')?.id).toBe('msg_u2');
    expect(review.changes('ses_a', 'msg_u2')).toBeDefined();
  });

  it('M5: a turn closed by a resync is read whole once the session is idle', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    snapshot({ ses_a: { type: 'running' } });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    endTurn('ses_a');
    await flush();
    expect(calls.at(-1)?.query).toEqual({ from: 'msg_u1' });
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
  });

  it('MJ1 (review 2 of #373): a whole diff read while the turn ran never feeds the content proof; a failed read at its end gives none', async () => {
    let fail = false;
    let line = 'mid';
    const { client } = fakeClient(() => {
      if (fail) throw new OpenCodeError(500, 'http.500', 'boom', {});
      return [diff('a.ts', { additions: line === 'mid' ? 1 : 2 })];
    });
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    // The whole view of the running turn (after an Accept); a foreign write follows.
    expect((await review.diff('ses_a', 'msg_u1', 'a.ts', 'whole'))?.view).toBe('whole');
    expect(review.cachedWhole('ses_a', 'msg_u1')).toBeUndefined();
    line = 'foreign';
    // The read at the turn's end fails.
    fail = true;
    endTurn('ses_a');
    await flush();
    expect(review.cachedWhole('ses_a', 'msg_u1')).toBeUndefined();
    expect(await review.wholeFiles('ses_a', 'msg_u1')).toBeUndefined();
    // Once a read at the end works, the final diff (with the foreign write) is the one given.
    fail = false;
    expect((await review.wholeFiles('ses_a', 'msg_u1'))?.get('a.ts')?.additions).toBe(2);
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
  });

  it('MJ1 (review 3 of #373): a whole read of the running turn that answers after the final read never replaces it', async () => {
    let version = 1;
    let hold = false;
    let release: (() => void) | undefined;
    const { client } = fakeClient((_id, query) => {
      if (hold && query.context === undefined) {
        hold = false;
        // The answer as it was when the request went (before the foreign write).
        const old = [diff('a.ts', { additions: version })];
        return new Promise<Json[]>((resolve) => {
          release = () => resolve(old);
        });
      }
      return [diff('a.ts', { additions: version })];
    });
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    // The whole view while the turn runs: its answer is held back.
    hold = true;
    const view = review.diff('ses_a', 'msg_u1', 'a.ts', 'whole');
    await flush();
    expect(release).toBeDefined();
    // A foreign write, then the turn ends and its final read finishes.
    version = 2;
    endTurn('ses_a');
    await flush();
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
    expect(review.cachedWhole('ses_a', 'msg_u1')?.get('a.ts')?.additions).toBe(2);
    // The old answer comes now.
    release?.();
    await view;
    await flush();
    expect(review.cachedWhole('ses_a', 'msg_u1')?.get('a.ts')?.additions).toBe(2);
    expect((await review.wholeFiles('ses_a', 'msg_u1'))?.get('a.ts')?.additions).toBe(2);
  });

  it('m-a (review 3 of #373): a turn that runs again under its ID gives no whole diff until its new end, then the new one', async () => {
    let version = 1;
    const { client } = fakeClient(() => [diff('a.ts', { additions: version })]);
    const review = managerOf(client);
    // A child session no chat editor holds: the manager reads it only when asked.
    apply(created('ses_child', { parentID: 'ses_a' }));
    startTurn('ses_child', 'msg_c1');
    step('ses_child', ['a.ts']);
    endTurn('ses_child');
    await flush();
    expect((await review.wholeFiles('ses_child', 'msg_c1'))?.get('a.ts')?.additions).toBe(1);
    // The same turn runs again (a replayed delivery) and writes the file once more.
    startTurn('ses_child', 'msg_c1');
    version = 2;
    step('ses_child', ['a.ts']);
    await flush();
    expect(review.cachedWhole('ses_child', 'msg_c1')).toBeUndefined();
    endTurn('ses_child');
    await flush();
    expect((await review.wholeFiles('ses_child', 'msg_c1'))?.get('a.ts')?.additions).toBe(2);
    expect(review.cachedWhole('ses_child', 'msg_c1')?.get('a.ts')?.additions).toBe(2);
  });

  it('M6: the whole files of a running turn go when a newer compact read comes', async () => {
    let added = 1;
    const { client } = fakeClient(() => [diff('a.ts', { additions: added })]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await review.diff('ses_a', 'msg_u1', 'a.ts', 'whole');
    added = 5;
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.changes('ses_a', 'msg_u1')?.changes[0]?.added).toBe(5);
  });

  it.each([1, 20, 1000])(
    'M7: %i whole views of a running turn at once are one read',
    async (count) => {
      const { client, calls } = fakeClient(() => [diff('a.ts')]);
      const review = managerOf(client);
      startTurn('ses_a', 'msg_u1');
      step('ses_a', ['a.ts']);
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      const before = calls.length;
      const answers = await Promise.all(
        Array.from({ length: count }, () => review.diff('ses_a', 'msg_u1', 'a.ts', 'whole')),
      );
      expect(calls.length - before).toBe(1);
      expect(answers.every((answer) => answer?.patch !== undefined)).toBe(true);
    },
  );

  it('M8: an evicted turn still takes review states and diff queries: it is read again first', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const set = vi.fn<ReviewStates['set']>(() => Promise.resolve());
    const review = managerOf(client, { states: { set }, limits: { turns: 1 } });
    for (const user of ['msg_u1', 'msg_u2']) {
      startTurn('ses_a', user);
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    expect(review.cacheSize.turns).toBe(1);
    expect(review.hasChange('ses_a', 'msg_u1', 'a.ts')).toBe(true);
    const before = calls.length;
    await review.setStates('ses_a', 'msg_u1', new Map([['a.ts', 'accepted']]));
    expect(calls.length).toBeGreaterThan(before);
    expect(set).toHaveBeenCalledWith(
      'ses_a',
      'msg_u1',
      expect.any(Number),
      new Map([['a.ts', 'accepted']]),
    );
    expect((await review.diff('ses_a', 'msg_u2', 'a.ts', 'compact'))?.patch).toContain('+new');
  });

  it('M8: review states of a turn still loading wait for its list; a turn that cannot be read rejects', async () => {
    let fail = false;
    const { client } = fakeClient(() => {
      if (fail) throw new OpenCodeError(500, 'http.500', 'boom', {});
      return [diff('a.ts')];
    });
    const set = vi.fn<ReviewStates['set']>(() => Promise.resolve());
    const review = managerOf(client, { states: { set } });
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    expect(review.changes('ses_a', 'msg_u1')?.state).toBe('loading');
    await review.setStates('ses_a', 'msg_u1', new Map([['a.ts', 'discarded']]));
    expect(set).toHaveBeenCalledTimes(1);
    endTurn('ses_a');
    await flush();
    fail = true;
    startTurn('ses_a', 'msg_u2');
    await expect(
      review.setStates('ses_a', 'msg_u2', new Map([['a.ts', 'accepted']])),
    ).rejects.toThrow('could not be read');
    expect(review.hasChange('ses_a', 'msg_unknown', 'a.ts')).toBe(false);
  });

  it('M10: a binary file past the 10 MB cap is binary, not a 0-byte text file', async () => {
    const placeholder = `Index: big.png\n${'='.repeat(67)}\n--- big.png\t\n+++ big.png\t\n`;
    const { client } = fakeClient((_id, query) => [
      query.context === undefined
        ? { file: 'big.png', status: 'added', additions: 0, deletions: 0, patch: placeholder }
        : { file: 'big.png', status: 'added', additions: 0, deletions: 0, patch: '' },
    ]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['big.png']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.viewChanges('ses_a', 'msg_u1')?.files).toEqual([
      { path: 'big.png', kind: 'added', added: 0, removed: 0, binary: true, state: 'unreviewed' },
    ]);
    expect((await review.diff('ses_a', 'msg_u1', 'big.png', 'whole'))?.reason).toBe('binary');
  });

  it('M10: a text file past the cap is truncated by the compact hunk, also with 0/0 counts in the placeholder', async () => {
    const placeholder = `Index: big.txt\n${'='.repeat(67)}\n--- big.txt\t\n+++ big.txt\t\n`;
    const { client } = fakeClient((_id, query) => [
      query.context === undefined
        ? { file: 'big.txt', status: 'modified', additions: 0, deletions: 0, patch: placeholder }
        : diff('big.txt'),
    ]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['big.txt']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.changes('ses_a', 'msg_u1')?.changes[0]).toMatchObject({
      truncated: true,
      binary: false,
      added: 1,
      removed: 1,
    });
    expect(review.changes('ses_a', 'msg_u1')?.changes[0]?.size).toBeUndefined();
  });

  it.each([0, 1, 1000])(
    'M11: the list of %i changes is built once per read, not per call',
    async (count) => {
      const { client } = fakeClient(() =>
        Array.from({ length: count }, (_, i) => diff(`f${String(i)}.ts`)),
      );
      const review = managerOf(client);
      review.changes('ses_a', 'msg_u1');
      await flush();
      const first = review.changes('ses_a', 'msg_u1')?.changes;
      expect(first).toHaveLength(count);
      expect(review.changes('ses_a', 'msg_u1')?.changes).toBe(first);
      review.hasChange('ses_a', 'msg_u1', 'f0.ts');
      expect(review.changes('ses_a', 'msg_u1')?.changes).toBe(first);
    },
  );

  it('minor 6: a whole read that is 404 keeps the compact list; an ask after a while reads again', async () => {
    let whole404 = true;
    const { client } = fakeClient((_id, query) => {
      if (query.context === undefined && whole404) {
        throw new OpenCodeError(404, 'MessageNotFoundError', 'gone', {});
      }
      return [diff('a.ts')];
    });
    const review = managerOf(client);
    review.changes('ses_a', 'msg_u1');
    await flush();
    expect(review.changes('ses_a', 'msg_u1')).toMatchObject({ state: 'ready', final: false });
    expect(review.changes('ses_a', 'msg_u1')?.changes).toHaveLength(1);
    whole404 = false;
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    review.changes('ses_a', 'msg_u1');
    await flush();
    expect(review.changes('ses_a', 'msg_u1')).toMatchObject({ state: 'ready', final: true });
  });

  it('minor 7: dispose and a drop abort the reads on their way, and log nothing', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const client: ReviewClient = {
      sessionDiff: (_id, _query, signal) => {
        signals.push(signal);
        return new Promise<Json[]>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new OpenCodeError(0, 'AbortError', 'aborted', {}));
          });
        });
      },
      messages: () => Promise.resolve([]),
    };
    const review = managerOf(client);
    apply(created('ses_b'));
    review.changes('ses_a', 'msg_u1');
    review.changes('ses_b', 'msg_b1');
    apply(ev('session.deleted', { sessionID: 'ses_b' }));
    expect(signals[1]?.aborted).toBe(true);
    expect(signals[0]?.aborted).toBe(false);
    review.dispose();
    expect(signals[0]?.aborted).toBe(true);
    await flush();
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('#381: a read that a re-run, a revert or the idle made stale never marks a turn final', () => {
  /**
   * A client that answers with `a.ts` at `state.version` as it is when the request goes; while
   * `state.holds` of a kind is above 0, a request of that kind waits until `release` answers it.
   */
  function heldClient() {
    const state = { version: 1, holds: { compact: 0, whole: 0 } };
    const held: { answer: Json[]; resolve: (answer: Json[]) => void }[] = [];
    const { client, calls } = fakeClient((_id, query) => {
      const answer = [diff('a.ts', { additions: state.version })];
      const kind = query.context === undefined ? 'whole' : 'compact';
      if (state.holds[kind] > 0) {
        state.holds[kind]--;
        return new Promise<Json[]>((resolve) => held.push({ answer, resolve }));
      }
      return answer;
    });
    const release = () => {
      const next = held.shift();
      next?.resolve(next.answer);
    };
    return { client, calls, state, held, release };
  }
  const wholeReads = (calls: readonly { query: DiffQuery }[]) =>
    calls.filter((call) => call.query.context === undefined).length;

  /** A child session no chat editor holds (read only when asked) with an ended turn that wrote a.ts. */
  function endedChildTurn(): void {
    apply(created('ses_child', { parentID: 'ses_a' }));
    startTurn('ses_child', 'msg_c1');
    step('ses_child', ['a.ts']);
    endTurn('ses_child');
  }
  /** The same turn runs again under its ID (a replayed delivery) and writes a.ts once more. */
  function rerun(state: { version: number }, end = true): void {
    startTurn('ses_child', 'msg_c1');
    state.version = 2;
    step('ses_child', ['a.ts']);
    if (end) endTurn('ses_child');
  }

  it.each([
    { name: 'no ask', between: false },
    { name: 'a changes() call', between: true },
  ])(
    'MJ-a: a view’s whole read that answers after a re-run ended gives no whole diff; the next read gives the new one ($name in between)',
    async ({ between }) => {
      const { client, state, held, release } = heldClient();
      const review = managerOf(client);
      endedChildTurn();
      // The parent's task results ask for the turn: its whole answer waits.
      state.holds.whole = 1;
      review.changes('ses_child', 'msg_c1');
      await flush();
      expect(held).toHaveLength(1);
      // The turn runs again and writes a.ts once more; then the old answer comes.
      rerun(state);
      await flush();
      release();
      await flush();
      expect(review.cachedWhole('ses_child', 'msg_c1')).toBeUndefined();
      if (between) {
        review.changes('ses_child', 'msg_c1');
        await flush();
      }
      expect((await review.wholeFiles('ses_child', 'msg_c1'))?.get('a.ts')?.additions).toBe(2);
      expect(review.cachedWhole('ses_child', 'msg_c1')?.get('a.ts')?.additions).toBe(2);
    },
  );

  it('the judge’s own read, in flight across a re-run, is read again: wholeFiles gives the new diff (m-t a)', async () => {
    const { client, calls, state, held, release } = heldClient();
    const review = managerOf(client);
    endedChildTurn();
    state.holds.whole = 1;
    const judged = review.wholeFiles('ses_child', 'msg_c1');
    await flush();
    expect(held).toHaveLength(1);
    rerun(state);
    await flush();
    release();
    expect((await judged)?.get('a.ts')?.additions).toBe(2);
    expect(wholeReads(calls)).toBe(2);
  });

  it('a read whose list answers while the turn runs again sends no whole read until the new end', async () => {
    const { client, calls, state, held, release } = heldClient();
    const review = managerOf(client);
    endedChildTurn();
    state.holds.compact = 1;
    review.changes('ses_child', 'msg_c1');
    await flush();
    expect(held).toHaveLength(1);
    rerun(state, false);
    release();
    await flush();
    expect(wholeReads(calls)).toBe(0);
    expect(review.cachedWhole('ses_child', 'msg_c1')).toBeUndefined();
    endTurn('ses_child');
    await flush();
    expect((await review.wholeFiles('ses_child', 'msg_c1'))?.get('a.ts')?.additions).toBe(2);
    expect(wholeReads(calls)).toBe(1);
  });

  it('a revert committed inside the turn while its whole read is in flight: no whole diff from before the revert', async () => {
    const { client, state, held, release } = heldClient();
    const review = managerOf(client);
    apply(created('ses_child', { parentID: 'ses_a' }));
    startTurn('ses_child', 'msg_c1');
    step('ses_child', ['a.ts']);
    step('ses_child', ['b.ts']);
    const boundary = `msg_a${String(steps)}`;
    endTurn('ses_child');
    state.holds.whole = 1;
    review.changes('ses_child', 'msg_c1');
    await flush();
    expect(held).toHaveLength(1);
    // The revert changes the turn's diff; the answer on its way is from before it.
    state.version = 2;
    apply(ev('session.revert.committed', { sessionID: 'ses_child', to: boundary }));
    release();
    await flush();
    expect(review.cachedWhole('ses_child', 'msg_c1')).toBeUndefined();
    expect((await review.wholeFiles('ses_child', 'msg_c1'))?.get('a.ts')?.additions).toBe(2);
  });

  it('a whole read of the running turn that answers between the final read’s list and its whole files is replaced by them (m-t c)', async () => {
    const { client, calls, state, held, release } = heldClient();
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    // The whole view while the turn runs, and the final read's whole files, both wait.
    state.holds.whole = 2;
    const view = review.diff('ses_a', 'msg_u1', 'a.ts', 'whole');
    await flush();
    expect(held).toHaveLength(1);
    state.version = 2;
    endTurn('ses_a');
    await flush();
    expect(held).toHaveLength(2);
    const judged = review.wholeFiles('ses_a', 'msg_u1');
    // The view's answer (version 1) comes first: stored for the view, not final.
    release();
    await view;
    await flush();
    expect(review.cachedWhole('ses_a', 'msg_u1')).toBeUndefined();
    // The final read's whole files come.
    release();
    expect((await judged)?.get('a.ts')?.additions).toBe(2);
    expect(review.cachedWhole('ses_a', 'msg_u1')?.get('a.ts')?.additions).toBe(2);
    expect(wholeReads(calls)).toBe(2);
  });

  it.each([0, 1, 2, 50])(
    '%i wholeFiles calls at once on one ended turn: one whole read, the same map for all (m-t d)',
    async (count) => {
      const { client, calls } = fakeClient(() => [diff('a.ts', { additions: 2 })]);
      const review = managerOf(client);
      endedChildTurn();
      const results = await Promise.all(
        Array.from({ length: count }, () => review.wholeFiles('ses_child', 'msg_c1')),
      );
      expect(results).toHaveLength(count);
      expect(wholeReads(calls)).toBe(count === 0 ? 0 : 1);
      // One list read, and one more for a call that came while the first ran.
      expect(calls.length).toBeLessThanOrEqual(count === 0 ? 0 : 3);
      for (const result of results) {
        expect(result).toBe(results[0]);
        expect(result?.get('a.ts')?.additions).toBe(2);
      }
    },
  );

  it('N1: a final turn that runs again gives no whole diff before its first read of the new run', async () => {
    const { client, state } = heldClient();
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.cachedWhole('ses_a', 'msg_u1')?.get('a.ts')?.additions).toBe(1);
    // A root session: the manager reads the new run itself, after `COALESCE_MS`.
    startTurn('ses_a', 'msg_u1');
    state.version = 2;
    expect(review.cachedWhole('ses_a', 'msg_u1')).toBeUndefined();
    expect(await review.wholeFiles('ses_a', 'msg_u1')).toBeUndefined();
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.cachedWhole('ses_a', 'msg_u1')?.get('a.ts')?.additions).toBe(2);
  });

  it('N2: without a client a final turn keeps its whole diff, and one not read yet sends no rounds of reads; after the reconnect it is read', async () => {
    const link: { client?: ReviewClient } = {};
    const asked = vi.fn(() => link.client);
    const { client, calls } = fakeClient(() => [diff('a.ts', { additions: 2 })]);
    const review = managerOf(undefined, { client: asked });
    // A final turn of the root.
    link.client = client;
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    link.client = undefined;
    expect((await review.wholeFiles('ses_a', 'msg_u1'))?.get('a.ts')?.additions).toBe(2);
    // A turn not read yet: one try (its list), then nothing.
    endedChildTurn();
    asked.mockClear();
    expect(await review.wholeFiles('ses_child', 'msg_c1')).toBeUndefined();
    expect(asked).toHaveBeenCalledTimes(2);
    const before = calls.length;
    link.client = client;
    expect((await review.wholeFiles('ses_child', 'msg_c1'))?.get('a.ts')?.additions).toBe(2);
    expect(calls.length - before).toBe(2);
  });

  it('N3: a turn no diff names (404) sends no whole read on any patches or wholeChanges call, and is not final', async () => {
    const { client, calls } = fakeClient(() => {
      throw new OpenCodeError(404, 'MessageNotFoundError', 'gone', {});
    });
    const review = managerOf(client);
    review.changes('ses_a', 'msg_gone');
    await flush();
    expect(calls).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      expect(await review.patches('ses_a', 'msg_gone', 'a.ts')).toBeUndefined();
      expect(await review.wholeChanges('ses_a', 'msg_gone')).toEqual([]);
    }
    expect(calls).toHaveLength(1);
    expect(review.changes('ses_a', 'msg_gone')).toMatchObject({
      state: 'unavailable',
      final: false,
    });
  });
});

describe('cutPatch, review 1 (minor 1)', () => {
  it('cuts a single line over 1 MiB, within the budget with its newline', () => {
    const one = cutPatch(`+${'b'.repeat(MAX_DIFF_CHARS * 2)}`);
    expect(one.cutLine).toBe(true);
    expect(one.patch.length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
    expect(one.moreLines).toBeUndefined();
  });

  it.each(['+', '++'])('never splits a surrogate pair (prefix %s)', (prefix) => {
    const one = cutPatch(`${prefix}${'😀'.repeat(MAX_DIFF_CHARS)}`);
    const last = one.patch.charCodeAt(one.patch.length - 2);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    expect(one.patch.length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
  });

  it('a patch of exactly the budget is whole; one character more is cut', () => {
    const exact = `+${'c'.repeat(MAX_DIFF_CHARS - 2)}\n`;
    expect(cutPatch(exact)).toEqual({ patch: exact });
    const over = cutPatch(`+${'c'.repeat(MAX_DIFF_CHARS - 1)}\n`);
    expect(over.cutLine).toBe(true);
    expect(over.patch.length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
  });
});

describe('verification 2 of the review manager', () => {
  const resyncWorking = (id = 'ses_a') =>
    store.applySnapshot({
      sessions: [{ id, time: { created: 1 } }],
      active: { [id]: { type: 'running' } },
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  const user = (id: string, created: number) => ({
    id,
    type: 'user',
    text: 'go',
    time: { created },
  });
  const idle = (id: string, created: number) => ({ id, type: 'idle', time: { created } });
  const assistant = (id: string, created: number) => ({
    id,
    type: 'assistant',
    time: { created },
    content: [],
  });
  const paths = (sessionID: string, turn: string) =>
    manager?.changes(sessionID, turn)?.changes.map((change) => change.path);

  /** A client that counts the reads at once: each answers after a microtask. */
  function countingClient(answer: () => Json[] = () => [diff('a.ts')]) {
    const seen = { reads: 0, inFlight: 0, peak: 0 };
    const client: ReviewClient = {
      sessionDiff: async () => {
        seen.reads++;
        seen.inFlight++;
        seen.peak = Math.max(seen.peak, seen.inFlight);
        await Promise.resolve();
        seen.inFlight--;
        return answer();
      },
      messages: () => Promise.resolve([]),
    };
    return { client, seen };
  }

  it('N1: a turn a resync closed, whose next step went to an unnamed turn that ended at once, is read whole at idle', async () => {
    let files = ['a.ts'];
    const { client, calls, messages } = fakeClient(() => files.map((file) => diff(file)));
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    resyncWorking();
    await flush();
    messages.mockResolvedValue([idle('msg_i', 20), user('msg_u1', 10)]);
    files = ['a.ts', 'b.ts'];
    step('ses_a', ['b.ts']);
    // The execution ends within `COALESCE_MS`: the unnamed turn is never named.
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(5 * COALESCE_MS);
    expect(calls.at(-1)?.query).toEqual({ from: 'msg_u1' });
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
    expect(paths('ses_a', 'msg_u1')).toEqual(['a.ts', 'b.ts']);
  });

  it('N1: a turn whose user message is not on the latest history page is read whole at idle; naming is tried once per RETRY_AFTER_MS', async () => {
    let files = ['a.ts'];
    const { client, messages } = fakeClient(() => files.map((file) => diff(file)));
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    resyncWorking();
    await flush();
    // The latest page: 50 assistant messages; the user message is on an older page.
    messages.mockResolvedValue(
      Array.from({ length: 50 }, (_, i) => ({
        id: `msg_x${String(100 + i)}`,
        type: 'assistant',
        time: { created: 100 + i },
      })).reverse(),
    );
    files = ['a.ts', 'b.ts'];
    // 40 steps, one per COALESCE_MS: 10 s.
    for (let i = 0; i < 40; i++) {
      step('ses_a', [`f${String(i)}.ts`]);
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    expect(messages.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(messages.mock.calls.length).toBeLessThanOrEqual(3);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(5 * COALESCE_MS);
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
    expect(paths('ses_a', 'msg_u1')).toEqual(['a.ts', 'b.ts']);
  });

  it('N1: at idle only the turns that are not final are read again: 0 reads for final ones', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    for (const id of ['msg_u1', 'msg_u2', 'msg_u3']) {
      startTurn('ses_a', id);
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      expect(review.changes('ses_a', id)?.final).toBe(true);
    }
    const before = calls.length;
    startTurn('ses_a', 'msg_u4');
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls.length).toBe(before);
  });

  it('N4: two resyncs while the session works before naming keep every path of the turn', async () => {
    const { client, messages } = fakeClient(() => [diff('a.ts')]);
    managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    resyncWorking();
    step('ses_a', ['b.ts']);
    const stepB = `msg_a${String(steps)}`;
    resyncWorking();
    step('ses_a', ['c.ts']);
    const stepC = `msg_a${String(steps)}`;
    // The latest page holds the turn's steps: the stretch the second resync set apart is merged
    // by its step (X3 of #228), not by being the newest.
    messages.mockResolvedValue([assistant(stepC, 40), assistant(stepB, 30), user('msg_u1', 10)]);
    await vi.advanceTimersByTimeAsync(4 * COALESCE_MS);
    expect([...(store.reviewTurn('ses_a', 'msg_u1')?.paths ?? [])].sort()).toEqual([
      'a.ts',
      'b.ts',
      'c.ts',
    ]);
  });

  it.each([0, 1, 20])(
    'N2: a whole read that keeps failing (404) with a view that asks on every change: 2 reads, %i asks later none until RETRY_AFTER_MS',
    async (asks) => {
      const { client, calls } = fakeClient((_id, query) => {
        if (query.context === undefined) throw new OpenCodeError(404, 'NotFound', 'gone', {});
        return [diff('a.ts')];
      });
      const review = managerOf(client);
      review.onDidChange((sessionID, turn) => {
        review.changes(sessionID, turn);
      });
      review.changes('ses_a', 'msg_u1');
      for (let i = 0; i < 20; i++) await flush();
      expect(calls).toHaveLength(2);
      for (let i = 0; i < asks; i++) {
        review.changes('ses_a', 'msg_u1');
        await flush();
      }
      expect(calls).toHaveLength(2);
      expect(review.changes('ses_a', 'msg_u1')).toMatchObject({ state: 'ready', final: false });
      await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
      review.changes('ses_a', 'msg_u1');
      for (let i = 0; i < 20; i++) await flush();
      expect(calls).toHaveLength(4);
      expect(log.warn).not.toHaveBeenCalled();
    },
  );

  it('P1: a whole read that fails (500) after a good compact one: the list stays, the whole view says failed', async () => {
    let fail = true;
    const { client } = fakeClient((_id, query) => {
      if (query.context === undefined && fail) throw new OpenCodeError(500, 'boom', 'x', {});
      return [diff('a.ts')];
    });
    const review = managerOf(client);
    review.changes('ses_a', 'msg_u1');
    await flush();
    expect(review.changes('ses_a', 'msg_u1')).toMatchObject({ state: 'ready', final: false });
    expect(paths('ses_a', 'msg_u1')).toEqual(['a.ts']);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(await review.diff('ses_a', 'msg_u1', 'a.ts', 'whole')).toEqual({
      turn: 'msg_u1',
      path: 'a.ts',
      view: 'whole',
      reason: 'failed',
    });
    expect((await review.diff('ses_a', 'msg_u1', 'a.ts', 'compact'))?.patch).toContain('+new');
    fail = false;
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    const whole = await review.diff('ses_a', 'msg_u1', 'a.ts', 'whole');
    expect(whole).toMatchObject({ view: 'whole' });
    expect(whole?.reason).toBeUndefined();
  });

  it('P2: a turn of a session read only when asked, asked while it runs, is read again after later steps and whole after its end', async () => {
    let files = ['a.ts'];
    const { client, calls } = fakeClient(() => files.map((file) => diff(file)));
    const review = managerOf(client);
    apply(created('ses_c', { parentID: 'ses_a' }));
    startTurn('ses_c', 'msg_c1');
    step('ses_c', ['a.ts']);
    review.changes('ses_c', 'msg_c1');
    await flush();
    expect(paths('ses_c', 'msg_c1')).toEqual(['a.ts']);
    files = ['a.ts', 'b.ts'];
    step('ses_c', ['b.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    // Not read by itself: only on the next ask.
    expect(calls).toHaveLength(1);
    review.changes('ses_c', 'msg_c1');
    await flush();
    expect(paths('ses_c', 'msg_c1')).toEqual(['a.ts', 'b.ts']);
    files = ['a.ts', 'b.ts', 'c.ts'];
    step('ses_c', ['c.ts']);
    endTurn('ses_c');
    await vi.advanceTimersByTimeAsync(4 * COALESCE_MS);
    expect(calls).toHaveLength(2);
    review.changes('ses_c', 'msg_c1');
    await flush();
    expect(review.changes('ses_c', 'msg_c1')?.final).toBe(true);
    expect(paths('ses_c', 'msg_c1')).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it.each([1, MAX_CONCURRENT_READS, 300])(
    'N5: %i asks at once run at most MAX_CONCURRENT_READS reads at once, and the cache keeps its bound once they ended',
    async (count) => {
      const { client, seen } = countingClient();
      const review = managerOf(client);
      for (let i = 0; i < count; i++) review.changes('ses_a', `msg_h${String(1000 + i)}`);
      for (let i = 0; i < 20; i++) await flush();
      expect(seen.reads).toBe(2 * count);
      expect(seen.peak).toBeLessThanOrEqual(MAX_CONCURRENT_READS);
      expect(review.cacheSize.turns).toBeLessThanOrEqual(Math.min(count, 100));
    },
  );

  it('N5: review states of 300 evicted turns at once all get written, with at most MAX_CONCURRENT_READS reads at once', async () => {
    const { client, seen } = countingClient();
    const set = vi.fn<ReviewStates['set']>(() => Promise.resolve());
    const review = managerOf(client, { states: { set } });
    const users = Array.from({ length: 300 }, (_, i) => `msg_u${String(1000 + i)}`);
    for (const id of users) {
      startTurn('ses_a', id);
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    seen.peak = 0;
    const results = await Promise.allSettled(
      users.map((id) => review.setStates('ses_a', id, new Map([['a.ts', 'accepted']]))),
    );
    expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
    expect(set).toHaveBeenCalledTimes(300);
    expect(seen.peak).toBeLessThanOrEqual(MAX_CONCURRENT_READS);
    expect(review.cacheSize.turns).toBeLessThanOrEqual(100);
  });

  it('N5: review states of 6 turns at once with a cache of 2 all get written', async () => {
    const { client } = fakeClient(() => [diff('a.ts')]);
    const set = vi.fn<ReviewStates['set']>(() => Promise.resolve());
    const review = managerOf(client, { states: { set }, limits: { turns: 2 } });
    const users = Array.from({ length: 6 }, (_, i) => `msg_u${String(10 + i)}`);
    for (const id of users) {
      startTurn('ses_a', id);
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    const results = await Promise.allSettled(
      users.map((id) => review.setStates('ses_a', id, new Map([['a.ts', 'accepted']]))),
    );
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    expect(set).toHaveBeenCalledTimes(6);
    expect(review.cacheSize.turns).toBeLessThanOrEqual(2);
  });

  it('minor 7: dispose while reads run and wait for a slot: review states reject cleanly, nothing is logged', async () => {
    const client: ReviewClient = {
      sessionDiff: (_id, _query, signal) =>
        new Promise<Json[]>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new OpenCodeError(0, 'AbortError', 'aborted', {}));
          });
        }),
      messages: () => Promise.resolve([]),
    };
    const set = vi.fn<ReviewStates['set']>(() => Promise.resolve());
    const review = managerOf(client, { states: { set } });
    const turns = Array.from({ length: MAX_CONCURRENT_READS + 2 }, (_, i) => `msg_u${String(i)}`);
    for (const turn of turns) review.changes('ses_a', turn);
    const waiting = turns.map((turn) =>
      review.setStates('ses_a', turn, new Map([['a.ts', 'accepted']])),
    );
    const diffs = turns.map((turn) => review.diff('ses_a', turn, 'a.ts', 'compact'));
    review.dispose();
    const results = await Promise.allSettled([...waiting, ...diffs]);
    expect(results.slice(0, turns.length).every((result) => result.status === 'rejected')).toBe(
      true,
    );
    expect(results.slice(turns.length)).toEqual(
      turns.map(() => ({ status: 'fulfilled', value: undefined })),
    );
    expect(set).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('cutPatch, verification 2', () => {
  it.each([
    ['one line', 'x'.repeat(MAX_DIFF_CHARS)],
    ['two lines', `${'x'.repeat(10)}\n${'y'.repeat(MAX_DIFF_CHARS - 11)}`],
  ])('a patch of exactly the budget without a newline at the end is whole (%s)', (_name, patch) => {
    expect(patch).toHaveLength(MAX_DIFF_CHARS);
    expect(cutPatch(patch)).toEqual({ patch });
  });

  it('one character more without a newline at the end is cut', () => {
    const over = cutPatch('x'.repeat(MAX_DIFF_CHARS + 1));
    expect(over.cutLine).toBe(true);
    expect(over.patch.length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
  });
});

describe('verification 3 of the review manager (X1–X3 of #228)', () => {
  const resyncWorking = () =>
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: { ses_a: { type: 'running' } },
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  const user = (id: string, created: number) => ({
    id,
    type: 'user',
    text: 'go',
    time: { created },
  });
  const assistant = (id: string, created: number) => ({
    id,
    type: 'assistant',
    time: { created },
    content: [],
  });
  /** A latest page of `count` assistant messages: the user message is on an older page. */
  const page = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      assistant(`msg_x${String(100 + i)}`, 100 + i),
    ).reverse();
  const failingWhole = (failing: (from: string) => boolean) =>
    fakeClient((_id, query) => {
      if (query.context === undefined && failing(query.from ?? '')) {
        throw new OpenCodeError(500, 'ServerError', 'boom', {});
      }
      return [diff('a.ts')];
    });

  it.each([1, 10, 100])(
    'X1: %i turns without files ending while a whole read keeps failing: no read of it before RETRY_AFTER_MS',
    async (count) => {
      const { client, calls } = failingWhole((from) => from === 'msg_u1');
      const review = managerOf(client);
      startTurn('ses_a', 'msg_u1');
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      const reads = () => calls.filter((call) => call.query.from === 'msg_u1').length;
      const first = reads();
      expect(review.changes('ses_a', 'msg_u1')).toMatchObject({ state: 'ready', final: false });
      for (let i = 0; i < count; i++) {
        startTurn('ses_a', `msg_v${String(1000 + i)}`);
        endTurn('ses_a');
        await flush();
      }
      expect(reads()).toBe(first);
      // After the throttle the next idle tries it again: one compact and one whole read.
      await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
      startTurn('ses_a', 'msg_w1');
      endTurn('ses_a');
      await flush();
      expect(reads()).toBe(first + 2);
    },
  );

  it.each([0, 1, 100])(
    'X1: %i cached turns whose whole read fails: two idles read none of them again at once',
    async (count) => {
      const { client, calls } = failingWhole((from) => from.startsWith('msg_h'));
      const review = managerOf(client);
      for (let i = 0; i < count; i++) review.changes('ses_a', `msg_h${String(1000 + i)}`);
      await vi.advanceTimersByTimeAsync(100);
      const before = calls.filter((call) => (call.query.from ?? '').startsWith('msg_h')).length;
      expect(before).toBe(2 * count);
      for (const id of ['msg_z1', 'msg_z2']) {
        startTurn('ses_a', id);
        endTurn('ses_a');
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(calls.filter((call) => (call.query.from ?? '').startsWith('msg_h'))).toHaveLength(
        before,
      );
    },
  );

  it('X2: a naming that failed once while the turn ran is tried again: the turn ending within RETRY_AFTER_MS is named', async () => {
    const { client, messages } = fakeClient(() => [diff('a.ts'), diff('b.ts'), diff('c.ts')]);
    const review = managerOf(client);
    messages.mockRejectedValueOnce(new OpenCodeError(0, 'NetworkError', 'down', {}));
    messages.mockResolvedValue([user('msg_u1', 10)]);
    // Connected in the middle of the turn.
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    for (const file of ['a.ts', 'b.ts', 'c.ts']) {
      step('ses_a', [file]);
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    expect(store.reviewTurn('ses_a', UNKNOWN_TURN)).toBeUndefined();
    expect(store.reviewTurn('ses_a', 'msg_u1')?.paths).toEqual(new Set(['a.ts', 'b.ts', 'c.ts']));
    // One failed read and one that named it, not one per step.
    expect(messages).toHaveBeenCalledTimes(2);
    // A root session reads the named turn whole.
    await flush();
    expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
  });

  it('X2: while the turn runs, a throttled naming is tried again once the time is up, without more steps', async () => {
    const { client, messages } = fakeClient(() => [diff('a.ts')]);
    managerOf(client);
    messages.mockRejectedValueOnce(new OpenCodeError(0, 'NetworkError', 'down', {}));
    messages.mockResolvedValue([user('msg_u1', 10)]);
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    step('ses_a', ['b.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(messages).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    expect(messages).toHaveBeenCalledTimes(2);
    expect(store.runningTurn('ses_a')?.id).toBe('msg_u1');
  });

  it('X2: an unnamed turn that ended whose naming keeps failing is tried once, not in a loop', async () => {
    const { client, messages } = fakeClient(() => [diff('a.ts')]);
    managerOf(client);
    messages.mockRejectedValue(new OpenCodeError(0, 'NetworkError', 'down', {}));
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(10 * RETRY_AFTER_MS);
    expect(messages).toHaveBeenCalledTimes(2);
    expect(store.reviewTurn('ses_a', UNKNOWN_TURN)).toBeDefined();
  });

  it('X2: an unnamed turn that ended is named by its step once the history shows it ended', async () => {
    const { client, messages } = fakeClient(() => [diff('a.ts')]);
    managerOf(client);
    messages.mockRejectedValueOnce(new OpenCodeError(0, 'NetworkError', 'down', {}));
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    step('ses_a', ['a.ts']);
    const stepID = `msg_a${String(steps)}`;
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    endTurn('ses_a');
    messages.mockResolvedValue([
      { id: 'msg_i', type: 'idle', time: { created: 30 } },
      assistant(stepID, 20),
      user('msg_u1', 10),
    ]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    expect(store.reviewTurn('ses_a', 'msg_u1')?.paths).toEqual(new Set(['a.ts']));
  });

  it('X3: a resynced unnamed turn does not absorb the next turn; a revert to its step drops the next turn', async () => {
    const { client, messages } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    // Turn A is long: its user message is not on the latest page.
    messages.mockResolvedValue(page(50));
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    step('ses_a', ['a.ts']);
    const stepA = `msg_a${String(steps)}`;
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    // The stream was down: A ended and B (msg_u9) began.
    resyncWorking();
    await flush();
    messages.mockResolvedValue([user('msg_u9', 900), ...page(10)]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    // The resync's naming found no step of A on the page: A stays unnamed, and is not named
    // after B (the newest turn that has not ended).
    expect(store.reviewTurn('ses_a', 'msg_u9')).toBeUndefined();
    step('ses_a', ['b.ts']);
    // B's step goes to a turn of its own, named once the throttle allows.
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS + COALESCE_MS);
    expect(store.reviewTurn('ses_a', 'msg_u9')?.paths).toEqual(new Set(['b.ts']));
    expect(store.unnamedTurns('ses_a').map((turn) => [...turn.paths])).toEqual([['a.ts']]);
    expect(review.changes('ses_a', 'msg_u9')?.changes.map((change) => change.path)).toEqual([
      'a.ts',
    ]);
    endTurn('ses_a');
    await flush();
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: stepA }));
    expect(store.reviewTurn('ses_a', 'msg_u9')).toBeUndefined();
    expect(review.cacheSize.turns).toBe(0);
  });

  it('X3: a turn set apart is merged into the named turn only when its step is on the page', async () => {
    const { client, messages } = fakeClient(() => [diff('a.ts')]);
    managerOf(client);
    messages.mockResolvedValue(page(50));
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    step('ses_a', ['a.ts']);
    const stepA = `msg_a${String(steps)}`;
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    resyncWorking();
    await flush();
    // The same turn went on: its step and its user message are on the page.
    messages.mockResolvedValue([assistant(stepA, 20), user('msg_u1', 10)]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    step('ses_a', ['b.ts']);
    await vi.advanceTimersByTimeAsync(2 * COALESCE_MS);
    expect(store.reviewTurn('ses_a', 'msg_u1')?.paths).toEqual(new Set(['a.ts', 'b.ts']));
    expect(store.unnamedTurns('ses_a')).toEqual([]);
  });

  it('X3: the webview cannot name an unnamed turn', () => {
    const { client } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    step('ses_a', ['a.ts']);
    resyncWorking();
    step('ses_a', ['b.ts']);
    for (const turn of store.unnamedTurns('ses_a')) {
      expect(review.changes('ses_a', turn.id)).toBeUndefined();
      expect(review.hasChange('ses_a', turn.id, 'a.ts')).toBe(false);
    }
    expect(review.hasChange('ses_a', '\u0000anything', 'a.ts')).toBe(false);
  });
});

describe('follow-ups of the changed-files block (#249)', () => {
  const resyncWorking = () =>
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: { ses_a: { type: 'running' } },
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  const user = (id: string, created: number) => ({
    id,
    type: 'user',
    text: 'go',
    time: { created },
  });
  const assistant = (id: string, created: number) => ({
    id,
    type: 'assistant',
    time: { created },
    content: [],
  });
  const reads = (calls: { query: DiffQuery }[], from: string) =>
    calls.filter((call) => call.query.from === from).map((call) => call.query);

  it.each(['unnamed', 'set apart'])(
    'a committed revert whose holder is an %s turn reads the last cached turn before it again',
    async (kind) => {
      const { client, calls } = fakeClient(() => [diff('a.ts')]);
      const review = managerOf(client);
      startTurn('ses_a', 'msg_u1');
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      expect(review.changes('ses_a', 'msg_u1')?.final).toBe(true);
      // Connected in the middle of the next turn: its steps go to an unnamed turn.
      apply(ev('session.execution.started', { sessionID: 'ses_a' }));
      step('ses_a', ['b.ts']);
      const boundary = `msg_a${String(steps)}`;
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      if (kind === 'set apart') {
        resyncWorking();
        step('ses_a', ['c.ts']);
        await vi.advanceTimersByTimeAsync(COALESCE_MS);
      }
      const holder = store.unnamedTurns('ses_a').find((turn) => turn.steps.has(boundary));
      expect(holder?.id.length === 0, 'the holder is UNKNOWN_TURN').toBe(kind === 'unnamed');
      const before = reads(calls, 'msg_u1').length;
      apply(ev('session.revert.committed', { sessionID: 'ses_a', to: boundary }));
      expect(review.changes('ses_a', 'msg_u1')?.final).toBe(false);
      await flush();
      expect(reads(calls, 'msg_u1').slice(before)[0]).toEqual({ from: 'msg_u1', context: 3 });
    },
  );

  it.each([1, 30])(
    'X1: %i turns whose whole read failed are read again at idle once RETRY_AFTER_MS is up, without another event',
    async (count) => {
      let failing = true;
      const { client, calls } = fakeClient((_id, query) => {
        if (failing && query.context === undefined && (query.from ?? '').startsWith('msg_h')) {
          throw new OpenCodeError(500, 'ServerError', 'boom', {});
        }
        return [diff('a.ts')];
      });
      const review = managerOf(client);
      const ids = Array.from({ length: count }, (_, i) => `msg_h${String(1000 + i)}`);
      for (const id of ids) review.changes('ses_a', id);
      await vi.advanceTimersByTimeAsync(100);
      const asked = () => calls.filter((call) => (call.query.from ?? '').startsWith('msg_h'));
      expect(asked()).toHaveLength(2 * count);
      // Idle within RETRY_AFTER_MS: none is read (X1).
      startTurn('ses_a', 'msg_z1');
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(100);
      expect(asked()).toHaveLength(2 * count);
      // Once the time is up they are read, compact and whole, with no event in between.
      failing = false;
      await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
      expect(asked()).toHaveLength(4 * count);
      for (const id of ids) expect(review.changes('ses_a', id)?.final).toBe(true);
      // And not again.
      await vi.advanceTimersByTimeAsync(10 * RETRY_AFTER_MS);
      expect(asked()).toHaveLength(4 * count);
    },
  );

  it.each([2, 30])(
    'X1 (review 1): %i turns whose whole reads failed at different times, one idle before the first is due: all are read once the last is due',
    async (count) => {
      let failing = true;
      const { client, calls } = fakeClient((_id, query) => {
        if (failing && query.context === undefined && (query.from ?? '').startsWith('msg_h')) {
          throw new OpenCodeError(500, 'ServerError', 'boom', {});
        }
        return [diff('a.ts')];
      });
      const review = managerOf(client);
      const ids = Array.from({ length: count }, (_, i) => `msg_h${String(1000 + i)}`);
      const gap = Math.floor(3_000 / count);
      for (const id of ids) {
        review.changes('ses_a', id);
        await vi.advanceTimersByTimeAsync(gap);
      }
      const asked = () => calls.filter((call) => (call.query.from ?? '').startsWith('msg_h'));
      expect(asked()).toHaveLength(2 * count);
      startTurn('ses_a', 'msg_z1');
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(100);
      failing = false;
      await vi.advanceTimersByTimeAsync(10 * RETRY_AFTER_MS);
      expect(asked()).toHaveLength(4 * count);
      for (const id of ids) expect(review.changes('ses_a', id)?.final).toBe(true);
    },
  );

  it.each([1, 30])(
    'X1 (review 1): an idle whose timer is pending, then %i more turns fail and another idle comes: the timer waits for the latest, none is lost',
    async (count) => {
      let failing = true;
      const { client, calls } = fakeClient((_id, query) => {
        if (failing && query.context === undefined && (query.from ?? '').startsWith('msg_h')) {
          throw new OpenCodeError(500, 'ServerError', 'boom', {});
        }
        return [diff('a.ts')];
      });
      const review = managerOf(client);
      review.changes('ses_a', 'msg_h0999');
      await vi.advanceTimersByTimeAsync(100);
      startTurn('ses_a', 'msg_z1');
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(2_900);
      const later = Array.from({ length: count }, (_, i) => `msg_h${String(1000 + i)}`);
      for (const id of later) review.changes('ses_a', id);
      await vi.advanceTimersByTimeAsync(100);
      startTurn('ses_a', 'msg_z2');
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(100);
      failing = false;
      await vi.advanceTimersByTimeAsync(10 * RETRY_AFTER_MS);
      const asked = (id: string) => calls.filter((call) => call.query.from === id).length;
      expect(asked('msg_h0999')).toBe(4);
      for (const id of later) expect(asked(id)).toBe(4);
    },
  );

  it('X1: 0 turns whose whole read failed: idle arms nothing and reads nothing', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    managerOf(client);
    startTurn('ses_a', 'msg_z1');
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(10 * RETRY_AFTER_MS);
    expect(calls).toEqual([]);
  });

  it('N4: a turn set apart whose naming failed is named once more at idle, by its step on the page', async () => {
    const { client, messages } = fakeClient(() => [diff('a.ts')]);
    managerOf(client);
    // Turn A is long: its user message and its step are not on the latest page.
    messages.mockResolvedValue([]);
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    step('ses_a', ['a.ts']);
    const stepA = `msg_a${String(steps)}`;
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    resyncWorking();
    await flush();
    // The next step is B's: the page names B (msg_u9) by it; A stays set apart.
    step('ses_a', ['b.ts']);
    const stepB = `msg_a${String(steps)}`;
    messages.mockResolvedValue([assistant(stepB, 910), user('msg_u9', 900)]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS + COALESCE_MS);
    expect(store.reviewTurn('ses_a', 'msg_u9')?.paths).toEqual(new Set(['b.ts']));
    expect(store.unnamedTurns('ses_a').map((turn) => [...turn.paths])).toEqual([['a.ts']]);
    // B ends; the page now shows A's step: at idle A is named once more.
    messages.mockResolvedValue([
      assistant(stepB, 910),
      user('msg_u9', 900),
      assistant(stepA, 20),
      user('msg_u1', 10),
    ]);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS + COALESCE_MS);
    expect(store.unnamedTurns('ses_a')).toEqual([]);
    expect(store.reviewTurn('ses_a', 'msg_u1')?.paths).toEqual(new Set(['a.ts']));
  });

  it('N4: a turn set apart that no page names is tried once at idle, not in a loop', async () => {
    const { client, messages } = fakeClient(() => [diff('a.ts')]);
    managerOf(client);
    messages.mockResolvedValue([]);
    apply(ev('session.execution.started', { sessionID: 'ses_a' }));
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    resyncWorking();
    await flush();
    step('ses_a', ['b.ts']);
    const stepB = `msg_a${String(steps)}`;
    messages.mockResolvedValue([assistant(stepB, 910), user('msg_u9', 900)]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS + COALESCE_MS);
    const before = messages.mock.calls.length;
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(20 * RETRY_AFTER_MS);
    expect(messages.mock.calls.length - before).toBe(1);
    expect(store.unnamedTurns('ses_a')).toHaveLength(1);
  });
});

describe('patches: a change uncut for the native diff editor (SPEC-CHG-04, #232)', () => {
  /** One turn that ran, changed `a.ts` and ended: read compact and whole (a root session). */
  async function endedTurn(user = 'msg_u1'): Promise<void> {
    startTurn('ses_a', user);
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
  }

  const wholeReads = (calls: { query: DiffQuery }[]) =>
    calls.filter((call) => call.query.context === undefined).length;

  it('a listed change: its compact and whole patches uncut, final; an unlisted path, an unknown turn or session: undefined', async () => {
    // 6,000 lines: more than a diff of the chat editor holds (MAX_DIFF_LINES), all of it here.
    const lines = Array.from({ length: 6_000 }, (_, index) => `line ${String(index)}`);
    const long = wholePatch('a.ts', [], lines);
    const { client } = fakeClient(() => [diff('a.ts', { patch: long, additions: 6_000 })]);
    const review = managerOf(client);
    await endedTurn();
    const patches = await review.patches('ses_a', 'msg_u1', 'a.ts');
    expect(patches).toMatchObject({
      change: { path: 'a.ts', kind: 'modified', added: 6_000, binary: false, truncated: false },
      final: true,
    });
    expect(patches?.whole?.patch).toBe(long);
    expect(patches?.compact?.patch).toBe(long);
    expect(patches?.change.noBefore).toBeUndefined();
    expect(await review.patches('ses_a', 'msg_u1', 'b.ts')).toBeUndefined();
    expect(await review.patches('ses_a', 'msg_none', 'a.ts')).toBeUndefined();
    expect(await review.patches('ses_none', 'msg_u1', 'a.ts')).toBeUndefined();
  });

  it('not in the cache (evicted): the turn is read again first, compact and whole', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client, { limits: { turns: 1 } });
    await endedTurn('msg_u1');
    await endedTurn('msg_u2');
    expect(review.cacheSize.turns).toBe(1);
    const before = calls.length;
    const patches = await review.patches('ses_a', 'msg_u1', 'a.ts');
    expect(patches?.change.path).toBe('a.ts');
    expect(patches?.whole).toBeDefined();
    expect(calls.slice(before).map((call) => call.query)).toEqual([
      { from: 'msg_u1', context: 3 },
      { from: 'msg_u1' },
    ]);
  });

  it('a running turn: its whole files are read once for it, and it is not final', async () => {
    const { client, calls } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(wholeReads(calls)).toBe(0);
    const [first, second] = await Promise.all([
      review.patches('ses_a', 'msg_u1', 'a.ts'),
      review.patches('ses_a', 'msg_u1', 'a.ts'),
    ]);
    expect(first).toMatchObject({ final: false, change: { path: 'a.ts' } });
    expect(first?.whole).toBeDefined();
    expect(second?.whole).toBeDefined();
    expect(wholeReads(calls)).toBe(1);
    await review.patches('ses_a', 'msg_u1', 'a.ts');
    expect(wholeReads(calls)).toBe(1);
  });

  it('a whole read that failed: no whole patch, tried again only after RETRY_AFTER_MS', async () => {
    let fail = true;
    const { client, calls } = fakeClient((_id, query) => {
      if (query.context === undefined && fail) throw new OpenCodeError(500, 'boom', 'x', {});
      return [diff('a.ts')];
    });
    const review = managerOf(client);
    review.changes('ses_a', 'msg_u1');
    await flush();
    const failed = await review.patches('ses_a', 'msg_u1', 'a.ts');
    expect(failed?.whole).toBeUndefined();
    expect(failed?.compact).toBeDefined();
    const reads = wholeReads(calls);
    fail = false;
    expect((await review.patches('ses_a', 'msg_u1', 'a.ts'))?.whole).toBeUndefined();
    expect(wholeReads(calls)).toBe(reads);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    expect((await review.patches('ses_a', 'msg_u1', 'a.ts'))?.whole).toBeDefined();
  });

  it('dropped: a committed revert and a deleted session leave nothing to show', async () => {
    const { client } = fakeClient(() => [diff('a.ts')]);
    const review = managerOf(client);
    await endedTurn('msg_u1');
    await endedTurn('msg_u2');
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_u2' }));
    expect(await review.patches('ses_a', 'msg_u2', 'a.ts')).toBeUndefined();
    expect(await review.patches('ses_a', 'msg_u1', 'a.ts')).toBeDefined();
    apply(ev('session.deleted', { sessionID: 'ses_a' }));
    expect(await review.patches('ses_a', 'msg_u1', 'a.ts')).toBeUndefined();
    expect(await review.wholeChanges('ses_a', 'msg_u1')).toBeUndefined();
  });

  it('noBefore once the whole read shows no "before" side: truncated, not UTF-8; never for an added or binary file', async () => {
    const header = (path: string) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
    const compact = [
      diff('ok.ts'),
      diff('cut.ts', { additions: 3, deletions: 0 }),
      diff('lossy.ts'),
      diff('new.ts', { status: 'added', additions: 1, deletions: 0 }),
      diff('bin.png', { patch: '', additions: 0, deletions: 0 }),
    ];
    const whole = [
      diff('ok.ts'),
      // Past OpenCode's 10 MB cap: a header without a hunk, with counts (P2).
      diff('cut.ts', { patch: header('cut.ts'), additions: 3, deletions: 0 }),
      diff('lossy.ts', { patch: wholePatch('lossy.ts', ['caf\uFFFD'], ['café']) }),
      diff('new.ts', {
        status: 'added',
        additions: 1,
        deletions: 0,
        patch: wholePatch('new.ts', [], ['x']),
      }),
      diff('bin.png', { patch: '', additions: 0, deletions: 0 }),
    ];
    const { client } = fakeClient((_id, query) => (query.context === undefined ? whole : compact));
    const review = managerOf(client);
    review.changes('ses_a', 'msg_u1');
    await flush();
    const view = review.viewChanges('ses_a', 'msg_u1');
    const of = (path: string) => view?.files.find((file) => file.path === path);
    expect(of('ok.ts')?.noBefore).toBeUndefined();
    expect(of('cut.ts')?.noBefore).toBe(true);
    expect(of('lossy.ts')?.noBefore).toBe(true);
    expect(of('new.ts')?.noBefore).toBeUndefined();
    expect(of('bin.png')).toMatchObject({ binary: true });
    expect(of('bin.png')?.noBefore).toBeUndefined();
    const all = await review.wholeChanges('ses_a', 'msg_u1');
    expect(all?.map((change) => change.path)).toEqual([
      'ok.ts',
      'cut.ts',
      'lossy.ts',
      'new.ts',
      'bin.png',
    ]);
  });

  /** Open diff and Open all of documents.ts on this manager; every file is in the workspace. */
  function openerOf(review: ReviewManager) {
    const execute = vi.fn<(...args: unknown[]) => Promise<unknown>>(() =>
      Promise.resolve(undefined),
    );
    const opener = new DiffOpener({
      source: review,
      directory: () => '/work',
      files: {
        root: () => Promise.resolve('/work'),
        resolver: () =>
          Promise.resolve((path: string) =>
            Promise.resolve({ file: `/work/${path}`, exists: true }),
          ),
      },
      log: { debug: vi.fn() },
      execute,
    });
    /** The rows of the multi-file diff editor: [file, left, right]. */
    const rows = () =>
      (
        (execute.mock.calls.find((call) => call[0] === 'vscode.changes')?.[2] ?? []) as unknown[][]
      ).map((row) => row.map(String));
    return { opener, execute, rows };
  }

  const messages = () => mock.notifications.map((notification) => notification.message);

  it('Open all after a failed whole read (500): only the added file opens, the others are counted; 1, 3 and 1,000 files (review 1)', async () => {
    for (const modified of [0, 2, 999]) {
      mock.reset();
      const names = Array.from({ length: modified }, (_, index) => `f${String(index)}.ts`);
      const { client } = fakeClient((_id, query) => {
        if (query.context === undefined) throw new OpenCodeError(500, 'boom', 'x', {});
        return [
          diff('new.ts', {
            status: 'added',
            additions: 1,
            deletions: 0,
            patch: wholePatch('new.ts', [], ['x']),
          }),
          ...names.map((name) => diff(name)),
        ];
      });
      const review = managerOf(client);
      review.changes('ses_a', 'msg_u1');
      await flush();
      // No whole read: no "before" side for any but the added file.
      const all = await review.wholeChanges('ses_a', 'msg_u1');
      expect(
        all?.filter((change) => change.noBefore === true).map((change) => change.path),
      ).toEqual(names);
      expect(all?.find((change) => change.path === 'new.ts')?.noBefore).toBeUndefined();
      const { opener, rows } = openerOf(review);
      await opener.openAll('ses_a', 'msg_u1');
      expect(rows().map((row) => row[0])).toEqual(['/work/new.ts']);
      expect(messages()).toEqual(
        modified === 0 ? [] : [`Opened 1 of ${(modified + 1).toLocaleString()} files.`],
      );
      review.dispose();
    }
  });

  it('Open all leaves out a file first changed after the whole read of a running turn, and counts it (review 1)', async () => {
    mock.reset();
    let files = ['a.ts'];
    let release: (() => void) | undefined;
    const { client } = fakeClient((_id, query) => {
      const now = files.map((path) => diff(path));
      if (query.context !== undefined) return now;
      // The whole read answers late, with the files of its time.
      return new Promise<Json[]>((resolve) => {
        release = () => resolve(now);
      });
    });
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    const asked = review.patches('ses_a', 'msg_u1', 'a.ts');
    await flush();
    expect(release).toBeDefined();
    files = ['a.ts', 'b.ts'];
    step('ses_a', ['b.ts']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    release?.();
    expect((await asked)?.whole).toBeDefined();
    const all = await review.wholeChanges('ses_a', 'msg_u1');
    expect(all?.map((change) => [change.path, change.noBefore])).toEqual([
      ['a.ts', undefined],
      ['b.ts', true],
    ]);
    // The chat editor's Open diff of it is disabled too: the host would refuse it.
    const view = review.viewChanges('ses_a', 'msg_u1');
    expect(view?.files.find((file) => file.path === 'b.ts')?.noBefore).toBe(true);
    const { opener, rows } = openerOf(review);
    await opener.openAll('ses_a', 'msg_u1');
    expect(rows().map((row) => row[0])).toEqual(['/work/a.ts']);
    expect(messages()).toEqual(['Opened 1 of 2 files.']);
  });

  it('an added file past the 10 MB cap: truncated, but Open diff and Open all show it against an empty side (review 1)', async () => {
    mock.reset();
    const header = (path: string) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
    const added = { status: 'added', additions: 3, deletions: 0 };
    const compact = [
      diff('big.ts', { ...added, patch: wholePatch('big.ts', [], ['a', 'b', 'c']) }),
    ];
    const whole = [diff('big.ts', { ...added, patch: header('big.ts') })];
    const { client } = fakeClient((_id, query) => (query.context === undefined ? whole : compact));
    const review = managerOf(client);
    review.changes('ses_a', 'msg_u1');
    await flush();
    expect(review.changes('ses_a', 'msg_u1')?.changes[0]).toMatchObject({
      path: 'big.ts',
      kind: 'added',
      truncated: true,
    });
    expect(review.viewChanges('ses_a', 'msg_u1')?.files[0]?.noBefore).toBeUndefined();
    expect((await review.patches('ses_a', 'msg_u1', 'big.ts'))?.change.noBefore).toBeUndefined();
    const { opener, execute, rows } = openerOf(review);
    await opener.openAll('ses_a', 'msg_u1');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.[0]).toBe('/work/big.ts');
    expect(rows()[0]?.[1]).toMatch(/side=empty$/);
    await opener.openDiff('ses_a', 'msg_u1', 'big.ts');
    expect(execute.mock.calls.map((call) => call[0])).toEqual(['vscode.changes', 'vscode.diff']);
    expect(messages()).toEqual([]);
  });
});

describe('a turn larger than the cache (#273)', () => {
  /** The budget of these tests: `MAX_CACHED_CHARS` made small (`limits.chars`). */
  const BUDGET = 10_000;
  /** A whole-file patch of `a.ts` ("old" to a line of x) of exactly `chars` characters. */
  const sized = (chars: number) => {
    const base = wholePatch('a.ts', ['old'], ['']).length;
    return wholePatch('a.ts', ['old'], ['x'.repeat(chars - base)]);
  };

  /**
   * A client whose turns hold `size(turn)` characters of patches in the cache: one file, half of
   * them in the compact read, the rest in the whole read.
   */
  function sizedClient(size: (turn: string) => number) {
    return fakeClient((_id, query) => {
      const total = size(query.from ?? '');
      const compact = Math.floor(total / 2);
      const chars = query.context === undefined ? total - compact : compact;
      return [diff('a.ts', { patch: sized(chars) })];
    });
  }

  /** Turns that ran, changed `a.ts` and ended, one after the other. */
  async function endedTurns(users: string[]): Promise<void> {
    for (const user of users) {
      startTurn('ses_a', user);
      step('ses_a', ['a.ts']);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
  }

  /**
   * A chat editor as editors.ts has it: a change of a turn shows that turn's changes again with the
   * next patch (`PATCH_INTERVAL_MS`, 50 ms), not at once.
   */
  function chatView(review: ReviewManager): void {
    const due = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    review.onDidChange((_sessionID, turn) => {
      due.add(turn);
      timer ??= setTimeout(() => {
        timer = undefined;
        const turns = [...due];
        due.clear();
        for (const next of turns) review.viewChanges('ses_a', next);
      }, 50);
    });
  }

  /** The diff calls (compact and whole) of each turn since `from`. */
  const callsOf = (calls: { query: DiffQuery }[], from: number) => {
    const counts = new Map<string, number>();
    for (const call of calls.slice(from)) {
      const turn = call.query.from ?? '';
      counts.set(turn, (counts.get(turn) ?? 0) + 1);
    }
    return counts;
  };

  it('a chat editor that shows a turn just under, at, over and 10 times the budget does not read it again and again', async () => {
    for (const size of [BUDGET - 1, BUDGET, BUDGET + 1, 10 * BUDGET]) {
      manager?.dispose();
      store = new SessionStore(log);
      apply(created('ses_a'));
      const { client, calls } = sizedClient(() => size);
      const review = managerOf(client, { limits: { chars: BUDGET } });
      chatView(review);
      await endedTurns(['msg_u1']);
      // One read at the turn's end (compact and whole): the step's read joins it (COALESCE_MS).
      expect(callsOf(calls, 0), `${String(size)} characters`).toEqual(new Map([['msg_u1', 2]]));
      // The chat editor shows it from the cache: no read.
      const from = calls.length;
      review.viewChanges('ses_a', 'msg_u1');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(callsOf(calls, from), `${String(size)} characters`).toEqual(new Map());
      expect(review.cacheSize).toEqual({ turns: 1, chars: size });
      expect(review.viewChanges('ses_a', 'msg_u1')).toMatchObject({ state: 'ready' });
    }
  });

  it('a turn over the budget that is not in the cache: one read when a chat editor asks, then none', async () => {
    await endedTurns(['msg_u1']);
    // A manager that starts after the turn (a reload): nothing read yet.
    const { client, calls } = sizedClient(() => 10 * BUDGET);
    const review = managerOf(client, { limits: { chars: BUDGET } });
    chatView(review);
    expect(review.viewChanges('ses_a', 'msg_u1')).toMatchObject({ state: 'loading' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(callsOf(calls, 0)).toEqual(new Map([['msg_u1', 2]]));
    expect(review.cacheSize).toEqual({ turns: 1, chars: 10 * BUDGET });
  });

  it('no chat editor (0 views): a turn over the budget is read at its end and kept, not read again', async () => {
    const { client, calls } = sizedClient(() => 10 * BUDGET);
    const review = managerOf(client, { limits: { chars: BUDGET } });
    await endedTurns(['msg_u1']);
    const from = calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.length).toBe(from);
    expect(review.cacheSize).toEqual({ turns: 1, chars: 10 * BUDGET });
  });

  it('two turns that together exceed the budget: the one that left the cache is read once when asked for, one of them stays', async () => {
    const { client, calls } = sizedClient(() => (BUDGET * 6) / 10);
    const review = managerOf(client, { limits: { chars: BUDGET } });
    chatView(review);
    await endedTurns(['msg_u1', 'msg_u2']);
    expect(review.cacheSize).toEqual({ turns: 1, chars: (BUDGET * 6) / 10 });
    const from = calls.length;
    // The chat editor shows both (a reload).
    review.viewChanges('ses_a', 'msg_u1');
    review.viewChanges('ses_a', 'msg_u2');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(callsOf(calls, from)).toEqual(new Map([['msg_u1', 2]]));
    expect(review.cacheSize).toEqual({ turns: 1, chars: (BUDGET * 6) / 10 });
  });

  it('a turn over the budget after a smaller one: the smaller one goes, the larger one goes when the next read ends', async () => {
    const sizes: Record<string, number> = {
      msg_u1: BUDGET / 2,
      msg_u2: 3 * BUDGET,
      msg_u3: BUDGET / 4,
    };
    const { client } = sizedClient((turn) => sizes[turn] ?? 0);
    const review = managerOf(client, { limits: { chars: BUDGET } });
    await endedTurns(['msg_u1']);
    expect(review.cacheSize).toEqual({ turns: 1, chars: BUDGET / 2 });
    await endedTurns(['msg_u2']);
    expect(review.cacheSize).toEqual({ turns: 1, chars: 3 * BUDGET });
    await endedTurns(['msg_u3']);
    expect(review.cacheSize).toEqual({ turns: 1, chars: BUDGET / 4 });
  });

  it('30 turns each over the budget in one chat editor: the reads end, and the cache holds one of them', async () => {
    const n = 30;
    const { client, calls } = sizedClient(() => 2 * BUDGET);
    const review = managerOf(client, { limits: { chars: BUDGET } });
    chatView(review);
    const users = Array.from({ length: n }, (_, index) => `msg_u${String(index)}`);
    await endedTurns(users);
    expect(review.cacheSize).toEqual({ turns: 1, chars: 2 * BUDGET });
    const from = calls.length;
    // The chat editor shows all of them (a reload): 29 are not in the cache.
    for (const user of users) review.viewChanges('ses_a', user);
    await vi.advanceTimersByTimeAsync(10_000);
    const settled = calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.length).toBe(settled);
    const counts = callsOf(calls, from);
    expect(counts.size).toBe(n - 1);
    // Only one of them fits: each read ends the keep of the one before, whose change shows it
    // again, so each refresh reads all but one again. It ends after n - 1 refreshes, at most
    // (n - 1) * n / 2 reads of two calls each, where the loop of #273 never ended.
    expect(calls.length - from).toBeLessThanOrEqual((n - 1) * n);
    expect(review.cacheSize).toEqual({ turns: 1, chars: 2 * BUDGET });
  });

  it('peekChanges reads nothing (review 1 of #254): undefined for a turn not cached, the page of one cached, undefined once it left', async () => {
    const { client, calls } = sizedClient(() => (BUDGET * 6) / 10);
    const review = managerOf(client, { limits: { chars: BUDGET } });
    await endedTurns(['msg_u1']);
    expect(review.peekChanges('ses_a', 'msg_u1')).toMatchObject({ state: 'ready' });
    expect(review.peekChanges('ses_a', 'msg_u1')?.files.map((file) => file.path)).toEqual(['a.ts']);
    await endedTurns(['msg_u2']);
    // msg_u1 left the cache: a peek is undefined and starts no read.
    const from = calls.length;
    expect(review.peekChanges('ses_a', 'msg_u1')).toBeUndefined();
    expect(review.peekChanges('ses_a', 'msg_x')).toBeUndefined();
    expect(review.peekChanges('ses_b', 'msg_u1')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.length).toBe(from);
    expect(review.cacheSize.turns).toBe(1);
    // Read again when asked: loading while it is read, then ready; the other turn leaves.
    expect(review.viewChanges('ses_a', 'msg_u1')).toMatchObject({ state: 'loading' });
    expect(review.peekChanges('ses_a', 'msg_u1')).toMatchObject({ state: 'loading' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(review.peekChanges('ses_a', 'msg_u2')).toBeUndefined();
    expect(review.peekChanges('ses_a', 'msg_u1')).toMatchObject({ state: 'ready' });
  });

  describe('an open "before" document of a turn over the budget (BeforeDocuments.changed)', () => {
    const uri = () =>
      Uri.from(beforeParts({ sessionID: 'ses_a', turn: 'msg_u1', path: 'a.ts', side: 'before' }));

    /** The provider of `opencode-before:` with one open document; VS Code asks again a tick later. */
    function documentsOf(review: ReviewManager) {
      const open = uri();
      const documents = new BeforeDocuments(review, () => [open] as never);
      const texts: string[] = [];
      documents.onDidChange((changed) => {
        setTimeout(() => {
          void documents.provideTextDocumentContent(changed as never).then((text) => {
            texts.push(text);
          });
        }, 0);
      });
      return { documents, open, texts };
    }

    it('read at the end of its turn: the document shows it from the cache, no read', async () => {
      const { client, calls } = sizedClient(() => 10 * BUDGET);
      const review = managerOf(client, { limits: { chars: BUDGET } });
      const { documents, open, texts } = documentsOf(review);
      await endedTurns(['msg_u1']);
      const from = calls.length;
      expect(await documents.provideTextDocumentContent(open as never)).toBe('old\n');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(callsOf(calls, from)).toEqual(new Map());
      expect(texts.every((text) => text === 'old\n')).toBe(true);
      expect(review.cacheSize).toEqual({ turns: 1, chars: 10 * BUDGET });
      documents.dispose();
    });

    it('not in the cache: one read when the document opens, then none', async () => {
      await endedTurns(['msg_u1']);
      const { client, calls } = sizedClient(() => 10 * BUDGET);
      const review = managerOf(client, { limits: { chars: BUDGET } });
      const { documents, open, texts } = documentsOf(review);
      expect(await documents.provideTextDocumentContent(open as never)).toBe('old\n');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(callsOf(calls, 0)).toEqual(new Map([['msg_u1', 2]]));
      expect(texts).toEqual(['old\n']);
      expect(review.cacheSize).toEqual({ turns: 1, chars: 10 * BUDGET });
      documents.dispose();
    });
  });
});

describe('laterTurns (review 2 of #279): the turns after one that changed the same file', () => {
  it('0, 1 and 2 later turns, by ID order; another path, session or an earlier turn is none', async () => {
    const { client } = fakeClient(() => []);
    const review = managerOf(client);
    startTurn('ses_a', 'msg_u1');
    step('ses_a', ['a.ts', 'b.ts']);
    endTurn('ses_a');
    startTurn('ses_a', 'msg_u2');
    step('ses_a', ['a.ts']);
    endTurn('ses_a');
    startTurn('ses_a', 'msg_u3');
    step('ses_a', ['a.ts', 'c.ts']);
    endTurn('ses_a');
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 4);
    expect(review.laterTurns('ses_a', 'msg_u1', 'a.ts')).toEqual(['msg_u2', 'msg_u3']);
    expect(review.laterTurns('ses_a', 'msg_u1', 'b.ts')).toEqual([]);
    expect(review.laterTurns('ses_a', 'msg_u2', 'a.ts')).toEqual(['msg_u3']);
    expect(review.laterTurns('ses_a', 'msg_u3', 'a.ts')).toEqual([]);
    expect(review.laterTurns('ses_a', 'msg_u2', 'c.ts')).toEqual(['msg_u3']);
    expect(review.laterTurns('ses_b', 'msg_u1', 'a.ts')).toEqual([]);
  });
});

describe('a task of several user turns: the range read (SPEC-CHG-10, #235)', () => {
  const KEY = 'msg_u1\u0001msg_u3';
  /** Three turns: msg_u1 (a.ts), msg_u2 (b.ts, a.ts), msg_u3 (c.ts); the range also lists d.ts. */
  async function threeTurns(recorded = true, unlisted: string[] = []) {
    const { client, calls } = fakeClient((_id, query) =>
      query.to !== undefined
        ? [diff('a.ts'), diff('b.ts'), diff('c.ts'), diff('d.ts')]
        : query.from === 'msg_u2'
          ? [diff('b.ts'), diff('a.ts')]
          : query.from === 'msg_u3'
            ? [diff('c.ts')]
            : [diff('a.ts')],
    );
    const set = vi.fn<ReviewStates['set']>(() => Promise.resolve());
    const review = managerOf(client, { states: { set } });
    review.tasks = {
      has: (sessionID, from, to) =>
        recorded && sessionID === 'ses_a' && from === 'msg_u1' && to === 'msg_u3',
      unlisted: (_sessionID, key) => new Set(key === KEY ? unlisted : []),
    };
    for (const [user, files] of [
      ['msg_u1', ['a.ts']],
      ['msg_u2', ['b.ts', 'a.ts']],
      ['msg_u3', ['c.ts']],
    ] as const) {
      startTurn('ses_a', user);
      step('ses_a', [...files]);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    calls.length = 0;
    return { review, calls, set };
  }

  it('reads the task from its first to its last user turn, in one read, and lists its combined set', async () => {
    const { review, calls } = await threeTurns();
    review.changes('ses_a', KEY);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(
      calls.filter((call) => call.query.to !== undefined).map((call) => call.query),
    ).toContainEqual(expect.objectContaining({ from: 'msg_u1', to: 'msg_u3' }));
    expect(review.viewChanges('ses_a', KEY)?.files.map((file) => file.path)).toEqual([
      'a.ts',
      'b.ts',
      'c.ts',
      'd.ts',
    ]);
    expect(review.hasChange('ses_a', KEY, 'b.ts')).toBe(true);
    expect(review.hasChange('ses_a', KEY, 'z.ts')).toBe(false);
  });

  it('a range the summary did not record lists nothing and reads nothing', async () => {
    const { review, calls } = await threeTurns(false);
    expect(review.changes('ses_a', KEY)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(calls).toEqual([]);
    expect(review.hasChange('ses_a', KEY, 'a.ts')).toBe(false);
  });

  it('M4: a state of a row goes to every turn of the task that lists the file; to the first turn only a file no turn lists; in one burst', async () => {
    const { review, set } = await threeTurns(true, ['gen/x.ts']);
    review.changes('ses_a', KEY);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await review.setStates(
      'ses_a',
      KEY,
      new Map([
        ['a.ts', 'accepted'],
        ['c.ts', 'accepted'],
        ['d.ts', 'accepted'],
        ['gen/x.ts', 'accepted'],
        ['z.ts', 'accepted'],
      ]),
    );
    const written = new Map(
      set.mock.calls.map(([, turn, , files]) => [turn, [...files.keys()].sort()]),
    );
    expect(written.get('msg_u1')).toEqual(['a.ts', 'd.ts', 'gen/x.ts']);
    expect(written.get('msg_u2')).toEqual(['a.ts']);
    expect(written.get('msg_u3')).toEqual(['c.ts']);
    // One entry per path and turn that lists it: c.ts not again under msg_u1.
    const perTurn = [...written].filter(([turn]) => turn !== KEY).flatMap(([, paths]) => paths);
    expect(perTurn).toHaveLength(5);
    // The task's own state of each path it lists (#293), once.
    expect(written.get(KEY)).toEqual(['a.ts', 'c.ts', 'd.ts', 'gen/x.ts']);
    // A path the task does not list, or no diff lists and the summary did not name: never written.
    expect([...written.values()].flat()).not.toContain('z.ts');
  });

  it('a row counts as reviewed when every turn that changed it has a state (the first turn one of them), or none lists it and the first turn has one', async () => {
    const { review } = await threeTurns();
    review.changes('ses_a', KEY);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    apply(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: {
          [REVIEW_KEY]: {
            turns: {
              msg_u1: { at: 1, files: { 'b.ts': 'accepted', 'x.ts': 'accepted' } },
              msg_u3: { at: 3, files: { 'c.ts': 'discarded' } },
            },
          },
        },
      }),
    );
    const state = review.statesOf('ses_a', KEY);
    // x.ts: no turn lists it (the fallback write of a version before #293 and of #284).
    expect(state('x.ts')).toBe('accepted');
    // b.ts: msg_u2 lists it, and has no state: the first turn's alone does not decide (#293).
    expect(state('b.ts')).toBe('unreviewed');
    expect(state('c.ts')).toBe('discarded');
    // a.ts: msg_u1 and msg_u2 list it, neither has a state.
    expect(state('a.ts')).toBe('unreviewed');
  });

  it('R2-4: a turn of the task that left the index and the cache keeps the states it has: accepted stays accepted', async () => {
    const { review } = await threeTurns();
    review.changes('ses_a', KEY);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    // msg_u2z: a turn of the range neither the index nor the cache knows any more (the index's cap).
    apply(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: {
          [REVIEW_KEY]: {
            turns: {
              msg_u2z: {
                at: 2,
                files: { 'e.ts': 'accepted', 'f.ts': 'discarded', 'c.ts': 'accepted' },
              },
              msg_u4: { at: 4, files: { 'g.ts': 'accepted' } },
            },
          },
        },
      }),
    );
    const state = review.statesOf('ses_a', KEY);
    expect(state('e.ts')).toBe('accepted');
    expect(state('f.ts')).toBe('discarded');
    // msg_u3 lists c.ts and has no state: still to review.
    expect(state('c.ts')).toBe('unreviewed');
    // A turn after the range is no part of it.
    expect(state('g.ts')).toBe('unreviewed');
  });

  it('a commit from inside the task drops the range; one after it keeps it, to be read again', async () => {
    const { review } = await threeTurns();
    review.changes('ses_a', KEY);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(review.hasChange('ses_a', KEY, 'c.ts')).toBe(true);
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to: 'msg_u3' }));
    expect(review.cachedChanges('ses_a', KEY)).toBeUndefined();
  });
});

describe('a task file resolves only when every turn that changed it has a state (SPEC-CHG-06, SPEC-CHG-10, #293)', () => {
  /** `msg_t001`, `msg_t002`, ...: the IDs ascend with the turns (`isBefore`). */
  const id = (n: number) => `msg_t${String(n).padStart(3, '0')}`;
  /** A turn, the files its steps changed, and whether a subagent's result started it. */
  type Turn = readonly [turn: string, files: readonly string[], synthetic?: 'synthetic'];
  const S = 'synthetic' as const;

  /**
   * A session of `turns` (in order); the task is the range from the first to the last of them. The
   * fake store of states writes into the session's metadata, as the real one does, so that
   * `statesOf` sees what a row Accept wrote. A synthetic turn (a subagent's result) has no list of
   * its own: only the index knows its paths, and no row of its own.
   */
  async function rangeOf(
    turns: readonly Turn[],
    unlisted: string[] = [],
    reads = true,
    /** `known`: the turns the index knows (a reload, the cap); `metadata`: the states there already. */
    start: { known?: ReadonlySet<string>; metadata?: Json } = {},
  ) {
    const first = turns[0]?.[0] ?? id(1);
    const last = turns[turns.length - 1]?.[0] ?? first;
    const key = first === last ? first : `${first}\u0001${last}`;
    const files = new Map(turns.map(([turn, changed]) => [turn, changed]));
    const { client } = fakeClient((_id, query) => {
      const from = query.from ?? first;
      const until = query.to ?? from;
      const union = new Set<string>();
      for (const [turn, changed] of turns) {
        if (turn >= from && turn <= until) for (const path of changed) union.add(path);
      }
      // A turn of its own lists what its steps changed.
      return [...(query.to === undefined ? (files.get(from) ?? []) : union)].map((path) =>
        diff(path),
      );
    });
    if (start.metadata) {
      apply(ev('session.metadata.updated', { sessionID: 'ses_a', metadata: start.metadata }));
    }
    // The real writer of the states into the session's metadata, as OpenCode would tell it.
    const real = new ReviewStates({
      // Asynchronous, as the real writer is: the change runs after `set` returned.
      update: (sessionID, change) =>
        Promise.resolve().then(() => {
          const next = change(store.session(sessionID)?.metadata ?? {});
          if (next !== undefined) {
            apply(ev('session.metadata.updated', { sessionID, metadata: next }));
          }
        }),
    });
    const set = vi.fn<ReviewStates['set']>((...args) => real.set(...args));
    const review = managerOf(reads ? client : undefined, { states: { set } });
    review.tasks = {
      has: (_sessionID, from, to) => from === first && to === last && first !== last,
      unlisted: (_sessionID, taskKey) => new Set(taskKey === key ? unlisted : []),
    };
    const begin = async (turn: string) => {
      const found = turns.find(([one]) => one === turn);
      if (!found) return;
      startTurn('ses_a', turn, found[2] ?? 'user');
      step('ses_a', [...found[1]]);
      endTurn('ses_a');
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    };
    for (const [turn] of turns) if (!start.known || start.known.has(turn)) await begin(turn);
    return {
      review,
      key,
      set,
      /** The turn starts now (it was not known before). */
      begin,
      /** The metadata of the session now: what a reload would find. */
      metadata: () => store.session('ses_a')?.metadata ?? {},
      /** The row Accept (or Discard) of `paths` under `turn`. */
      row: (turn: string, paths: readonly string[], state: 'accepted' | 'discarded' = 'accepted') =>
        review.setStates('ses_a', turn, new Map(paths.map((path) => [path, state] as const))),
      /** The Discard of the task's row. */
      discard: (paths: readonly string[]) =>
        review.setStates('ses_a', key, new Map(paths.map((path) => [path, 'discarded'] as const))),
      /** The Accept of the task's row (and Accept all). */
      accept: (paths: readonly string[]) =>
        review.setStates('ses_a', key, new Map(paths.map((path) => [path, 'accepted'] as const))),
      /** The state of the task's row. */
      task: (path: string) => review.statesOf('ses_a', key)(path),
      /** The turns the writes since the last `set.mockClear()` went to, the task's key apart. */
      written: () =>
        set.mock.calls
          .map(([, turn]) => turn)
          .filter((turn) => turn !== key)
          .sort(),
      /** The paths written under the task's key since then. */
      ranged: () =>
        set.mock.calls
          .filter(([, turn]) => turn === key)
          .flatMap(([, , , files]) => [...files.keys()]),
    };
  }

  it('1 user turn: the task key is the turn; Accept on its row resolves it (guard)', async () => {
    const env = await rangeOf([[id(1), ['p.ts']]]);
    expect(env.key).toBe(id(1));
    expect(env.task('p.ts')).toBe('unreviewed');
    await env.row(id(1), ['p.ts']);
    expect(env.task('p.ts')).toBe('accepted');
  });

  describe('2 user turns that both changed p', () => {
    const turns: Turn[] = [
      [id(1), ['p.ts']],
      [id(2), ['p.ts']],
    ];

    it('Accept on U1 row only: the task row stays unreviewed', async () => {
      const env = await rangeOf(turns);
      await env.row(id(1), ['p.ts']);
      expect(env.task('p.ts')).toBe('unreviewed');
    });

    it('Accept on U2 row only (the mirror): the task row stays unreviewed', async () => {
      const env = await rangeOf(turns);
      await env.row(id(2), ['p.ts']);
      expect(env.task('p.ts')).toBe('unreviewed');
    });

    it('both rows accepted: accepted', async () => {
      const env = await rangeOf(turns);
      await env.row(id(1), ['p.ts']);
      await env.row(id(2), ['p.ts']);
      expect(env.task('p.ts')).toBe('accepted');
    });

    it('U1 discarded and U2 accepted: discarded', async () => {
      const env = await rangeOf(turns);
      await env.row(id(1), ['p.ts'], 'discarded');
      await env.row(id(2), ['p.ts']);
      expect(env.task('p.ts')).toBe('discarded');
    });

    it.each([
      ['U1', id(1), id(2)],
      ['U2', id(2), id(1)],
    ])(
      'B1: %s discarded on its row, then the task Accept: its discarded stays, the other turn is written, the task row says discarded',
      async (_name, discarded, other) => {
        const env = await rangeOf(turns);
        await env.row(discarded, ['p.ts'], 'discarded');
        expect(env.task('p.ts')).toBe('unreviewed');
        env.set.mockClear();
        await env.accept(['p.ts']);
        expect(env.written()).toEqual([other]);
        expect(env.task('p.ts')).toBe('discarded');
        // The row of the discarded turn still says so.
        expect(env.review.statesOf('ses_a', discarded)('p.ts')).toBe('discarded');
      },
    );

    it('a path only U2 changed: Accept on U1 row is not that file, Accept on U2 row resolves it', async () => {
      const env = await rangeOf([
        [id(1), ['a.ts']],
        [id(2), ['b.ts']],
      ]);
      await env.row(id(1), ['a.ts']);
      expect(env.task('a.ts')).toBe('accepted');
      expect(env.task('b.ts')).toBe('unreviewed');
      await env.row(id(2), ['b.ts']);
      expect(env.task('b.ts')).toBe('accepted');
    });
  });

  describe('U1, subagent result turns S (synthetic) and U2 that all changed p', () => {
    /** U1, `count` synthetic turns, U2. */
    const turnsOf = (count: number): Turn[] => [
      [id(1), ['p.ts']],
      ...Array.from({ length: count }, (_, i): Turn => [id(i + 2), ['p.ts'], S]),
      [id(count + 2), ['p.ts']],
    ];

    it('0 S in between: both rows accepted resolve it (guard)', async () => {
      const env = await rangeOf(turnsOf(0));
      await env.row(id(1), ['p.ts']);
      expect(env.task('p.ts')).toBe('unreviewed');
      await env.row(id(2), ['p.ts']);
      expect(env.task('p.ts')).toBe('accepted');
    });

    it('a path only U1 changed, with S turns that changed other files: Accept on U1 row resolves it (guard)', async () => {
      const env = await rangeOf([
        [id(1), ['p.ts']],
        [id(2), ['q.ts'], S],
        [id(3), ['r.ts']],
      ]);
      await env.row(id(1), ['p.ts']);
      expect(env.task('p.ts')).toBe('accepted');
    });

    it.each([1, 20])(
      '%i S in between: Accept on U1 row and on U2 row leave it unreviewed; an S has no row to accept',
      async (count) => {
        const env = await rangeOf(turnsOf(count));
        await env.row(id(1), ['p.ts']);
        expect(env.task('p.ts')).toBe('unreviewed');
        await env.row(id(count + 2), ['p.ts']);
        expect(env.task('p.ts')).toBe('unreviewed');
        expect(env.review.hasChange('ses_a', id(2), 'p.ts')).toBe(false);
        await expect(env.row(id(2), ['p.ts'])).rejects.toThrow();
        expect(env.task('p.ts')).toBe('unreviewed');
      },
    );

    it.each([1, 20])(
      '%i S in between: the task Accept writes U1, every S and U2, and resolves it',
      async (count) => {
        const env = await rangeOf(turnsOf(count));
        env.set.mockClear();
        await env.accept(['p.ts']);
        expect(env.written()).toEqual(Array.from({ length: count + 2 }, (_, i) => id(i + 1)));
        expect(env.task('p.ts')).toBe('accepted');
      },
    );

    it('1 S in between, U1 and U2 accepted on their rows: the task Accept writes the S turn and resolves it', async () => {
      const env = await rangeOf(turnsOf(1));
      await env.row(id(1), ['p.ts']);
      await env.row(id(3), ['p.ts']);
      env.set.mockClear();
      await env.accept(['p.ts']);
      expect(env.written()).toEqual([id(2)]);
      expect(env.task('p.ts')).toBe('accepted');
    });
  });

  describe('50 user turns with a subagent result turn between each pair, p changed by all', () => {
    // User turns are the odd IDs 1..99, the 49 subagent turns the even ones.
    const turns: Turn[] = Array.from({ length: 99 }, (_, i): Turn =>
      i % 2 === 0 ? [id(i + 1), ['p.ts']] : [id(i + 1), ['p.ts'], S],
    );
    const users = Array.from({ length: 50 }, (_, i) => id(2 * i + 1));

    it('every own row but one accepted: unreviewed; the task Accept writes that one and the 49 subagent turns, and resolves it', async () => {
      const env = await rangeOf(turns);
      for (const user of users) if (user !== id(51)) await env.row(user, ['p.ts']);
      expect(env.task('p.ts')).toBe('unreviewed');
      env.set.mockClear();
      await env.accept(['p.ts']);
      expect(env.written()).toHaveLength(50);
      expect(env.written()).toContain(id(51));
      expect(env.task('p.ts')).toBe('accepted');
    });

    it('B1: Accept all with one discarded turn among the 50: its discarded stays, the task row says discarded', async () => {
      const env = await rangeOf(turns);
      await env.row(id(51), ['p.ts'], 'discarded');
      env.set.mockClear();
      await env.accept(['p.ts']);
      // Every turn but the discarded one, in one burst.
      expect(env.written()).toHaveLength(98);
      expect(env.written()).not.toContain(id(51));
      expect(env.task('p.ts')).toBe('discarded');
      expect(env.review.statesOf('ses_a', id(51))('p.ts')).toBe('discarded');
    });
  });

  it('the fallback stays: a path no turn lists, written under the first turn, is accepted; so is one the task names as unlisted', async () => {
    const env = await rangeOf(
      [
        [id(1), ['a.ts', 'u.ts']],
        [id(2), ['a.ts', 'u.ts']],
      ],
      ['u.ts'],
    );
    // The steps name `u.ts` but no diff lists it (#284): Accept writes it under U1 only, and that
    // is enough, as `setStates` writes it.
    await env.accept(['u.ts']);
    expect(env.written()).toEqual([id(1)]);
    expect(env.task('u.ts')).toBe('accepted');
    // A path no turn lists.
    apply(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: {
          [REVIEW_KEY]: { turns: { [id(1)]: { at: 1, files: { 'n.ts': 'accepted' } } } },
        },
      }),
    );
    expect(env.task('n.ts')).toBe('accepted');
  });

  describe('1,000 paths', () => {
    const all = Array.from({ length: 1000 }, (_, i) => `f${String(i).padStart(4, '0')}.ts`);
    const resolved = (env: { task: (path: string) => string }) =>
      all.filter((path) => env.task(path) === 'accepted').length;

    it.each([
      [0, 1000],
      [1, 999],
      [1000, 0],
    ])(
      'U1 changed 1,000, U2 changed %i of them: Accept of all on U1 row resolves %i task rows; the task Accept all resolves all, with one entry per turn that still lacks a state',
      async (shared, expected) => {
        const env = await rangeOf([
          [id(1), all],
          [id(2), all.slice(0, shared)],
        ]);
        await env.row(id(1), all);
        expect(resolved(env)).toBe(expected);
        env.set.mockClear();
        await env.accept(all);
        expect(resolved(env)).toBe(1000);
        // U1 holds its states already: only U2, once, with the paths it changed.
        expect(env.written()).toEqual(shared === 0 ? [] : [id(2)]);
        expect(env.set.mock.calls.find(([, turn]) => turn === id(2))?.[3].size ?? 0).toBe(shared);
        // The task-level entries: every path once.
        expect(env.ranged()).toHaveLength(1000);
      },
    );

    it('a first turn with more paths than the index keeps and no cached list: the fallback rule applies (documented limit)', async () => {
      const many = Array.from({ length: 2001 }, (_, i) => `g${String(i).padStart(4, '0')}.ts`);
      // No client: no turn is read, so no list is cached (the index alone, capped at 2,000 paths).
      const env = await rangeOf(
        [
          [id(1), many],
          [id(2), many],
        ],
        [],
        false,
      );
      const kept = 'g0000.ts';
      const lost = 'g2000.ts';
      apply(
        ev('session.metadata.updated', {
          sessionID: 'ses_a',
          metadata: {
            [REVIEW_KEY]: {
              turns: { [id(1)]: { at: 1, files: { [kept]: 'accepted', [lost]: 'accepted' } } },
            },
          },
        }),
      );
      // The index lists `kept` under U1 and under U2: U2 has no state.
      expect(env.task(kept)).toBe('unreviewed');
      // The index does not list `lost` under U1 (past its cap): U1's state alone decides.
      expect(env.task(lost)).toBe('accepted');
    });

    it('past the cap in U1 while U2 (known) lists the path: U1 is a lister by its state, U2 has none: unreviewed (M1)', async () => {
      const many = Array.from({ length: 2001 }, (_, i) => `g${String(i).padStart(4, '0')}.ts`);
      const env = await rangeOf(
        [
          [id(1), many],
          [id(2), ['g2000.ts']],
        ],
        [],
        false,
      );
      apply(
        ev('session.metadata.updated', {
          sessionID: 'ses_a',
          metadata: {
            [REVIEW_KEY]: { turns: { [id(1)]: { at: 1, files: { 'g2000.ts': 'accepted' } } } },
          },
        }),
      );
      // U1 does not list g2000.ts any more (past its cap) but holds a state for it, so it is one of
      // the turns that changed it; U2 lists it without one.
      expect(env.task('g2000.ts')).toBe('unreviewed');
    });
  });

  describe('task-level states (the owner decision on M1 and M2 of review 1 of #305)', () => {
    const both: Turn[] = [
      [id(1), ['p.ts']],
      [id(2), ['p.ts']],
    ];
    /** What a reload finds: the metadata only, the index knows `known` and the cache nothing. */
    function reload(metadata: Json): void {
      manager?.dispose();
      manager = undefined;
      store = new SessionStore(log);
      apply(created('ses_a'));
      apply(ev('session.metadata.updated', { sessionID: 'ses_a', metadata }));
    }

    it('M1: accepted on U1 row, then U1 leaves the index (a reload, the cap) and U2 lists p: unreviewed, U2 accepted: accepted', async () => {
      const first = await rangeOf(both);
      await first.row(id(1), ['p.ts']);
      expect(first.task('p.ts')).toBe('unreviewed');
      const metadata = first.metadata();
      reload(metadata);
      const env = await rangeOf(both, [], true, { known: new Set([id(2)]), metadata });
      expect(env.task('p.ts')).toBe('unreviewed');
      await env.row(id(2), ['p.ts']);
      expect(env.task('p.ts')).toBe('accepted');
    });

    /** Three user turns that all changed p; the middle one can be unknown (the index's cap, a reload). */
    const three: Turn[] = [...both, [id(3), ['p.ts']]];
    const ends = new Set([id(1), id(3)]);

    it('M2: a task Accept while a turn between is unknown, then it is known and lists p: stays accepted', async () => {
      const env = await rangeOf(three, [], true, { known: ends });
      await env.accept(['p.ts']);
      expect(env.written()).toEqual([id(1), id(3)]);
      expect(env.ranged()).toEqual(['p.ts']);
      expect(env.task('p.ts')).toBe('accepted');
      await env.begin(id(2));
      expect(env.task('p.ts')).toBe('accepted');
      // The unknown turn's own row has no state of its own, as it was not known then.
      expect(env.review.statesOf('ses_a', id(2))('p.ts')).toBe('unreviewed');
    });

    it('a task Accept survives a reload: the metadata alone, no turn known, says accepted', async () => {
      const first = await rangeOf(three, [], true, { known: ends });
      await first.accept(['p.ts']);
      const metadata = first.metadata();
      reload(metadata);
      const env = await rangeOf(three, [], false, { known: new Set(), metadata });
      expect(env.task('p.ts')).toBe('accepted');
      expect(env.task('q.ts')).toBe('unreviewed');
    });

    it('a task Discard after a task Accept: the task row says discarded, so do the turns', async () => {
      const env = await rangeOf(both);
      await env.accept(['p.ts']);
      expect(env.task('p.ts')).toBe('accepted');
      await env.discard(['p.ts']);
      expect(env.task('p.ts')).toBe('discarded');
      expect(env.review.statesOf('ses_a', id(1))('p.ts')).toBe('discarded');
      expect(env.review.statesOf('ses_a', id(2))('p.ts')).toBe('discarded');
      // A task Accept after it does not take the discard back (B1).
      await env.accept(['p.ts']);
      expect(env.task('p.ts')).toBe('discarded');
    });

    it('a per-turn Discard after a task Accept: the task row says discarded; B1 holds for a second task Accept', async () => {
      const env = await rangeOf(both);
      await env.accept(['p.ts']);
      await env.row(id(1), ['p.ts'], 'discarded');
      expect(env.task('p.ts')).toBe('discarded');
      expect(env.review.statesOf('ses_a', id(2))('p.ts')).toBe('accepted');
      await env.accept(['p.ts']);
      expect(env.task('p.ts')).toBe('discarded');
      expect(env.review.statesOf('ses_a', id(1))('p.ts')).toBe('discarded');
    });

    it('a per-turn Discard after a task Accept that the turn did not know: the row still says discarded', async () => {
      const env = await rangeOf(three, [], true, { known: ends });
      await env.accept(['p.ts']);
      await env.begin(id(2));
      await env.row(id(2), ['p.ts'], 'discarded');
      expect(env.task('p.ts')).toBe('discarded');
    });

    it('an old record without task-level entries reads by the turns: both written resolve it; the first turn alone, the only one that lists it, resolves it', async () => {
      const metadata = (turns: Record<string, string[]>): Json => ({
        [REVIEW_KEY]: {
          turns: Object.fromEntries(
            Object.entries(turns).map(([turn, paths], i) => [
              turn,
              { at: i + 1, files: Object.fromEntries(paths.map((path) => [path, 'accepted'])) },
            ]),
          ),
        },
      });
      const bothDone = await rangeOf(both, [], true, {
        metadata: metadata({ [id(1)]: ['p.ts'], [id(2)]: ['p.ts'] }),
      });
      expect(bothDone.task('p.ts')).toBe('accepted');
      reload({});
      const onlyFirst = await rangeOf(both, [], true, {
        metadata: metadata({ [id(1)]: ['p.ts'] }),
      });
      expect(onlyFirst.task('p.ts')).toBe('unreviewed');
      reload({});
      // A path no turn lists, written under the first turn by a version before this one.
      const fallback = await rangeOf(both, [], true, { metadata: metadata({ [id(1)]: ['n.ts'] }) });
      expect(fallback.task('n.ts')).toBe('accepted');
    });

    describe('Undo of a task Discard (the real states, #293)', () => {
      const entries = (
        env: Awaited<ReturnType<typeof rangeOf>>,
        before: readonly { turn: string; state: 'unreviewed' | 'accepted' | 'discarded' }[],
      ) => before.map(({ turn, state }) => ({ turn, path: 'p.ts', state }));

      it('Accept, Discard, then the restore of `accepted`: the task row and both turns say accepted again', async () => {
        const env = await rangeOf(both);
        await env.accept(['p.ts']);
        await env.discard(['p.ts']);
        expect(env.task('p.ts')).toBe('discarded');
        // Without `restore` the Accept leaves a discarded alone (B1 of review 1).
        await env.accept(['p.ts']);
        expect(env.task('p.ts')).toBe('discarded');
        await env.review.setStates('ses_a', env.key, new Map([['p.ts', 'accepted']]), {
          restore: true,
        });
        expect(env.task('p.ts')).toBe('accepted');
        expect(env.review.statesOf('ses_a', id(1))('p.ts')).toBe('accepted');
        expect(env.review.statesOf('ses_a', id(2))('p.ts')).toBe('accepted');
      });

      it('M1: U1 accepted on its row, U2 not: the states before are one per turn and the task; the restore puts exactly those back', async () => {
        const env = await rangeOf(both);
        await env.row(id(1), ['p.ts']);
        const before = env.review.statesBefore('ses_a', env.key, 'p.ts');
        expect(before).toEqual([
          { turn: env.key, state: 'unreviewed' },
          { turn: id(1), state: 'accepted' },
          { turn: id(2), state: 'unreviewed' },
        ]);
        await env.discard(['p.ts']);
        expect(env.task('p.ts')).toBe('discarded');
        await env.review.restoreStates('ses_a', entries(env, before));
        expect(env.review.statesOf('ses_a', id(1))('p.ts')).toBe('accepted');
        expect(env.review.statesOf('ses_a', id(2))('p.ts')).toBe('unreviewed');
        expect(env.task('p.ts')).toBe('unreviewed');
      });

      it('a task Accepted before the Discard: the states before include the task-level one; one turn, an unlisted path and a path no turn lists', async () => {
        const env = await rangeOf(both, ['u.ts']);
        await env.accept(['p.ts']);
        expect(env.review.statesBefore('ses_a', env.key, 'p.ts')).toEqual([
          { turn: env.key, state: 'accepted' },
          { turn: id(1), state: 'accepted' },
          { turn: id(2), state: 'accepted' },
        ]);
        // A turn's own row: its state alone.
        expect(env.review.statesBefore('ses_a', id(1), 'p.ts')).toEqual([
          { turn: id(1), state: 'accepted' },
        ]);
        // An unlisted path and one no turn lists go to `from` alone.
        expect(env.review.statesBefore('ses_a', env.key, 'u.ts')).toEqual([
          { turn: env.key, state: 'unreviewed' },
          { turn: id(1), state: 'unreviewed' },
        ]);
      });

      it('0 and 1 entries: nothing written for none, one entry for one', async () => {
        const env = await rangeOf(both);
        env.set.mockClear();
        await env.review.restoreStates('ses_a', []);
        expect(env.set).not.toHaveBeenCalled();
        await env.review.restoreStates('ses_a', [{ turn: id(1), path: 'p.ts', state: 'accepted' }]);
        expect(env.written()).toEqual([id(1)]);
      });
    });

    it('N2: resolvesTask is true only where the entry resolves a row that was open: not one already accepted by the task, not one a turn discarded', async () => {
      const env = await rangeOf(three, [], true, { known: ends });
      expect(env.review.resolvesTask('ses_a', env.key, id(1), 'p.ts')).toBe(false);
      await env.accept(['p.ts']);
      await env.begin(id(2));
      // The task row is accepted already (the task-level state): nothing left to resolve.
      expect(env.task('p.ts')).toBe('accepted');
      expect(env.review.resolvesTask('ses_a', env.key, id(2), 'p.ts')).toBe(false);
      // A path only one turn lists: that turn resolves it while open.
      const one = await rangeOf([
        [id(1), ['a.ts']],
        [id(2), ['b.ts']],
      ]);
      expect(one.review.resolvesTask('ses_a', one.key, id(1), 'a.ts')).toBe(true);
      await one.row(id(1), ['a.ts']);
      expect(one.review.resolvesTask('ses_a', one.key, id(1), 'a.ts')).toBe(false);
    });

    it("M2: a task whose last user turn changes reads by its turns: the old range's task-level state no longer counts (pinned)", async () => {
      const env = await rangeOf(three, [], true, { known: ends });
      await env.accept(['p.ts']);
      await env.begin(id(2));
      expect(env.task('p.ts')).toBe('accepted');
      // The same task, now ending at the middle turn: its own key, no task-level state.
      const merged = `${id(1)}\u0001${id(2)}`;
      expect(env.review.statesOf('ses_a', merged)('p.ts')).toBe('unreviewed');
      // The turn U2 has no state of its own, as it was unknown at the task Accept.
      expect(env.review.statesOf('ses_a', id(1))('p.ts')).toBe('accepted');
    });

    it('a task Accept of 0 and 1 paths: no task-level entry, one entry', async () => {
      const env = await rangeOf(both);
      env.set.mockClear();
      await env.accept([]);
      expect(env.set).not.toHaveBeenCalled();
      await env.accept(['p.ts']);
      expect(env.ranged()).toEqual(['p.ts']);
    });
  });

  describe('resolvesTask (the modal of a user turn row, #286)', () => {
    const both: Turn[] = [
      [id(1), ['p.ts']],
      [id(2), ['p.ts']],
    ];

    it('both turns list p: false for either row; once the other turn is accepted: true', async () => {
      const env = await rangeOf(both);
      expect(env.review.resolvesTask('ses_a', env.key, id(1), 'p.ts')).toBe(false);
      expect(env.review.resolvesTask('ses_a', env.key, id(2), 'p.ts')).toBe(false);
      await env.row(id(2), ['p.ts']);
      expect(env.review.resolvesTask('ses_a', env.key, id(1), 'p.ts')).toBe(true);
      // U2's own row is accepted already: U1 is still open.
      expect(env.review.resolvesTask('ses_a', env.key, id(2), 'p.ts')).toBe(false);
    });

    it('a path only one turn lists: that turn resolves it', async () => {
      const env = await rangeOf([
        [id(1), ['p.ts']],
        [id(2), ['q.ts']],
      ]);
      expect(env.review.resolvesTask('ses_a', env.key, id(1), 'p.ts')).toBe(true);
      expect(env.review.resolvesTask('ses_a', env.key, id(2), 'q.ts')).toBe(true);
    });

    it('a subagent result turn between: the user turns alone never resolve it', async () => {
      const env = await rangeOf([
        [id(1), ['p.ts']],
        [id(2), ['p.ts'], S],
        [id(3), ['p.ts']],
      ]);
      await env.row(id(3), ['p.ts']);
      expect(env.review.resolvesTask('ses_a', env.key, id(1), 'p.ts')).toBe(false);
    });

    it('the task key resolves it; a one-turn task is its own turn', async () => {
      const env = await rangeOf(both);
      expect(env.review.resolvesTask('ses_a', env.key, env.key, 'p.ts')).toBe(true);
      const one = await rangeOf([[id(1), ['p.ts']]]);
      expect(one.review.resolvesTask('ses_a', id(1), id(1), 'p.ts')).toBe(true);
    });

    it('N1: false where another turn is discarded: the task row would say discarded, not accepted', async () => {
      const env = await rangeOf(both);
      await env.row(id(1), ['p.ts'], 'discarded');
      expect(env.review.resolvesTask('ses_a', env.key, id(2), 'p.ts')).toBe(false);
    });

    it('a turn with no entry that the index does not know (the `at` falls back to now): it counts as a turn of the range, resolves nothing that is open', async () => {
      const env = await rangeOf(both);
      // `msg_t001b` lies in the range but the manager has no record of it: its entry is a turn of
      // the range that left the index and the cache (R2-4); U1 and U2 still lack theirs.
      expect(env.review.resolvesTask('ses_a', env.key, 'msg_t001b', 'p.ts')).toBe(false);
      await env.row(id(1), ['p.ts']);
      // One turn still open: the unknown one does not resolve it either.
      expect(env.review.resolvesTask('ses_a', env.key, 'msg_t001b', 'p.ts')).toBe(false);
      // The last open turn resolves it.
      expect(env.review.resolvesTask('ses_a', env.key, id(2), 'p.ts')).toBe(true);
    });

    it('writes nothing and leaves the states as they were', async () => {
      const env = await rangeOf(both);
      env.set.mockClear();
      env.review.resolvesTask('ses_a', env.key, id(1), 'p.ts');
      expect(env.set).not.toHaveBeenCalled();
      expect(env.task('p.ts')).toBe('unreviewed');
      expect(env.review.statesOf('ses_a', id(1))('p.ts')).toBe('unreviewed');
    });

    it('after dispose: false', async () => {
      const env = await rangeOf(both);
      env.review.dispose();
      expect(env.review.resolvesTask('ses_a', env.key, env.key, 'p.ts')).toBe(false);
      expect(env.review.resolvesTask('ses_a', env.key, id(1), 'p.ts')).toBe(false);
    });
  });
});

describe("a subagent's turns a task took (#303, review 1 M8: TaskLookup.knows)", () => {
  it('after a reload (no index, no history) a turn the summary knows is known; any other, and a root’s, is not', () => {
    const { client } = fakeClient(() => [diff('a.ts')]);
    const knows = vi.fn(
      (sessionID: string, turn: string) => turn === 'msg_c1' || turn === 'msg_u1',
    );
    const review = managerOf(client);
    review.tasks = { has: () => false, unlisted: () => new Set(), knows };
    apply(created('ses_c', { parentID: 'ses_a' }));
    expect(review.hasChange('ses_c', 'msg_c1', 'a.ts')).toBe(true);
    expect(review.hasChange('ses_c', 'msg_c2', 'a.ts')).toBe(false);
    // A root's turns are never known so: its index or history must have them.
    expect(review.hasChange('ses_a', 'msg_u1', 'a.ts')).toBe(false);
    // Without the summary's answer the subagent's turn is unknown too.
    review.tasks = { has: () => false, unlisted: () => new Set() };
    expect(review.hasChange('ses_c', 'msg_c1', 'a.ts')).toBe(false);
  });
});
