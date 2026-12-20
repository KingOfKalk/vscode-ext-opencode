// SPEC-CHG-06, SPEC-CHG-10, FR-CHG-10, -11, -16 (#235): the task result at the end of a task and
// the session's wait for review. Which turns a task takes (one user turn, several, a subagent's
// result between and after them), its record (written in both modes, at most 100), where its result
// shows, the flag (set at task end, rebuilt from the records after a reload without a diff read,
// cleared when everything is resolved, on "None", by a staged revert, a commit, another window),
// and Accept all and Discard all; the subagents' changes a task takes in (#303), also of one deleted
// before the task end (#323). A fake store and manager, the real ReviewStates.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import { OpenCodeError } from '../../src/api/errors';
import type { Json } from '../../src/api/json';
import { MAX_VIEW_CHANGES, type ViewChange } from '../../src/chat/protocol';
import type { ReviewMode } from '../../src/permissions/modes';
import type { Change, TurnChanges } from '../../src/review/manager';
import {
  MAX_AGAIN_PATHS,
  MAX_DROPPED_SOURCES,
  MAX_REVIEW_ENTRIES,
  MAX_REVIEW_TASKS,
  MAX_TASK_SUBAGENTS,
  REVIEW_KEY,
  ReviewStates,
  reviewOf,
  withStates,
  type ReviewState,
  type StoredReview,
} from '../../src/review/states';
import {
  CHECK_TIMEOUT_MS,
  historyDeps,
  type HistoryPage,
  MAX_CALL_DEPTH,
  MAX_CALL_PAGES,
  MAX_CALL_SESSIONS,
  MAX_KEPT_DELETED,
  MAX_DROP_READS,
  MAX_RESTORED_CHECKS,
  MAX_REVERT_CHECKS,
  MAX_PENDING_TASKS,
  MAX_SEEN_TASKS,
  placementOf,
  type SummaryStore,
  TASK_START_SLACK_MS,
  TaskResults,
} from '../../src/review/summary';
import { type Message, type SessionRecord, type ToolPart, turnsOf } from '../../src/store/model';
import {
  type Flag,
  type CommittedRevert,
  type IndexedTurn,
  MAX_INDEXED_PATHS,
  type SteppedFiles,
  type StoreChange,
} from '../../src/store/state';
import { SessionStore, UNKNOWN_TURN } from '../../src/store/store';
import { MAX_SESSIONS } from '../../src/api/client';

const RANGE = '\u0001';

/** A store of plain objects: sessions, their messages, the review index, the flags. */
class FakeStore implements SummaryStore {
  readonly records = new Map<string, SessionRecord>();
  readonly turns = new Map<string, IndexedTurn[]>();
  readonly history = new Map<string, Message[]>();
  /** The cursor of an older page of the history, by session (review 2 of #322, R2-M2). */
  readonly older = new Map<string, string>();
  readonly flags = new Set<string>();
  readonly listeners = new Set<(change: StoreChange) => void>();
  readonly flagSets: { id: string; on: boolean }[] = [];

  add(id: string, extra: Partial<SessionRecord> = {}): void {
    this.records.set(id, {
      id,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      archived: false,
      metadata: {},
      time: { created: 1, updated: 1 },
      ...extra,
    });
  }
  session(id: string) {
    return this.records.get(id);
  }
  sessions() {
    return [...this.records.values()];
  }
  messages(id: string) {
    return this.history.get(id) ?? [];
  }
  olderCursor(id: string) {
    return this.older.get(id);
  }
  reviewTurns(id: string) {
    return this.turns.get(id) ?? [];
  }
  /** The subagents of a session at any depth, deepest first (#303), with their depth (#348). */
  descendants(id: string) {
    const found: { id: string; depth?: number }[] = [];
    const walk = (parent: string, depth: number) => {
      for (const record of this.records.values()) {
        if (record.parentID !== parent) continue;
        walk(record.id, depth + 1);
        found.push(this.depths ? { id: record.id, depth } : { id: record.id });
      }
    };
    walk(id, 1);
    return found;
  }
  /** Whether `descendants` names the depths (as `SessionStore` does; #348, N3). */
  depths = true;
  /** The session, its parent and so on to its root (#303). */
  ancestry(id: string) {
    const chain = [id];
    let parent = this.records.get(id)?.parentID;
    while (parent !== undefined && !chain.includes(parent)) {
      chain.push(parent);
      parent = this.records.get(parent)?.parentID;
    }
    return chain;
  }
  hasFlag(id: string, flag: Flag) {
    return this.flags.has(`${id}/${flag}`);
  }
  setFlag(id: string, flag: Flag, on: boolean) {
    this.flagSets.push({ id, on });
    if (on) this.flags.add(`${id}/${flag}`);
    else this.flags.delete(`${id}/${flag}`);
  }
  onDidChange(listener: (change: StoreChange) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  /**
   * A change of the sessions `ids` (a metadata update, a revert staged), or a commit; `files`: the
   * absolute files of `filesystem.changed`; `stepped`: the steps that ended in the change (#334).
   */
  emit(
    ids: string[],
    committed: CommittedRevert[] = [],
    files: string[] = [],
    stepped: SteppedFiles[] = [],
  ): void {
    const change = {
      kinds: new Set(['sessions']),
      sessionIDs: new Set(ids),
      reset: false,
      withdrawn: { permissions: [], forms: [] },
      settled: [],
      settledForms: [],
      filesystem: files.map((file) => ({ file, event: 'change' })),
      committed,
      stepped,
    } as unknown as StoreChange;
    for (const listener of [...this.listeners]) listener(change);
  }
  metadata(id: string): Json {
    return this.records.get(id)?.metadata ?? {};
  }
  setMetadata(id: string, metadata: Json): void {
    const record = this.records.get(id);
    if (record) this.records.set(id, { ...record, metadata });
    this.emit([id]);
  }
}

const indexed = (
  id: string,
  at: number,
  paths: string[] = [],
  extra: Partial<IndexedTurn> = {},
): IndexedTurn => ({
  id,
  at,
  open: false,
  paths: new Set(paths),
  more: 0,
  steps: new Set(),
  ...extra,
});

const change = (path: string, extra: Partial<Change> = {}): Change => ({
  path,
  kind: 'modified',
  added: 1,
  removed: 1,
  binary: false,
  truncated: false,
  ...extra,
});

const paths = (count: number, prefix = 'f') =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i)}.ts`);

/** A manager with a cache of lists by key; states come from the metadata under `from`. */
function fakeReview(store: FakeStore) {
  const cached = new Map<string, TurnChanges>();
  const reads: string[] = [];
  const listeners = new Set<(sessionID: string, turn: string) => void>();
  const fromOf = (key: string) => key.split(RANGE)[0] ?? key;
  /**
   * The rule of the manager (#293): a task-level state (`ranges`) decides; else a task's path is
   * resolved when every turn of the range that changed it has a state, `from` one of them. A turn
   * changed a path when its list (`set` under the turn's own key) or the index's paths
   * (`store.turns`) have it, or it holds a state for it.
   * Not here: the turns that left the index and the cache but hold a state (R2-4), the task's
   * unlisted paths and the index cap (the manager's tests cover them).
   */
  const statesOf =
    (sessionID: string, key: string, review: StoredReview = reviewOf(store.metadata(sessionID))) =>
    (path: string): ReviewState => {
      const from = fromOf(key);
      const to = key.split(RANGE)[1];
      const own = review.turns[from]?.files[path] ?? 'unreviewed';
      if (to === undefined) return own;
      const listing = new Set<string>();
      for (const [turn, entry] of cached) {
        if (entry.changes.some((one) => one.path === path)) listing.add(turn);
      }
      for (const turn of store.reviewTurns(sessionID)) {
        if (turn.paths.has(path)) listing.add(turn.id);
      }
      for (const [turn, stored] of Object.entries(review.turns)) {
        if (path in stored.files) listing.add(turn);
      }
      const listers = [...listing].filter(
        (turn) => !turn.includes(RANGE) && turn >= from && turn <= to,
      );
      const task = review.ranges[key]?.files[path];
      const states = listers.map((turn) => review.turns[turn]?.files[path] ?? 'unreviewed');
      if (task === 'discarded' || states.includes('discarded')) return 'discarded';
      if (task === 'accepted') return 'accepted';
      if (states.length === 0) return 'unreviewed';
      return states.includes('unreviewed') ? 'unreviewed' : 'accepted';
    };
  /** Whether `turn`'s Accept of `path` resolves the task `key`: `statesOf` with that entry added. */
  const resolvesTask = (sessionID: string, key: string, turn: string, path: string): boolean => {
    const review = reviewOf(store.metadata(sessionID));
    const added: StoredReview = {
      ...review,
      turns: {
        ...review.turns,
        [turn]: { at: 1, files: { ...review.turns[turn]?.files, [path]: 'accepted' as const } },
      },
    };
    // As the manager's: a row that was open and that the entry accepts.
    return (
      statesOf(sessionID, key, review)(path) === 'unreviewed' &&
      statesOf(sessionID, key, added)(path) === 'accepted'
    );
  };
  /** The views that may read (`viewChanges`): a view sent again must not (review 1, I2). */
  const viewReads: string[] = [];
  const viewOf = (sessionID: string, key: string) => {
    const entry = cached.get(key);
    if (!entry) return undefined;
    const state = statesOf(sessionID, key);
    const files: ViewChange[] = entry.changes.slice(0, MAX_VIEW_CHANGES).map((one) => ({
      path: one.path,
      kind: one.kind,
      added: one.added,
      removed: one.removed,
      state: state(one.path),
      ...(one.binary ? { binary: true as const } : {}),
    }));
    const more = entry.changes.length - files.length;
    return { state: entry.state, files, ...(more > 0 ? { moreChanges: more } : {}) };
  };
  return {
    cached,
    reads,
    viewReads,
    set(sessionID: string, key: string, changes: Change[], state: TurnChanges['state'] = 'ready') {
      cached.set(key, { sessionID, turn: key, state, changes, final: true, reading: false });
    },
    changes: vi.fn((_sessionID: string, key: string) => {
      reads.push(key);
      return cached.get(key);
    }),
    cachedChanges: (_sessionID: string, key: string) => cached.get(key),
    statesOf,
    resolvesTask,
    viewChanges: (sessionID: string, key: string) => {
      viewReads.push(key);
      return viewOf(sessionID, key);
    },
    peekChanges: (sessionID: string, key: string) => viewOf(sessionID, key),
    emit(sessionID: string, key: string) {
      for (const listener of [...listeners]) listener(sessionID, key);
    },
    wholeChanges: (_sessionID: string, key: string) => Promise.resolve(cached.get(key)?.changes),
    listed: (_sessionID: string, key: string) => Promise.resolve(cached.get(key)?.changes),
    nameNow: vi.fn(() => Promise.resolve()),
    running: vi.fn<(sessionID: string, turn: string) => boolean>(() => false),
    onDidChange(listener: (sessionID: string, turn: string) => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
}

/** The writer of the metadata: read, change, write into the store (and tell, as OpenCode's event would). */
function fakeWriter(store: FakeStore) {
  const writes: Json[] = [];
  return {
    writes,
    update(sessionID: string, change: (metadata: Json) => Json | undefined): Promise<void> {
      return Promise.resolve().then(() => {
        const next = change(store.metadata(sessionID));
        if (next === undefined) return;
        writes.push(next);
        store.setMetadata(sessionID, next);
      });
    },
  };
}

let results: TaskResults | undefined;
afterEach(() => {
  results?.dispose();
  results = undefined;
});

function setup(
  options: {
    mode?: ReviewMode;
    metadata?: Json;
    confirm?: boolean;
    busy?: boolean;
    choice?: string;
    /** No modal to ask with (`choose` left out). */
    noChoose?: boolean;
    /** The display language (default `en`). */
    language?: string;
    /** `SummaryDeps.platform` (#339, R2-N3); left out: `process.platform`. */
    platform?: NodeJS.Platform;
    /** `SummaryActions.outOfFile` (#332); left out: none. */
    outOfFile?: (
      rootID: string,
      rootKey: string,
      changes: readonly { session?: string; turn: string; path: string }[],
    ) => Promise<boolean[]>;
    /** `SummaryDeps.history` (#341); left out: none. */
    history?: (sessionID: string, cursor?: string) => Promise<HistoryPage | undefined>;
    /** `SummaryDeps.sessionExists` (#341); left out: none. */
    sessionExists?: (sessionID: string) => Promise<boolean | undefined>;
  } = {},
) {
  const store = new FakeStore();
  store.add('ses_a', { metadata: options.metadata ?? {} });
  const review = fakeReview(store);
  const writer = fakeWriter(store);
  const states = new ReviewStates(writer);
  let mode: ReviewMode = options.mode ?? 'perTask';
  const accepted: { session?: string; turn: string; path: string }[][] = [];
  const discarded: {
    changes: { session?: string; turn: string; path: string }[];
    skipped: readonly string[];
  }[] = [];
  const asked: { message: string; detail: string; action: string }[] = [];
  const infos: string[] = [];
  const chosen: { message: string; detail: string; actions: string[] }[] = [];
  let now = 1_000_000;
  /** The watch of the workspace's files (#339): its listeners, and how often it started. */
  const watch = {
    listeners: new Set<(file: string) => void>(),
    started: 0,
    fire: (file: string) => {
      for (const listener of [...watch.listeners]) listener(file);
    },
  };
  const summary = new TaskResults({
    store,
    review,
    states,
    mode: () => mode,
    actions: {
      accept: (sessionID, changes) => {
        accepted.push([...changes]);
        // By session and key (#303: a subagent's changes go to its own session).
        const groups = new Map<
          string,
          { session: string; turn: string; files: Map<string, 'accepted'> }
        >();
        for (const one of changes) {
          const session = one.session ?? sessionID;
          const id = `${session}\u0000${one.turn}`;
          const group = groups.get(id) ?? { session, turn: one.turn, files: new Map() };
          group.files.set(one.path, 'accepted');
          groups.set(id, group);
        }
        // A task's key (#293): the first turn's entry and the task-level one (not every turn's).
        return Promise.all(
          [...groups.values()].flatMap(({ session, turn, files }) => [
            states.set(session, turn.split(RANGE)[0] ?? '', 1, files),
            ...(turn.includes(RANGE) ? [states.set(session, turn, 1, files)] : []),
          ]),
        ).then(() => undefined);
      },
      discard: (_sessionID, changes, opts) => {
        discarded.push({ changes: [...changes], skipped: opts?.batch?.skipped ?? [] });
        return Promise.resolve();
      },
      ...(options.outOfFile ? { outOfFile: options.outOfFile } : {}),
    },
    confirm: (message, detail, action) => {
      asked.push({ message, detail, action });
      return Promise.resolve(options.confirm ?? true);
    },
    ...(options.noChoose === true
      ? {}
      : {
          choose: (message: string, detail: string, actions: readonly string[]) => {
            chosen.push({ message, detail, actions: [...actions] });
            return Promise.resolve(options.choice);
          },
        }),
    treeBusy: () => options.busy ?? false,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.history ? { history: options.history } : {}),
    ...(options.sessionExists ? { sessionExists: options.sessionExists } : {}),
    watchFiles: (listener) => {
      watch.listeners.add(listener);
      watch.started++;
      return { dispose: () => watch.listeners.delete(listener) };
    },
    info: (message) => infos.push(message),
    log: { debug: vi.fn(), warn: vi.fn() },
    t: (message, ...args) =>
      message.replace(/\{(\d+)\}/g, (_, i: string) => String(args[Number(i)])),
    language: options.language ?? 'en',
    now: () => now,
    defer: (run) => queueMicrotask(run),
  });
  results = summary;
  states.finish = (sessionID, metadata) => summary.finish(sessionID, metadata);
  return {
    store,
    review,
    writer,
    summary,
    accepted,
    discarded,
    asked,
    infos,
    chosen,
    watch,
    states,
    setMode: (next: ReviewMode) => {
      mode = next;
      summary.refreshAll();
    },
    tick: (ms: number) => {
      now += ms;
    },
  };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const flagged = (store: FakeStore) => store.hasFlag('ses_a', 'review');
const tasks = (store: FakeStore) => reviewOf(store.metadata('ses_a')).tasks;

describe('the task of a task end (SPEC-CHG-10)', () => {
  it('one user turn: its own entry, a record without `to`, the flag at once in "Per task"', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    const news: boolean[] = [];
    const set = store.setFlag.bind(store);
    store.setFlag = (id, flag, on) => {
      news.push(summary.reviewNews(id));
      set(id, flag, on);
    };
    summary.ended('ses_a', 100);
    // Set at once, as news to the notifier, before the read.
    expect(flagged(store)).toBe(true);
    expect(news[0]).toBe(true);
    expect(review.reads).toEqual(['msg_u1']);
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000 } });
    expect(summary.reviewNews('ses_a')).toBe(false);
  });

  it('user, subagent result, user: one range read from the first to the last user turn', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [
      indexed('msg_u1', 100, ['a.ts']),
      indexed('msg_s1', 110, ['b.ts'], { synthetic: true }),
      indexed('msg_u2', 120, ['c.ts']),
    ]);
    summary.ended('ses_a', 100);
    expect(review.reads).toEqual([`msg_u1${RANGE}msg_u2`]);
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000, to: 'msg_u2' } });
    expect(summary.has('ses_a', 'msg_u1', 'msg_u2')).toBe(true);
    expect(summary.has('ses_a', 'msg_u1', 'msg_s1')).toBe(false);
    // The subagent's turn between is in the range: no row of its own.
    expect(summary.unlisted('ses_a', `msg_u1${RANGE}msg_u2`).size).toBe(0);
  });

  it('a task that ends in a subagent result: its paths are rows of their own, at most MAX_VIEW_CHANGES', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [
      indexed('msg_u1', 100, ['a.ts']),
      indexed('msg_s1', 110, paths(MAX_VIEW_CHANGES + 5, 'g'), { synthetic: true }),
    ]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    expect(summary.unlisted('ses_a', 'msg_u1').size).toBe(MAX_VIEW_CHANGES);
    const view = summary.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
    expect(view.files).toHaveLength(1);
    // The rows past MAX_VIEW_CHANGES are counted, not shown.
    expect((view.unlisted?.length ?? 0) + view.files.length).toBe(MAX_VIEW_CHANGES);
    expect(view.moreChanges).toBe(1);
    expect(view.unresolved).toBe(MAX_VIEW_CHANGES + 1);
  });

  it('no user turn (a message straight to a subagent), or no turn at all: no record, no flag', async () => {
    const { store, summary } = setup();
    summary.ended('ses_a', 100);
    store.turns.set('ses_a', [indexed('msg_s1', 100, ['a.ts'], { synthetic: true })]);
    summary.ended('ses_a', 100);
    await settle();
    expect(tasks(store)).toEqual({});
    expect(summary.tasksOf('ses_a')).toEqual([]);
  });

  it('turns that named no path: the record is done at once, no flag', async () => {
    const { store, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    // Not "waits for review" to the detector (review 1, B1).
    expect(summary.ended('ses_a', 100)).toBe(false);
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000, done: true } });
    expect(flagged(store)).toBe(false);
    // Not even for a moment, before the record with `done` is read back (B1).
    expect(store.flagSets.filter((set) => set.on)).toEqual([]);
  });

  it('a task with files says it waits for review; in "None" it does not', () => {
    const { store, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    expect(summary.ended('ses_a', 100)).toBe(true);
    const none = setup({ mode: 'none' });
    none.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    expect(none.summary.ended('ses_a', 100)).toBe(false);
  });

  it('M2: turns still unnamed after a naming that waits: recorded once they have names', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed(UNKNOWN_TURN, 100, ['a.ts'])]);
    summary.ended('ses_a', 100);
    await settle();
    // The naming waited (a failure a moment ago): no record yet, the task is not lost.
    expect(review.nameNow).toHaveBeenCalled();
    expect(tasks(store)).toEqual({});
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    store.emit(['ses_a']);
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000 } });
    expect(flagged(store)).toBe(true);
  });

  it('R2-1: a change of the root while the names wait keeps the flag: it is set once', async () => {
    const { store, summary } = setup();
    store.turns.set('ses_a', [indexed(UNKNOWN_TURN, 100, ['a.ts'])]);
    expect(summary.ended('ses_a', 100)).toBe(true);
    await settle();
    // A metadata update, say; the naming still waits.
    store.emit(['ses_a']);
    await settle();
    expect(flagged(store)).toBe(true);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    store.emit(['ses_a']);
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000 } });
    expect(store.flagSets).toEqual([{ id: 'ses_a', on: true }]);
  });

  it('R2-6: two task ends that wait for names give two records', async () => {
    const { store, summary } = setup();
    store.turns.set('ses_a', [indexed(UNKNOWN_TURN, 100, ['a.ts'])]);
    summary.ended('ses_a', 100);
    await settle();
    store.turns.set('ses_a', [
      indexed(UNKNOWN_TURN, 100, ['a.ts']),
      indexed(UNKNOWN_TURN, 200, ['b.ts']),
    ]);
    summary.ended('ses_a', 200);
    await settle();
    expect(tasks(store)).toEqual({});
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts']), indexed('msg_u2', 200, ['b.ts'])]);
    store.emit(['ses_a']);
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000 }, msg_u2: { at: 1_000_000 } });
  });

  it.each([
    [1, 1],
    [MAX_PENDING_TASKS, MAX_PENDING_TASKS],
    [MAX_PENDING_TASKS + 1, MAX_PENDING_TASKS],
  ])(
    'R2-6: %i task ends that wait for names give %i records (the newest two become one)',
    async (ends, records) => {
      const { store, summary } = setup();
      const ats = Array.from({ length: ends }, (_, i) => 100 * (i + 1));
      for (const [i, at] of ats.entries()) {
        store.turns.set(
          'ses_a',
          ats.slice(0, i + 1).map((one) => indexed(UNKNOWN_TURN, one, ['a.ts'])),
        );
        summary.ended('ses_a', at);
      }
      await settle();
      expect(tasks(store)).toEqual({});
      const ids = ats.map((_, i) => `msg_u${String(i).padStart(2, '0')}`);
      store.turns.set(
        'ses_a',
        ats.map((at, i) => indexed(ids[i] ?? '', at, ['a.ts'])),
      );
      store.emit(['ses_a']);
      await settle();
      expect(Object.keys(tasks(store))).toHaveLength(records);
      if (ends > MAX_PENDING_TASKS) {
        expect(tasks(store)[ids[ends - 2] ?? '']?.to).toBe(ids[ends - 1]);
      }
    },
  );

  it('R2-5: a task whose set is resolved at its end says "finished" and sets no flag', async () => {
    const { store, review, summary } = setup({
      metadata: {
        [REVIEW_KEY]: { turns: { msg_u1: { at: 100, files: { 'a.ts': 'accepted' } } } },
      },
    });
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    expect(summary.ended('ses_a', 100)).toBe(false);
    expect(flagged(store)).toBe(false);
    await settle();
    expect(store.flagSets.filter((set) => set.on)).toEqual([]);
  });

  it('"None": the record and the block, no flag', async () => {
    const { store, summary } = setup({ mode: 'none' });
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    summary.ended('ses_a', 100);
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000 } });
    expect(flagged(store)).toBe(false);
  });

  it('takes the turns since the previous task end; the first one only those from its start on (slack 1 s)', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [
      indexed('msg_u0', 5_000 - TASK_START_SLACK_MS - 1, ['old.ts']),
      indexed('msg_u1', 5_000 - TASK_START_SLACK_MS, ['a.ts']),
    ]);
    summary.ended('ses_a', 5_000);
    expect(review.reads).toEqual(['msg_u1']);
    // Sending while the task waits for review (AC-2): the next task is a task of its own.
    store.turns.set('ses_a', [...store.reviewTurns('ses_a'), indexed('msg_u2', 9_000, ['b.ts'])]);
    summary.ended('ses_a', 9_000);
    expect(review.reads).toEqual(['msg_u1', 'msg_u2']);
    await settle();
    expect(Object.keys(tasks(store)).sort()).toEqual(['msg_u1', 'msg_u2']);
  });

  it('unnamed turns: the flag first, the record once the manager named them', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed(UNKNOWN_TURN, 100, ['a.ts'])]);
    review.nameNow.mockImplementation(() => {
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      return Promise.resolve();
    });
    summary.ended('ses_a', 100);
    expect(flagged(store)).toBe(true);
    expect(tasks(store)).toEqual({});
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000 } });
  });

  it('a subagent session or a deleted one has no task result', async () => {
    const { store, summary } = setup();
    store.add('ses_child', { parentID: 'ses_a' });
    store.turns.set('ses_child', [indexed('msg_u1', 100, ['a.ts'])]);
    summary.ended('ses_child', 100);
    summary.ended('ses_gone', 100);
    await settle();
    expect(summary.tasksOf('ses_child')).toEqual([]);
    expect(store.flagSets).toEqual([]);
  });

  it('keeps at most 100 tasks per session: 101 task ends, the oldest goes', async () => {
    const { store, summary, tick } = setup();
    const turns: IndexedTurn[] = [];
    for (let i = 0; i <= MAX_REVIEW_TASKS; i++) {
      turns.push(indexed(`msg_u${String(1000 + i)}`, 100 + i));
      store.turns.set('ses_a', [...turns]);
      tick(1);
      summary.ended('ses_a', 100 + i);
      await settle();
    }
    const kept = Object.keys(tasks(store));
    expect(kept).toHaveLength(MAX_REVIEW_TASKS);
    expect(kept).not.toContain('msg_u1000');
    expect(summary.tasksOf('ses_a')).toHaveLength(MAX_REVIEW_TASKS);
  });
});

describe('waiting for review (SPEC-CHG-06)', () => {
  /** A finished task of one user turn with `count` files, its list in the cache. */
  async function finished(count: number, options: Parameters<typeof setup>[0] = {}) {
    const env = setup(options);
    env.store.turns.set('ses_a', [indexed('msg_u1', 100, paths(count))]);
    env.review.set(
      'ses_a',
      'msg_u1',
      paths(count).map((path) => change(path)),
    );
    env.summary.ended('ses_a', 100);
    await settle();
    return env;
  }

  it.each([1, 30, 1000])(
    'Accept all of %i files is one write, writes done in it and clears the flag',
    async (count) => {
      const { store, summary, accepted, writer } = await finished(count);
      expect(flagged(store)).toBe(true);
      const before = writer.writes.length;
      await summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(accepted).toHaveLength(1);
      expect(accepted[0]).toHaveLength(count);
      expect(writer.writes.length - before).toBe(1);
      expect(tasks(store).msg_u1?.done).toBe(true);
      expect(flagged(store)).toBe(false);
    },
  );

  // SPEC-CHG-06 AC-1
  it.each([
    [1, ['accepted']],
    [3, ['accepted', 'discarded', 'accepted']],
    [3, ['discarded', 'discarded', 'discarded']],
    [200, Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 'accepted' : 'discarded'))],
  ] as const)(
    'accepted or discarded one by one: the session waits for review until all %i files are resolved',
    async (count, answers) => {
      const { store, states } = await finished(count);
      const files = paths(count);
      for (let i = 0; i < count; i++) {
        // Every file but the last one keeps the session waiting for review.
        expect(flagged(store)).toBe(true);
        expect(tasks(store).msg_u1?.done).toBeUndefined();
        const answer = answers[i] ?? 'accepted';
        await states.set('ses_a', 'msg_u1', 1, new Map([[files[i] ?? '', answer]]));
        await settle();
      }
      expect(flagged(store)).toBe(false);
      expect(tasks(store).msg_u1?.done).toBe(true);
    },
  );

  it('Accept all with nothing left to review, or of an unknown task, does nothing', async () => {
    const { summary, accepted } = await finished(1);
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    await summary.acceptAll('ses_a', 'msg_u1');
    await summary.acceptAll('ses_a', 'msg_u1', 'msg_u9');
    await summary.acceptAll('ses_a', 'msg_x');
    expect(accepted).toHaveLength(1);
  });

  it('a reload rebuilds the flag from the records alone: no diff read, no news', async () => {
    const metadata = {
      [REVIEW_KEY]: { tasks: { msg_u1: { at: 5 }, msg_u0: { at: 1, done: true } } },
    };
    const { store, review, summary } = setup({ metadata });
    await settle();
    expect(flagged(store)).toBe(true);
    expect(review.changes).not.toHaveBeenCalled();
    expect(summary.reviewNews('ses_a')).toBe(false);
    expect(
      summary
        .tasksOf('ses_a')
        .map((task) => task.from)
        .sort(),
    ).toEqual(['msg_u0', 'msg_u1']);
  });

  it('a task at or before acceptedBefore counts as done', async () => {
    const metadata = { [REVIEW_KEY]: { tasks: { msg_u1: { at: 5 } }, acceptedBefore: 10 } };
    const { store } = setup({ metadata });
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it('M3 (review 1 of #373): no `done` on the strength of an overlay; a judged write that fails leaves the task open', async () => {
    const { store, summary, states } = await finished(2);
    const [first = '', second = ''] = paths(2);
    let pending = true;
    summary.perChange = {
      settle() {},
      // "per change" judged both files accepted; their write is on its way.
      overlay: (sessionID, review) =>
        pending && sessionID === 'ses_a' && review.turns.msg_u1?.files[second] === undefined
          ? new Map([['msg_u1', { at: 100, paths: new Set([first, second]) }]])
          : undefined,
      overlaid: () => pending,
    };
    // A click on the first row: the task reads resolved only through the overlay.
    await states.set('ses_a', 'msg_u1', 1, new Map([[first, 'accepted']]));
    await settle();
    expect(tasks(store).msg_u1?.done).toBeUndefined();
    // The judged write failed: the overlay goes, the second row waits.
    pending = false;
    await states.set('ses_a', 'msg_u1', 1, new Map([[first, 'discarded']]));
    await settle();
    expect(tasks(store).msg_u1?.done).toBeUndefined();
    expect(flagged(store)).toBe(true);
    // Its state in the record: done.
    await states.set('ses_a', 'msg_u1', 1, new Map([[second, 'accepted']]));
    await settle();
    expect(tasks(store).msg_u1?.done).toBe(true);
    expect(flagged(store)).toBe(false);
  });

  it('another window resolves the task: its write clears the flag here', async () => {
    const { store } = await finished(2);
    expect(flagged(store)).toBe(true);
    store.setMetadata('ses_a', {
      [REVIEW_KEY]: { tasks: { msg_u1: { at: 1_000_000, done: true } } },
    });
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it('a switch to "None" clears the flag; back to "Per task" brings it back', async () => {
    const { store, setMode } = await finished(2);
    setMode('none');
    await settle();
    expect(flagged(store)).toBe(false);
    setMode('perTask');
    await settle();
    expect(flagged(store)).toBe(true);
  });

  it('a staged revert that covers the first turn clears the flag, Undo revert brings it back', async () => {
    const { store, summary } = await finished(2);
    const record = store.session('ses_a');
    if (!record) throw new Error('no session');
    store.records.set('ses_a', { ...record, revert: { messageID: 'msg_u1' } } as SessionRecord);
    store.emit(['ses_a']);
    await settle();
    expect(flagged(store)).toBe(false);
    const view = summary.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
    expect(view.reverted).toBe(true);
    store.records.set('ses_a', record);
    store.emit(['ses_a']);
    await settle();
    expect(flagged(store)).toBe(true);
  });

  it('a commit drops the records from its boundary on, and the flag with them', async () => {
    const { store } = await finished(2);
    store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u1' }]);
    await settle();
    expect(tasks(store)).toEqual({});
    expect(flagged(store)).toBe(false);
  });

  it('I1: a commit inside a range keeps the turns before it: `to` moves back, or goes', async () => {
    const env = setup();
    const { store, review, summary } = env;
    store.turns.set('ses_a', [
      indexed('msg_u1', 100, ['a.ts']),
      indexed('msg_u2', 110, ['b.ts']),
      indexed('msg_u3', 120, ['c.ts']),
    ]);
    summary.ended('ses_a', 100);
    await settle();
    expect(tasks(store).msg_u1?.to).toBe('msg_u3');
    // Revert to before msg_u3, committed: msg_u1..msg_u2 is the task now.
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts']), indexed('msg_u2', 110, ['b.ts'])]);
    store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u3' }]);
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000, to: 'msg_u2' } });
    expect(summary.has('ses_a', 'msg_u1', 'msg_u2')).toBe(true);
    expect(summary.has('ses_a', 'msg_u1', 'msg_u3')).toBe(false);
    // Its set is known again: resolved, the flag goes.
    review.set('ses_a', `msg_u1${RANGE}msg_u2`, [change('a.ts'), change('b.ts')]);
    await summary.acceptAll('ses_a', 'msg_u1', 'msg_u2');
    await settle();
    expect(flagged(store)).toBe(false);
    // Revert to before msg_u2: one user turn left, no `to`.
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u2' }]);
    await settle();
    expect(tasks(store)).toEqual({ msg_u1: { at: 1_000_000, done: true } });
  });

  it('Accept all and Discard all of a task a staged revert took back do nothing', async () => {
    const { store, summary, accepted, asked } = await finished(2);
    const record = store.session('ses_a');
    if (!record) throw new Error('no session');
    store.records.set('ses_a', { ...record, revert: { messageID: 'msg_u1' } } as SessionRecord);
    await summary.acceptAll('ses_a', 'msg_u1');
    await summary.discardAll('ses_a', 'msg_u1');
    expect(accepted).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('a commit after the task keeps its record', async () => {
    const { store } = await finished(2);
    store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u9' }]);
    await settle();
    expect(Object.keys(tasks(store))).toEqual(['msg_u1']);
  });

  it('a deleted session forgets its tasks', async () => {
    const { store, summary } = await finished(2);
    store.records.delete('ses_a');
    store.emit(['ses_a']);
    await settle();
    expect(summary.tasksOf('ses_a')).toEqual([]);
  });
});

describe('Discard all (FR-CHG-11)', () => {
  async function finished(list: Change[], options: Parameters<typeof setup>[0] = {}) {
    const env = setup(options);
    env.store.turns.set('ses_a', [
      indexed('msg_u1', 100, ['a.ts']),
      indexed('msg_u2', 120, ['b.ts']),
    ]);
    env.review.set('ses_a', `msg_u1${RANGE}msg_u2`, list);
    env.summary.ended('ses_a', 100);
    await settle();
    return env;
  }

  it('asks first with the count, then discards what it can and names the skipped ones', async () => {
    const { summary, asked, discarded } = await finished([
      change('a.ts'),
      change('img.png', { binary: true }),
      change('latin1.txt', { noBefore: true }),
    ]);
    await summary.discardAll('ses_a', 'msg_u1', 'msg_u2');
    // M3: the count is of the files it tries; those that need Revert are named apart.
    expect(asked).toEqual([
      {
        message: 'Discard the changes to 1 file of this task?',
        detail:
          'Each file goes back to its content before the task. Files that changed since or have unsaved changes are skipped. 2 more files need Revert to before this message and are not discarded.',
        action: 'Discard All',
      },
    ]);
    expect(discarded).toEqual([
      {
        changes: [{ turn: `msg_u1${RANGE}msg_u2`, path: 'a.ts' }],
        skipped: ['img.png', 'latin1.txt'],
      },
    ]);
  });

  it('one file: the modal says "file"; declined: nothing is discarded', async () => {
    const { summary, asked, discarded } = await finished([change('a.ts')], { confirm: false });
    await summary.discardAll('ses_a', 'msg_u1', 'msg_u2');
    expect(asked[0]?.message).toBe('Discard the changes to 1 file of this task?');
    expect(discarded).toEqual([]);
  });

  it('M3: an accepted file counts, a discarded one does not; only files that need Revert: a message, no modal', async () => {
    const env = await finished([change('a.ts'), change('b.ts'), change('c.ts')]);
    await env.summary.acceptAll('ses_a', 'msg_u1', 'msg_u2');
    await settle();
    await env.summary.discardAll('ses_a', 'msg_u1', 'msg_u2');
    expect(env.asked[0]?.message).toBe('Discard the changes to 3 files of this task?');
    expect(env.asked[0]?.detail).not.toContain('more file');
    const binary = await finished([
      change('img.png', { binary: true }),
      change('latin1.txt', { noBefore: true }),
    ]);
    await binary.summary.discardAll('ses_a', 'msg_u1', 'msg_u2');
    expect(binary.asked).toEqual([]);
    expect(binary.discarded).toEqual([]);
    expect(binary.infos).toEqual([
      'No file of this task can be discarded on its own. Use Revert to before this message.',
    ]);
  });

  it('1,000 files in one burst', async () => {
    const { summary, discarded } = await finished(paths(1000).map((path) => change(path)));
    await summary.discardAll('ses_a', 'msg_u1', 'msg_u2');
    expect(discarded).toHaveLength(1);
    expect(discarded[0]?.changes).toHaveLength(1000);
  });

  it('while the agent works: a message, no modal', async () => {
    const { summary, infos, asked } = await finished([change('a.ts')], { busy: true });
    await summary.discardAll('ses_a', 'msg_u1', 'msg_u2');
    expect(infos).toEqual(['Stop the agent first to discard.']);
    expect(asked).toEqual([]);
  });

  it('0 files or an unknown task: nothing', async () => {
    const { summary, asked, discarded } = await finished([]);
    await summary.discardAll('ses_a', 'msg_u1', 'msg_u2');
    await summary.discardAll('ses_a', 'msg_u1');
    expect(asked).toEqual([]);
    expect(discarded).toEqual([]);
  });
});

describe('where a task result shows', () => {
  const user = (id: string, created: number): Message => ({
    kind: 'user',
    id,
    text: 'go',
    time: { created },
  });
  const answer = (id: string, created: number): Message => ({
    kind: 'assistant',
    complete: true,
    incomplete: false,
    id,
    parts: [],
    time: { created },
  });
  const other = (type: string, id: string, created: number): Message => ({
    kind: 'other',
    id,
    type,
    time: { created },
    raw: {},
  });
  const placed = (messages: Message[], task: { from: string; to?: string }) =>
    placementOf(
      turnsOf(messages, new Set()),
      new Map(messages.map((one) => [one.id, one.kind])),
      task,
    );

  it('under the last answer of its turns, also of a subagent result right after', () => {
    const messages = [
      user('msg_u1', 1),
      answer('msg_a1', 2),
      other('idle', 'msg_i1', 3),
      other('synthetic', 'msg_s1', 4),
      answer('msg_a2', 5),
      other('idle', 'msg_i2', 6),
      user('msg_u2', 7),
      answer('msg_a3', 8),
      other('idle', 'msg_i3', 9),
    ];
    expect(placed(messages, { from: 'msg_u1' })).toBe('msg_a2');
    expect(placed(messages, { from: 'msg_u1', to: 'msg_u2' })).toBe('msg_a3');
    expect(placed(messages, { from: 'msg_u2' })).toBe('msg_a3');
  });

  it('nowhere for a turn the history does not hold, a `to` before `from`, or no answer', () => {
    const messages = [
      user('msg_u1', 1),
      other('idle', 'msg_i1', 2),
      user('msg_u2', 3),
      answer('msg_a2', 4),
    ];
    expect(placed(messages, { from: 'msg_x' })).toBeUndefined();
    expect(placed(messages, { from: 'msg_u2', to: 'msg_u1' })).toBeUndefined();
    expect(placed(messages, { from: 'msg_u1' })).toBeUndefined();
    expect(placed([], { from: 'msg_u1' })).toBeUndefined();
  });

  it('the placements of a session: one per answer, none for a subagent session', async () => {
    const { store, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 1, ['a.ts'])]);
    summary.ended('ses_a', 1);
    await settle();
    const messages = [user('msg_u1', 1), answer('msg_a1', 2), other('idle', 'msg_i1', 3)];
    const placements = summary.placements('ses_a', messages, new Set());
    expect([...placements.keys()]).toEqual(['msg_a1']);
    expect(placements.get('msg_a1')?.key).toBe('msg_u1');
    store.add('ses_child', { parentID: 'ses_a' });
    expect(summary.placements('ses_child', messages, new Set()).size).toBe(0);
    expect(summary.placements('ses_a', [], new Set()).size).toBe(0);
  });

  it('a task result of 0 files, of 30, and one not read yet', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 1)]);
    review.set('ses_a', 'msg_u1', []);
    summary.ended('ses_a', 1);
    await settle();
    const key = { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' };
    expect(summary.view('ses_a', key)).toMatchObject({
      from: 'msg_u1',
      state: 'ready',
      files: [],
      unresolved: 0,
    });
    review.set(
      'ses_a',
      'msg_u1',
      paths(30).map((path) => change(path)),
    );
    const thirty = summary.view('ses_a', key);
    expect(thirty.files).toHaveLength(30);
    expect(thirty.unresolved).toBe(30);
    const unread = summary.view('ses_a', { task: { from: 'msg_x', at: 1 }, key: 'msg_x' });
    expect(unread.state).toBe('loading');
  });

  it('I2: a view sent again reads nothing; if the cache let the set go, the rows last seen stay', async () => {
    const { store, review, summary, writer } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 1, ['a.ts'])]);
    review.set(
      'ses_a',
      'msg_u1',
      paths(30).map((path) => change(path)),
    );
    summary.ended('ses_a', 1);
    await settle();
    const placement = { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' };
    expect(summary.view('ses_a', placement).files).toHaveLength(30);
    expect(review.viewReads).toEqual(['msg_u1']);
    review.cached.delete('msg_u1');
    // A state set meanwhile shows on the rows kept.
    await writer.update('ses_a', (metadata) => ({
      ...(metadata as Record<string, Json>),
      [REVIEW_KEY]: { turns: { msg_u1: { at: 1, files: { 'f0.ts': 'accepted' } } } },
    }));
    const again = summary.view('ses_a', placement, undefined, { again: true });
    expect(review.viewReads).toEqual(['msg_u1']);
    expect(again.files).toHaveLength(30);
    expect(again.files[0]?.state).toBe('accepted');
    expect(again.unresolved).toBe(29);
  });

  it('I2: two task results larger than the cache do not evict each other without end (bounded reads)', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 1, ['a.ts'])]);
    summary.ended('ses_a', 1);
    store.turns.set('ses_a', [indexed('msg_u1', 1, ['a.ts']), indexed('msg_u3', 3, ['b.ts'])]);
    summary.ended('ses_a', 3);
    await settle();
    // The cache holds one of the two sets: reading one lets the other go, and tells of the read.
    const lists: Record<string, Change[]> = {
      msg_u1: paths(10, 'a').map((path) => change(path)),
      msg_u3: paths(10, 'b').map((path) => change(path)),
    };
    const view = review.viewChanges;
    review.viewChanges = (sessionID: string, key: string) => {
      if (!review.cached.has(key)) {
        review.cached.clear();
        review.set(sessionID, key, lists[key] ?? []);
        queueMicrotask(() => review.emit(sessionID, key));
      }
      return view(sessionID, key);
    };
    // The chat editor: every change shows the results anew, only the first view of each may read.
    const shown = new Set<string>();
    let renders = 0;
    const render = () => {
      renders++;
      for (const from of ['msg_u1', 'msg_u3']) {
        const placement = { task: { from, at: 1 }, key: from };
        summary.view('ses_a', placement, undefined, { again: shown.has(from) });
        shown.add(from);
      }
    };
    summary.onDidChange(() => {
      if (renders < 1_000) render();
    });
    render();
    for (let i = 0; i < 50; i++) await settle();
    expect(review.viewReads).toEqual(['msg_u1', 'msg_u3']);
    expect(renders).toBeLessThan(10);
  });

  it('R2-2: a read that ends while the result waits to be sent again: its rows stay when the cache lets them go', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 1, ['a.ts'])]);
    summary.ended('ses_a', 1);
    store.turns.set('ses_a', [indexed('msg_u1', 1, ['a.ts']), indexed('msg_u3', 3, ['b.ts'])]);
    summary.ended('ses_a', 3);
    await settle();
    review.cached.clear();
    // The manager: the first view starts a read that ends later; the cache holds one set.
    const lists: Record<string, Change[]> = {
      msg_u1: paths(10, 'a').map((path) => change(path)),
      msg_u3: paths(10, 'b').map((path) => change(path)),
    };
    const view = review.viewChanges;
    review.viewChanges = (sessionID: string, key: string) => {
      if (!review.cached.has(key)) {
        queueMicrotask(() => {
          review.cached.clear();
          review.set(sessionID, key, lists[key] ?? []);
          review.emit(sessionID, key);
        });
        return { state: 'loading' as const, files: [] };
      }
      return view(sessionID, key);
    };
    const placement = (from: string) => ({ task: { from, at: 1 }, key: from });
    expect(summary.view('ses_a', placement('msg_u1')).state).toBe('loading');
    expect(summary.view('ses_a', placement('msg_u3')).state).toBe('loading');
    // Both reads end before the chat editor sends again: the second let the first go.
    await settle();
    expect(review.cached.has('msg_u1')).toBe(false);
    const again = summary.view('ses_a', placement('msg_u1'), undefined, { again: true });
    expect(again.state).toBe('ready');
    expect(again.files).toHaveLength(10);
  });

  it("R2-3: another window's states show on a result whose rows the cache let go", async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 1, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
    summary.ended('ses_a', 1);
    await settle();
    const placement = { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' };
    summary.view('ses_a', placement);
    review.cached.delete('msg_u1');
    const heard: (string | undefined)[] = [];
    summary.onDidChange((_sessionID, key) => heard.push(key));
    // Another window accepts a.ts: only the metadata changes, the manager holds no set to tell of.
    const metadata = store.metadata('ses_a') as Record<string, Json>;
    store.setMetadata('ses_a', {
      ...metadata,
      [REVIEW_KEY]: {
        ...(metadata[REVIEW_KEY] as Record<string, Json>),
        turns: { msg_u1: { at: 1, files: { 'a.ts': 'accepted' } } },
      },
    });
    await settle();
    expect(heard).toEqual(['msg_u1']);
    const again = summary.view('ses_a', placement, undefined, { again: true });
    expect(again.files.map((file) => file.state)).toEqual(['accepted', 'unreviewed']);
  });

  it.each([0, 1, MAX_SEEN_TASKS, MAX_SEEN_TASKS + 1])(
    'the rows seen: %i results, at most MAX_SEEN_TASKS kept (the oldest goes)',
    (count) => {
      const { review, summary } = setup();
      const keys = Array.from({ length: count }, (_, i) => `msg_${String(i).padStart(4, '0')}`);
      const placement = (key: string) => ({ task: { from: key, at: 1 }, key });
      for (const key of keys) {
        review.set('ses_a', key, [change(`${key}.ts`)]);
        summary.view('ses_a', placement(key));
      }
      review.cached.clear();
      const kept = keys.filter(
        (key) =>
          summary.view('ses_a', placement(key), undefined, { again: true }).files.length === 1,
      );
      expect(kept).toEqual(count > MAX_SEEN_TASKS ? keys.slice(1) : keys);
      // None seen: a result sent again without a read shows it is not read yet.
      expect(summary.view('ses_a', placement('msg_none'), undefined, { again: true }).state).toBe(
        'loading',
      );
    },
  );

  it('the rows seen go when a chat editor of the session closes, and with a task a commit drops', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 1, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    summary.ended('ses_a', 1);
    await settle();
    const placement = { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' };
    const again = () => summary.view('ses_a', placement, undefined, { again: true });
    summary.view('ses_a', placement);
    review.cached.clear();
    expect(again().files).toHaveLength(1);
    summary.forget('ses_a');
    expect(again().files).toHaveLength(0);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    summary.view('ses_a', placement);
    review.cached.clear();
    store.emit([], [{ sessionID: 'ses_a', to: 'msg_u1' }]);
    expect(again().files).toHaveLength(0);
  });

  it('sizes of binary rows: the first 50 only, all after Show all (#249)', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 1, ['a.ts'])]);
    review.set(
      'ses_a',
      'msg_u1',
      paths(60, 'img').map((path) => change(path, { binary: true })),
    );
    summary.ended('ses_a', 1);
    await settle();
    const placement = { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' };
    const asked: string[] = [];
    const size = (path: string) => {
      asked.push(path);
      return 7;
    };
    expect(summary.view('ses_a', placement, size).files[49]?.size).toBe(7);
    expect(asked).toHaveLength(50);
    asked.length = 0;
    const all = summary.view('ses_a', placement, size, { again: true, all: true });
    expect(asked).toHaveLength(60);
    expect(all.files[59]?.size).toBe(7);
  });
});

describe('a listed path that changed again after the task (#286, probes-review P13)', () => {
  /**
   * A finished task of one user turn that lists `listed`; each entry of `later` is a root turn a
   * subagent's result started after it, with the paths it changed.
   */
  async function task(
    listed: string[],
    later: string[][],
    options: Parameters<typeof setup>[0] = {},
    extra: Partial<IndexedTurn> = {},
  ) {
    const env = setup(options);
    env.store.turns.set('ses_a', [
      indexed('msg_u1', 100, listed),
      ...later.map((one, i) =>
        indexed(`msg_s${String(i + 1)}`, 110 + i, one, { synthetic: true, ...extra }),
      ),
    ]);
    env.review.set(
      'ses_a',
      'msg_u1',
      listed.map((path) => change(path)),
    );
    env.summary.ended('ses_a', 100);
    await settle();
    return env;
  }
  const placement = { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' };
  const marked = (files: ViewChange[]) =>
    files.filter((file) => file.changedAgain === true).map((file) => file.path);
  /** The row Accept as the chat editors run it: the modal first, then Accept of the row. */
  async function rowAccept(env: Awaited<ReturnType<typeof task>>, turn: string, path: string) {
    const answer = await env.summary.askAccept('ses_a', turn, path);
    if (answer === 'accept') {
      await env.states.set('ses_a', turn, 1, new Map([[path, 'accepted' as const]]));
      await settle();
    }
    return answer;
  }

  it('a listed path only: no mark, no note count, the row Accept asks nothing, Accept all accepts it', async () => {
    const env = await task(['a.ts'], [[]]);
    const view = env.summary.view('ses_a', placement);
    expect(marked(view.files)).toEqual([]);
    expect(view.changedAgain).toBeUndefined();
    expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('accept');
    expect(env.chosen).toEqual([]);
    await env.summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(env.accepted).toEqual([[{ turn: 'msg_u1', path: 'a.ts' }]]);
    expect(env.infos).toEqual([]);
    expect(flagged(env.store)).toBe(false);
  });

  it('changed later once: the row is marked, Accept all never accepts it and says so, the row Accept resolves the task', async () => {
    // b.ts only listed; new.ts only later (a row of its own, #284: Accept all still takes it).
    const env = await task(['a.ts', 'b.ts'], [['a.ts', 'new.ts']]);
    const view = env.summary.view('ses_a', placement);
    expect(marked(view.files)).toEqual(['a.ts']);
    expect(view.changedAgain).toBe(1);
    expect(view.unlisted?.map((row) => row.path)).toEqual(['new.ts']);
    expect(view.unresolved).toBe(3);

    await env.summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(env.accepted).toEqual([
      [
        { turn: 'msg_u1', path: 'b.ts' },
        { turn: 'msg_u1', path: 'new.ts' },
      ],
    ]);
    expect(env.infos).toEqual([
      'Accept all skipped 1 file that changed again after this task. Accept it on its row.',
    ]);
    expect(env.summary.view('ses_a', placement).unresolved).toBe(1);
    // The task waits for review until the row is accepted on its own.
    expect(flagged(env.store)).toBe(true);
    expect(tasks(env.store).msg_u1?.done).toBeUndefined();
    // Accept all again: nothing to accept, it says so again, the row stays unreviewed.
    await env.summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(env.accepted).toHaveLength(1);
    expect(env.infos).toHaveLength(2);

    expect(await rowAccept(env, 'msg_u1', 'a.ts')).toBe('cancel');
    expect(env.chosen.map(({ message, actions }) => ({ message, actions }))).toEqual([
      { message: 'a.ts changed again after this task.', actions: ['Open diff', 'Accept anyway'] },
    ]);
    expect(env.chosen[0]?.detail).toBe(
      'a.ts: a later change to it is not in this row’s diff. Accept anyway accepts it too. Open diff shows the file before this row’s changes against the file now, the later change included.',
    );
    expect(env.summary.view('ses_a', placement).files[0]?.state).toBe('unreviewed');
  });

  it.each([
    [undefined, 'cancel', 'unreviewed'],
    ['Open diff', 'openDiff', 'unreviewed'],
    ['Accept anyway', 'accept', 'accepted'],
  ] as const)(
    'the modal of the row Accept: %s is %s, the row %s',
    async (choice, answer, state) => {
      const env = await task(['a.ts'], [['a.ts']], { choice });
      expect(await rowAccept(env, 'msg_u1', 'a.ts')).toBe(answer);
      expect(env.chosen).toHaveLength(1);
      expect(env.summary.view('ses_a', placement).files[0]?.state).toBe(state);
      // Only Accept anyway resolves the task.
      expect(flagged(env.store)).toBe(state === 'unreviewed');
      // Accepted, it asks no more.
      if (state === 'accepted') {
        expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('accept');
        expect(env.chosen).toHaveLength(1);
        // The note counts open rows only (review 1, M2); the row keeps its flag for Discard.
        const view = env.summary.view('ses_a', placement);
        expect(view.changedAgain).toBeUndefined();
        expect(view.files[0]?.changedAgain).toBe(true);
        // The write that resolves the task keeps what changed again (I1).
        expect(tasks(env.store).msg_u1).toMatchObject({ done: true, again: ['a.ts'] });
      } else {
        expect(env.summary.view('ses_a', placement).changedAgain).toBe(1);
      }
    },
  );

  it('changed later many times: by 3 subagent results, 3 of 4 rows marked, Accept all skips the 3', async () => {
    const env = await task(
      ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
      [['a.ts', 'b.ts'], ['a.ts'], ['c.ts']],
    );
    const view = env.summary.view('ses_a', placement);
    expect(marked(view.files)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(view.changedAgain).toBe(3);
    expect(view.unlisted).toBeUndefined();
    await env.summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(env.accepted).toEqual([[{ turn: 'msg_u1', path: 'd.ts' }]]);
    expect(env.infos).toEqual([
      'Accept all skipped 3 files that changed again after this task. Accept each on its row.',
    ]);
    for (const path of ['a.ts', 'b.ts', 'c.ts']) {
      expect(await env.summary.askAccept('ses_a', 'msg_u1', path)).toBe('cancel');
    }
    expect(await env.summary.askAccept('ses_a', 'msg_u1', 'd.ts')).toBe('accept');
    expect(env.chosen).toHaveLength(3);
  });

  it.each([0, 1, 1000])(
    '1,000 listed paths, %i of them changed later: Accept all is one burst of the others and never accepts one that changed again',
    async (count) => {
      const listed = paths(1000);
      const env = await task(listed, [listed.slice(0, count)]);
      const view = env.summary.view('ses_a', placement);
      expect(marked(view.files)).toEqual(listed.slice(0, count));
      expect(view.changedAgain).toBe(count === 0 ? undefined : count);
      await env.summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      const accepted = env.accepted.flat().map((one) => one.path);
      expect(accepted).toEqual(listed.slice(count));
      expect(env.accepted.length).toBe(count === 1000 ? 0 : 1);
      expect(accepted.some((path) => listed.slice(0, count).includes(path))).toBe(false);
      expect(env.infos).toEqual(
        count === 0
          ? []
          : [
              count === 1
                ? 'Accept all skipped 1 file that changed again after this task. Accept it on its row.'
                : // Formatted (review 1, nit), not a raw 1000.
                  'Accept all skipped 1,000 files that changed again after this task. Accept each on its row.',
            ],
      );
      expect(flagged(env.store)).toBe(count > 0);
    },
  );

  it('a result turn that changed more paths than the index keeps: every listed path counts as changed again', async () => {
    const env = await task(['a.ts', 'b.ts'], [['x.ts']], {}, { more: 1 });
    expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['a.ts', 'b.ts']);
    await env.summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(env.accepted).toEqual([[{ turn: 'msg_u1', path: 'x.ts' }]]);
  });

  it('a task of several user turns: its key and each of its user turns ask; a turn before it or another session does not', async () => {
    const env = setup();
    const before = indexed('msg_u0', 50, ['a.ts']);
    // msg_u0's task ended before: a task of its own.
    env.store.turns.set('ses_a', [before]);
    env.summary.ended('ses_a', 50);
    env.store.turns.set('ses_a', [
      before,
      indexed('msg_u1', 100, ['a.ts']),
      indexed('msg_s1', 110, ['b.ts'], { synthetic: true }),
      indexed('msg_u2', 120, ['a.ts']),
      indexed('msg_s2', 130, ['a.ts'], { synthetic: true }),
    ]);
    const key = `msg_u1${RANGE}msg_u2`;
    for (const turn of ['msg_u0', 'msg_u1', 'msg_u2', key]) {
      env.review.set('ses_a', turn, [change('a.ts'), change('b.ts')]);
    }
    env.summary.ended('ses_a', 100);
    await settle();
    expect(env.summary.has('ses_a', 'msg_u1', 'msg_u2')).toBe(true);
    const view = env.summary.view('ses_a', { task: { from: 'msg_u1', to: 'msg_u2', at: 1 }, key });
    // b.ts changed between the user turns: in the range's diff, not marked.
    expect(marked(view.files)).toEqual(['a.ts']);
    // The task's own row asks. A user turn's row asks only when its Accept resolves the task's
    // file (#293): both turns list a.ts, so each leaves the other one open.
    expect(await env.summary.askAccept('ses_a', key, 'a.ts')).toBe('cancel');
    for (const turn of [key, 'msg_u1', 'msg_u2']) {
      expect(await env.summary.askAccept('ses_a', turn, 'b.ts')).toBe('accept');
    }
    expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('accept');
    expect(await env.summary.askAccept('ses_a', 'msg_u2', 'a.ts')).toBe('accept');
    expect(await env.summary.askAccept('ses_a', 'msg_u0', 'a.ts')).toBe('accept');
    expect(await env.summary.askAccept('ses_x', key, 'a.ts')).toBe('accept');
    expect(env.chosen).toHaveLength(1);
  });

  describe('two user turns that both list a path that changed again after the task (#293)', () => {
    const key = `msg_u1${RANGE}msg_u2`;
    const taskPlacement = { task: { from: 'msg_u1', to: 'msg_u2', at: 1 }, key };
    /** U1 and U2 list `a.ts`; a subagent result turn after the task changed it again. */
    async function twoTurns(options: Parameters<typeof setup>[0] = {}, second = ['a.ts']) {
      const env = setup(options);
      env.store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts']),
        indexed('msg_u2', 120, second),
        indexed('msg_s1', 130, ['a.ts'], { synthetic: true }),
      ]);
      env.review.set('ses_a', 'msg_u1', [change('a.ts')]);
      env.review.set(
        'ses_a',
        'msg_u2',
        second.map((path) => change(path)),
      );
      env.review.set('ses_a', key, [
        change('a.ts'),
        ...second.slice(1).map((path) => change(path)),
      ]);
      env.summary.ended('ses_a', 100);
      await settle();
      return env;
    }

    it('Accept on U1 row: no modal while U2 lists the path; the last unresolved turn asks', async () => {
      const env = await twoTurns({ choice: 'Accept anyway' });
      expect(await rowAccept(env, 'msg_u1', 'a.ts')).toBe('accept');
      expect(env.chosen).toEqual([]);
      // U1's state alone leaves the task's row open (the flag stays), and the marks stay.
      expect(env.summary.view('ses_a', taskPlacement).files[0]?.state).toBe('unreviewed');
      expect(env.summary.view('ses_a', taskPlacement).changedAgain).toBe(1);
      expect(flagged(env.store)).toBe(true);
      // U2's row is the last unresolved turn: its Accept resolves the task's file, so it asks.
      expect(await rowAccept(env, 'msg_u2', 'a.ts')).toBe('accept');
      expect(env.chosen).toHaveLength(1);
      expect(env.summary.view('ses_a', taskPlacement).files[0]?.state).toBe('accepted');
      expect(flagged(env.store)).toBe(false);
    });

    it('Accept on U2 row first (the mirror): no modal while U1 lists the path and is open', async () => {
      const env = await twoTurns();
      expect(await rowAccept(env, 'msg_u2', 'a.ts')).toBe('accept');
      expect(env.chosen).toEqual([]);
      expect(env.summary.view('ses_a', taskPlacement).files[0]?.state).toBe('unreviewed');
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('cancel');
      expect(env.chosen).toHaveLength(1);
    });

    it('a path only U1 lists: its row is the last unresolved turn, it asks; the task row asks too', async () => {
      const env = await twoTurns({}, ['b.ts']);
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('cancel');
      expect(await env.summary.askAccept('ses_a', key, 'a.ts')).toBe('cancel');
      expect(env.chosen).toHaveLength(2);
    });

    it('the task Accept of the row resolves the task; the flag goes with it', async () => {
      const env = await twoTurns({ choice: 'Accept anyway' });
      expect(flagged(env.store)).toBe(true);
      expect(await env.summary.askAccept('ses_a', key, 'a.ts')).toBe('accept');
      // The task Accept writes every turn of the range that lists the path.
      const files = new Map([['a.ts', 'accepted' as const]]);
      await Promise.all([
        env.states.set('ses_a', 'msg_u1', 1, files),
        env.states.set('ses_a', 'msg_u2', 2, files),
      ]);
      await settle();
      expect(env.summary.view('ses_a', taskPlacement).files[0]?.state).toBe('accepted');
      expect(flagged(env.store)).toBe(false);
    });
  });

  it.each([
    ['a list of paths', ['a.ts'], ['a.ts']],
    ['`true` (more than kept)', true, ['a.ts', 'b.ts']],
    ['nothing', undefined, []],
  ] as const)(
    'after a reload, the record says what changed again (review 1, I1): %s marks %j, Accept all skips them, the row Accept asks',
    async (_name, again, expected) => {
      const record: Json =
        again === undefined ? { at: 5 } : { at: 5, again: again === true ? true : [...again] };
      const env = setup({ metadata: { [REVIEW_KEY]: { tasks: { msg_u1: record } } } });
      env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
      await settle();
      const view = env.summary.view('ses_a', placement);
      expect(marked(view.files)).toEqual(expected);
      expect(view.changedAgain).toBe(expected.length === 0 ? undefined : expected.length);
      await env.summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(env.accepted.flat().map((one) => one.path)).toEqual(
        ['a.ts', 'b.ts'].filter((path) => !new Set<string>(expected).has(path)),
      );
      expect(env.infos).toHaveLength(expected.length === 0 ? 0 : 1);
      for (const path of expected) {
        expect(await env.summary.askAccept('ses_a', 'msg_u1', path)).toBe('cancel');
      }
      expect(env.chosen).toHaveLength(expected.length);
    },
  );

  it('in a second window (a record another window wrote, no task seen ending here): every listed row marked, Accept all skips them, the row Accept asks', async () => {
    const env = setup();
    env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
    expect(marked(env.summary.view('ses_a', placement).files)).toEqual([]);
    env.store.setMetadata('ses_a', {
      [REVIEW_KEY]: { tasks: { msg_u1: { at: 5, again: true } } },
    });
    await settle();
    const view = env.summary.view('ses_a', placement);
    expect(marked(view.files)).toEqual(['a.ts', 'b.ts']);
    expect(view.changedAgain).toBe(2);
    await env.summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(env.accepted).toEqual([]);
    expect(env.infos).toEqual([
      'Accept all skipped 2 files that changed again after this task. Accept each on its row.',
    ]);
    expect(await rowAccept(env, 'msg_u1', 'a.ts')).toBe('cancel');
    expect(env.chosen).toHaveLength(1);
    expect(flagged(env.store)).toBe(true);
  });

  it.each([
    [0, undefined],
    [1, 'list'],
    [MAX_AGAIN_PATHS, 'list'],
    [MAX_AGAIN_PATHS + 1, true],
  ] as const)(
    'the record keeps %i later paths as %s (cap MAX_AGAIN_PATHS), and a reload marks from it',
    async (count, kept) => {
      const later = paths(count, 'l');
      const first = await task(['l0.ts', 'a.ts'], [later]);
      const again = tasks(first.store).msg_u1?.again;
      if (kept === 'list') expect(again).toEqual([...later].sort());
      else expect(again).toBe(kept);
      // A reload: a new window reads the record alone.
      const metadata = first.store.metadata('ses_a');
      first.summary.dispose();
      const env = setup({ metadata });
      env.review.set('ses_a', 'msg_u1', [change('l0.ts'), change('a.ts')]);
      await settle();
      expect(marked(env.summary.view('ses_a', placement).files)).toEqual(
        kept === undefined ? [] : kept === true ? ['l0.ts', 'a.ts'] : ['l0.ts'],
      );
    },
  );

  it('a result turn with more paths than the index keeps is recorded as `true`', async () => {
    const env = await task(['a.ts'], [['x.ts']], {}, { more: 1 });
    expect(tasks(env.store).msg_u1?.again).toBe(true);
  });

  it('later paths past MAX_INDEXED_PATHS are not kept one by one (review 1, M1): every listed path counts as changed again', async () => {
    const env = await task(
      ['z.ts', 'p0.ts'],
      [paths(MAX_INDEXED_PATHS, 'p'), paths(MAX_INDEXED_PATHS, 'q')],
    );
    // z.ts is in no later turn, but the later paths past the cap are unknown.
    expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['z.ts', 'p0.ts']);
    expect(tasks(env.store).msg_u1?.again).toBe(true);
  });

  it('the note counts only rows still open (review 1, M2): a discarded row leaves it, the row keeps its Discard flag', async () => {
    const env = await task(['a.ts', 'b.ts'], [['a.ts', 'b.ts']]);
    expect(env.summary.view('ses_a', placement).changedAgain).toBe(2);
    await env.states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'discarded' as const]]));
    await settle();
    const view = env.summary.view('ses_a', placement);
    expect(view.changedAgain).toBe(1);
    expect(marked(view.files)).toEqual(['a.ts', 'b.ts']);
  });

  it.each([
    ['binary', { binary: true }, false],
    ['truncated', { truncated: true }, false],
    ['without content before (the whole read)', undefined, true],
  ] as const)(
    'a %s row: the modal offers Accept anyway only (review 1, M3)',
    async (_name, extra, wholeOnly) => {
      const env = await task(['a.ts'], [['a.ts']], { choice: 'Open diff' });
      if (extra) env.review.set('ses_a', 'msg_u1', [change('a.ts', extra)]);
      if (wholeOnly) {
        env.review.wholeChanges = () => Promise.resolve([change('a.ts', { noBefore: true })]);
      }
      // A stale "Open diff" answer is no Open diff here.
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('cancel');
      expect(env.chosen.map(({ actions }) => actions)).toEqual([['Accept anyway']]);
      expect(env.chosen[0]?.detail).toBe(
        'a.ts: a later change to it is not in this row’s diff. Accept anyway accepts it too.',
      );
    },
  );

  it('the modal names the file, its detail the whole path (review 1, nit)', async () => {
    const env = await task(['src/deep/a.ts'], [['src/deep/a.ts']]);
    expect(await env.summary.askAccept('ses_a', 'msg_u1', 'src/deep/a.ts')).toBe('cancel');
    expect(env.chosen[0]?.message).toBe('a.ts changed again after this task.');
    expect(env.chosen[0]?.detail.startsWith('src/deep/a.ts: a later change')).toBe(true);
  });

  it('without a modal to ask, the row Accept of a changed-again row accepts nothing (fail closed)', async () => {
    const env = await task(['a.ts', 'b.ts'], [['a.ts']], { noChoose: true });
    expect(await rowAccept(env, 'msg_u1', 'a.ts')).toBe('cancel');
    expect(env.summary.view('ses_a', placement).files[0]?.state).toBe('unreviewed');
    expect(await env.summary.askAccept('ses_a', 'msg_u1', 'b.ts')).toBe('accept');
  });

  it('a turn that still runs: no modal (Accept itself waits for its end)', async () => {
    const env = await task(['a.ts'], [['a.ts']]);
    env.review.running.mockReturnValue(true);
    expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('accept');
    expect(env.chosen).toEqual([]);
    expect(env.review.running).toHaveBeenCalledWith('ses_a', 'msg_u1');
  });

  // #295: follow-ups of the review of #286.
  describe('the live task and the record of the same task (#295, 1 and 1b)', () => {
    const fuller = (again: unknown, extra: Json = {}): Json => ({
      [REVIEW_KEY]: { tasks: { msg_u1: { at: 5, again, ...extra } } },
    });

    it('1: a live task that knows a.ts and a record of another window with a.ts and b.ts: both are marked, Accept all skips both, the row Accept of b.ts asks', async () => {
      const env = await task(['a.ts', 'b.ts', 'c.ts'], [['a.ts']]);
      expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['a.ts']);
      env.store.setMetadata('ses_a', fuller(['a.ts', 'b.ts']));
      await settle();
      const view = env.summary.view('ses_a', placement);
      expect(marked(view.files)).toEqual(['a.ts', 'b.ts']);
      expect(view.changedAgain).toBe(2);
      await env.summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(env.accepted).toEqual([[{ turn: 'msg_u1', path: 'c.ts' }]]);
      expect(env.infos).toEqual([
        'Accept all skipped 2 files that changed again after this task. Accept each on its row.',
      ]);
      expect(await rowAccept(env, 'msg_u1', 'b.ts')).toBe('cancel');
      expect(env.chosen).toHaveLength(1);
      // c.ts is in neither.
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'c.ts')).toBe('accept');
    });

    it('1: the record of another range, or of another task end with another `to`, is ignored', async () => {
      const env = await task(['a.ts', 'b.ts'], [['a.ts']]);
      env.store.setMetadata('ses_a', fuller(['a.ts', 'b.ts'], { to: 'msg_u9' }));
      await settle();
      expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['a.ts']);
      env.store.setMetadata('ses_a', {
        [REVIEW_KEY]: { tasks: { msg_u7: { at: 5, again: true } } },
      });
      await settle();
      expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['a.ts']);
    });

    it('1: a live task with no later path and a record with `true`: every listed row is marked', async () => {
      const env = await task(['a.ts', 'b.ts'], []);
      expect(marked(env.summary.view('ses_a', placement).files)).toEqual([]);
      env.store.setMetadata('ses_a', fuller(true));
      await settle();
      expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['a.ts', 'b.ts']);
    });

    it('1b: the task end writes with `mergeAgain`: the window that writes second keeps what the first wrote', async () => {
      const env = await task(['a.ts', 'b.ts'], [['a.ts']], { metadata: fuller(['b.ts', 'z.ts']) });
      // The window's own list [a.ts] joins the record's, sorted.
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'z.ts']);
    });

    it('1b: 21 paths in all are `true`; a window with `true` makes the record `true`', async () => {
      const env = await task(['a.ts'], [['a.ts']], { metadata: fuller(paths(MAX_AGAIN_PATHS)) });
      expect(tasks(env.store).msg_u1?.again).toBe(true);
      const other = await task(['a.ts'], [['a.ts']], { metadata: fuller(true) });
      expect(tasks(other.store).msg_u1?.again).toBe(true);
    });
  });

  describe('a commit after the task cuts the turns after its last user turn (#295, 2)', () => {
    /** Two result turns after a task of one user turn: n1/a.ts and n2/b.ts (n1, n2 listed nowhere). */
    async function twoResults(options: Parameters<typeof setup>[0] = {}) {
      const env = await task(
        ['a.ts', 'b.ts'],
        [
          ['n1.ts', 'a.ts'],
          ['n2.ts', 'b.ts'],
        ],
        options,
      );
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'n1.ts', 'n2.ts']);
      return env;
    }
    const commit = async (
      env: Awaited<ReturnType<typeof task>>,
      to: string,
      left: IndexedTurn[],
      extra: Partial<CommittedRevert> = {},
    ) => {
      env.store.turns.set('ses_a', left);
      env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to, ...extra }]);
      await settle();
    };
    const u1 = () => indexed('msg_u1', 100, ['a.ts', 'b.ts']);
    const s1 = () => indexed('msg_s1', 110, ['n1.ts', 'a.ts'], { synthetic: true });
    const s2 = () => indexed('msg_s2', 111, ['n2.ts', 'b.ts'], { synthetic: true });

    it('the boundary inside the result turns: 1 of 2 dropped, its paths are unmarked and its row is gone', async () => {
      const env = await twoResults();
      await commit(env, 'msg_x2', [u1(), s1()]);
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'n1.ts']);
      const view = env.summary.view('ses_a', placement);
      expect(marked(view.files)).toEqual(['a.ts']);
      expect(view.unlisted?.map((row) => row.path)).toEqual(['n1.ts']);
      await env.summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(env.accepted).toEqual([
        [
          { turn: 'msg_u1', path: 'b.ts' },
          { turn: 'msg_u1', path: 'n1.ts' },
        ],
      ]);
    });

    it('the boundary before all of them: no mark, no unlisted row, and the flag goes once the listed files are reviewed', async () => {
      const env = await twoResults();
      expect(flagged(env.store)).toBe(true);
      await commit(env, 'msg_x1', [u1()]);
      expect(tasks(env.store).msg_u1?.again).toBeUndefined();
      const view = env.summary.view('ses_a', placement);
      expect(marked(view.files)).toEqual([]);
      expect(view.unlisted).toBeUndefined();
      expect(view.changedAgain).toBeUndefined();
      await env.summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(env.accepted).toEqual([
        [
          { turn: 'msg_u1', path: 'a.ts' },
          { turn: 'msg_u1', path: 'b.ts' },
        ],
      ]);
      expect(flagged(env.store)).toBe(false);
    });

    it('the boundary after all of them, or inside a result turn that stays: nothing changes, no write', async () => {
      const env = await twoResults();
      const writes = env.writer.writes.length;
      await commit(env, 'msg_x9', [u1(), s1(), s2()]);
      // A boundary inside the last result turn: the turn stays whole in the index.
      await commit(env, 'msg_x2b', [u1(), s1(), s2()]);
      expect(env.writer.writes).toHaveLength(writes);
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'n1.ts', 'n2.ts']);
      expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['a.ts', 'b.ts']);
    });

    it("the index does not know the task's last user turn: the marks stay (over-mark)", async () => {
      const env = await twoResults();
      await commit(env, 'msg_x1', []);
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'n1.ts', 'n2.ts']);
      expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['a.ts', 'b.ts']);
    });

    it('B1: an unnamed turn after the task (as the store makes it: no `synthetic`): the marks stay', async () => {
      const env = await twoResults();
      // A resync while a result turn ran: its steps are in an unnamed turn, not a synthetic one.
      await commit(env, 'msg_x2', [u1(), s1(), indexed(UNKNOWN_TURN, 111, ['n2.ts', 'b.ts'])]);
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'n1.ts', 'n2.ts']);
      expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['a.ts', 'b.ts']);
      // Also with no result turn named before it.
      await commit(env, 'msg_x2', [u1(), indexed(UNKNOWN_TURN, 111, ['b.ts'])]);
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'n1.ts', 'n2.ts']);
      expect(env.summary.view('ses_a', placement).unlisted?.map((row) => row.path)).toEqual([
        'n1.ts',
        'n2.ts',
      ]);
    });

    describe('B2: the record shrinks only where a window can prove it', () => {
      const record = (again: unknown) => ({
        [REVIEW_KEY]: { tasks: { msg_u1: { at: 5, again } } },
      });
      const window = (again: unknown) => {
        const env = setup({ metadata: record(again) });
        env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
        return env;
      };
      const kept = (env: ReturnType<typeof setup>) => {
        const writes = env.writer.writes.length;
        return () => {
          expect(env.writer.writes).toHaveLength(writes);
        };
      };

      it.each([
        ['a list', ['b.ts']],
        ['true', true],
      ])(
        'a record (%s) of a window whose index lacks the result turn S1: a commit at U3 leaves it',
        async (_name, again) => {
          const env = window(again);
          // Window B saw U1 and U2 but missed S1 (the stream was down while it ran).
          env.store.turns.set('ses_a', [
            indexed('msg_u1', 100, ['a.ts', 'b.ts']),
            indexed('msg_u2', 120, ['c.ts']),
          ]);
          const unchanged = kept(env);
          env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u3' }]);
          await settle();
          unchanged();
          expect(tasks(env.store).msg_u1?.again).toEqual(again);
        },
      );

      it.each([
        ['a list', ['b.ts']],
        ['true', true],
      ])(
        'a record (%s) and a commit that cut the task, but a resync since its last user turn: the record stays',
        async (_name, again) => {
          const env = window(again);
          env.store.turns.set('ses_a', [
            indexed('msg_u1', 100, ['a.ts', 'b.ts'], { gapAfter: true }),
          ]);
          const unchanged = kept(env);
          env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_x1' }]);
          await settle();
          unchanged();
          expect(tasks(env.store).msg_u1?.again).toEqual(again);
        },
      );

      it.each([
        ['a list', ['b.ts']],
        ['true', true],
      ])(
        'a record (%s), a commit at a step of U1 (its holder), a gap in the index: every later turn is gone, `again` is cleared',
        async (_name, again) => {
          const env = window(again);
          env.store.turns.set('ses_a', [
            indexed('msg_u1', 100, ['a.ts', 'b.ts'], { gapAfter: true }),
          ]);
          env.store.emit(
            ['ses_a'],
            [{ sessionID: 'ses_a', to: 'msg_u1_step', holder: 'msg_u1', known: true }],
          );
          await settle();
          expect(tasks(env.store).msg_u1?.again).toBeUndefined();
        },
      );

      it('a commit at a step of a later result turn (the holder is not U1): the index must prove it', async () => {
        const env = window(['b.ts']);
        env.store.turns.set('ses_a', [
          indexed('msg_u1', 100, ['a.ts', 'b.ts'], { gapAfter: true }),
          indexed('msg_s1', 110, ['a.ts'], { synthetic: true }),
        ]);
        const unchanged = kept(env);
        env.store.emit(
          ['ses_a'],
          [{ sessionID: 'ses_a', to: 'msg_x1_step', holder: 'msg_s1', known: true }],
        );
        await settle();
        unchanged();
        expect(tasks(env.store).msg_u1?.again).toEqual(['b.ts']);
      });

      it("a commit after a later user turn U2 keeps the older task's `again`, whatever the index holds", async () => {
        const env = await twoResults();
        const unchanged = kept(env);
        await commit(env, 'msg_x9', [u1(), s1(), s2(), indexed('msg_u2', 200, ['c.ts'])]);
        unchanged();
        expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'n1.ts', 'n2.ts']);
        // The same where the index lacks the result turns.
        await commit(env, 'msg_x9', [u1(), indexed('msg_u2', 200, ['c.ts'])]);
        expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'n1.ts', 'n2.ts']);
      });
    });

    it('M1: a `done` write of a window with a stale record joins the fresh `again`, it does not replace it', async () => {
      const turns = { msg_u1: { at: 100, files: { 'a.ts': 'accepted' } } };
      const env = setup({
        metadata: { [REVIEW_KEY]: { turns, tasks: { msg_u1: { at: 5, again: ['a.ts'] } } } },
      });
      env.review.set('ses_a', 'msg_u1', [change('a.ts')]);
      // What OpenCode holds now: another window's task end added b.ts. This window has not heard.
      const fresh: Json = {
        [REVIEW_KEY]: { turns, tasks: { msg_u1: { at: 5, again: ['a.ts', 'b.ts'] } } },
      };
      env.store.metadata = () => fresh;
      env.summary.refreshAll();
      await settle();
      const written = reviewOf(env.store.session('ses_a')?.metadata).tasks.msg_u1;
      expect(written).toEqual({ at: 5, done: true, again: ['a.ts', 'b.ts'] });
    });

    it('M2: a path the live task knows, the record lacks and the index confirms is written back', async () => {
      const env = await twoResults();
      env.store.setMetadata('ses_a', {
        [REVIEW_KEY]: { tasks: { msg_u1: { at: 1_000_000, again: ['b.ts'] } } },
      });
      await settle();
      await commit(env, 'msg_x9', [u1(), s1(), s2()]);
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'n1.ts', 'n2.ts']);
    });

    it('1,000 later paths, a commit that keeps them: still `true`, still 1,000 skipped', async () => {
      const first = paths(1_000, 'm');
      const env = await task(first, [first, ['extra.ts']]);
      expect(tasks(env.store).msg_u1?.again).toBe(true);
      await commit(env, 'msg_x2', [
        indexed('msg_u1', 100, first),
        indexed('msg_s1', 110, first, { synthetic: true }),
      ]);
      expect(tasks(env.store).msg_u1?.again).toBe(true);
      await env.summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(env.infos[0]).toMatch(/skipped 1,000 files/);
    });

    it('N3: paths the cap hid come back as rows when a commit takes an earlier result turn away', async () => {
      // S1 names 1,000 paths (the cap of the rows), S2 five more that the cap hides.
      const env = await task(['a.ts'], [paths(1_000, 'p'), paths(5, 'z')]);
      const unlisted = (e: typeof env) =>
        e.summary.view('ses_a', placement).unlisted?.map((row) => row.path) ?? [];
      expect(unlisted(env)).not.toContain('z0.ts');
      await commit(env, 'msg_x1', [
        indexed('msg_u1', 100, ['a.ts']),
        indexed('msg_s2', 111, paths(5, 'z'), { synthetic: true }),
      ]);
      expect(unlisted(env)).toEqual(paths(5, 'z'));
    });
    it('a task of two user turns: the boundary after the last one cuts the result turns after it', async () => {
      const env = setup();
      env.store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts']),
        indexed('msg_u2', 120, ['b.ts']),
        indexed('msg_s1', 130, ['a.ts'], { synthetic: true }),
      ]);
      env.summary.ended('ses_a', 100);
      await settle();
      expect(tasks(env.store).msg_u1).toMatchObject({ to: 'msg_u2', again: ['a.ts'] });
      env.store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts']),
        indexed('msg_u2', 120, ['b.ts']),
      ]);
      env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_x1' }]);
      await settle();
      expect(tasks(env.store).msg_u1).toEqual({ at: 1_000_000, to: 'msg_u2' });
    });

    it('a record-only window: the list shrinks to what the turns left name', async () => {
      const env = setup({
        metadata: {
          [REVIEW_KEY]: { tasks: { msg_u1: { at: 5, again: ['a.ts', 'b.ts', 'gone.ts'] } } },
        },
      });
      env.store.turns.set('ses_a', [u1(), indexed('msg_s1', 110, ['a.ts'], { synthetic: true })]);
      env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_x2' }]);
      await settle();
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts']);
    });

    it('a record-only window: `true` is computed again when the index has the turns, else it stays', async () => {
      const metadata = { [REVIEW_KEY]: { tasks: { msg_u1: { at: 5, again: true } } } };
      const known = setup({ metadata });
      known.store.turns.set('ses_a', [u1(), indexed('msg_s1', 110, ['x.ts'], { synthetic: true })]);
      known.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_x2' }]);
      await settle();
      expect(tasks(known.store).msg_u1?.again).toEqual(['x.ts']);
      const none = setup({ metadata });
      none.store.turns.set('ses_a', [u1()]);
      none.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_x1' }]);
      await settle();
      expect(tasks(none.store).msg_u1?.again).toBeUndefined();
      const unknown = setup({ metadata });
      unknown.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_x1' }]);
      await settle();
      expect(tasks(unknown.store).msg_u1?.again).toBe(true);
    });

    it('a record-only window with a result turn that changed more than the index keeps: the list stays', async () => {
      const env = setup({
        metadata: { [REVIEW_KEY]: { tasks: { msg_u1: { at: 5, again: ['a.ts', 'b.ts'] } } } },
      });
      env.store.turns.set('ses_a', [
        u1(),
        indexed('msg_s1', 110, ['a.ts'], { synthetic: true, more: 3 }),
      ]);
      env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_x2' }]);
      await settle();
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts']);
    });

    it('1,000 later paths, all dropped: the record and the rows are clear again', async () => {
      const many = paths(1_000, 'm');
      const env = await task(['m0.ts', 'm999.ts'], [many]);
      expect(tasks(env.store).msg_u1?.again).toBe(true);
      expect(env.summary.view('ses_a', placement).unlisted).toHaveLength(MAX_VIEW_CHANGES - 2);
      await commit(env, 'msg_x1', [indexed('msg_u1', 100, ['m0.ts', 'm999.ts'])]);
      expect(tasks(env.store).msg_u1?.again).toBeUndefined();
      const view = env.summary.view('ses_a', placement);
      expect(view.unlisted).toBeUndefined();
      expect(marked(view.files)).toEqual([]);
    });
  });

  describe('an `again` this version cannot read (#295, 3)', () => {
    it.each([
      ['an empty list', []],
      ['21 paths', paths(21)],
      ['a path of 4,097 characters', ['x'.repeat(4_097)]],
      ['a number in the list', [1]],
      ['a string', 'a.ts'],
      ['an object', {}],
      ['false', false],
      ['null', null],
    ])(
      '%s: the task is read (flag, rows marked), a done write keeps the raw value',
      async (_name, raw) => {
        const env = setup({
          metadata: { [REVIEW_KEY]: { tasks: { msg_u1: { at: 5, again: raw } } } },
        });
        env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
        env.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts', 'b.ts'])]);
        env.summary.refreshAll();
        await settle();
        expect(flagged(env.store)).toBe(true);
        expect(marked(env.summary.view('ses_a', placement).files)).toEqual(['a.ts', 'b.ts']);
        // Accept all skips both and asks nothing it should not; accepting one row asks.
        await env.summary.acceptAll('ses_a', 'msg_u1');
        await settle();
        expect(env.accepted).toEqual([]);
        expect(await rowAccept(env, 'msg_u1', 'a.ts')).toBe('cancel');
        // Accept anyway on both: the last one resolves the task, `done` is written, `again` stays.
        for (const path of ['a.ts', 'b.ts']) {
          await env.states.set('ses_a', 'msg_u1', 1, new Map([[path, 'accepted' as const]]));
        }
        await settle();
        const record = (env.store.metadata('ses_a')[REVIEW_KEY] as { tasks: Record<string, Json> })
          .tasks.msg_u1;
        expect(record?.done).toBe(true);
        expect(JSON.stringify(record?.again)).toBe(JSON.stringify(raw));
        expect(flagged(env.store)).toBe(false);
      },
    );
  });

  describe('a task end that waits for the names of its turns (#295, 4a)', () => {
    /** `windows` task ends, each: a user turn, an unnamed turn and a result turn naming `a.ts`. */
    async function pending(windows: number, names = ['a.ts']) {
      const env = setup();
      const turns: IndexedTurn[] = [];
      for (let i = 0; i < windows; i++) {
        const at = 100 * (i + 1);
        turns.push(
          indexed(`msg_u${String(i).padStart(2, '0')}`, at, ['a.ts', 'b.ts']),
          indexed(UNKNOWN_TURN, at + 1),
          indexed(`msg_s${String(i).padStart(2, '0')}`, at + 2, names, { synthetic: true }),
        );
        env.store.turns.set('ses_a', [...turns]);
        env.summary.ended('ses_a', at);
        env.review.set('ses_a', `msg_u${String(i).padStart(2, '0')}`, [
          change('a.ts'),
          change('b.ts'),
        ]);
      }
      await settle();
      expect(tasks(env.store)).toEqual({});
      return env;
    }

    it.each([[1], [MAX_PENDING_TASKS], [MAX_PENDING_TASKS + 1]])(
      "U1, an unnamed turn and a result turn naming a.ts, naming failed (%i windows): Accept of a.ts on the last user turn's row asks, b.ts does not",
      async (windows) => {
        const env = await pending(windows);
        const last = `msg_u${String(windows - 1).padStart(2, '0')}`;
        expect(await env.summary.askAccept('ses_a', last, 'b.ts')).toBe('accept');
        expect(env.chosen).toEqual([]);
        expect(await env.summary.askAccept('ses_a', last, 'a.ts')).toBe('cancel');
        expect(env.chosen).toHaveLength(1);
      },
    );

    it('a result turn that changed more than the index keeps: every path asks', async () => {
      const env = setup();
      env.store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts', 'b.ts']),
        indexed(UNKNOWN_TURN, 101),
        indexed('msg_s1', 102, [], { synthetic: true, more: 4 }),
      ]);
      env.summary.ended('ses_a', 100);
      env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
      await settle();
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'b.ts')).toBe('cancel');
    });

    it('no result turn, or a user turn of another window: no ask', async () => {
      const env = await pending(1, []);
      expect(await env.summary.askAccept('ses_a', 'msg_u00', 'a.ts')).toBe('accept');
      expect(await env.summary.askAccept('ses_a', 'msg_other', 'a.ts')).toBe('accept');
    });

    it('once the names came and the task is recorded, as before', async () => {
      const env = await pending(1);
      env.store.turns.set('ses_a', [
        indexed('msg_u00', 100, ['a.ts', 'b.ts']),
        indexed('msg_s0', 101, [], { synthetic: true }),
        indexed('msg_s00', 102, ['a.ts'], { synthetic: true }),
      ]);
      env.store.emit(['ses_a']);
      await settle();
      expect(tasks(env.store).msg_u00?.again).toEqual(['a.ts']);
      expect(await env.summary.askAccept('ses_a', 'msg_u00', 'b.ts')).toBe('accept');
      expect(await env.summary.askAccept('ses_a', 'msg_u00', 'a.ts')).toBe('cancel');
    });
  });

  describe('a list that cannot be read cancels the Accept (#295, 4b)', () => {
    it('a marked path and no list: no accept, one info, no modal; another path does not ask', async () => {
      const env = await task(['a.ts', 'b.ts'], [['a.ts']]);
      env.review.listed = () => Promise.resolve(undefined);
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('cancel');
      expect(env.infos).toEqual(['The changes of this file could not be read. Try again.']);
      expect(env.chosen).toEqual([]);
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'b.ts')).toBe('accept');
      expect(env.infos).toHaveLength(1);
    });

    it('with no modal to ask with it cancels too, and a path no task names accepts at once', async () => {
      const env = await task(['a.ts'], [['a.ts']], { noChoose: true });
      env.review.listed = () => Promise.resolve(undefined);
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('cancel');
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'other.ts')).toBe('accept');
    });
  });

  describe('nits (#295)', () => {
    it.each([
      ['binary', { binary: true }, 0],
      ['truncated', { truncated: true }, 0],
      ['text', {}, 1],
    ])('the whole read before the modal: a %s row', async (_name, extra, reads) => {
      const env = await task(['a.ts'], [['a.ts']]);
      env.review.set('ses_a', 'msg_u1', [change('a.ts', extra)]);
      const whole = vi.fn(env.review.wholeChanges);
      env.review.wholeChanges = whole;
      expect(await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts')).toBe('cancel');
      expect(whole).toHaveBeenCalledTimes(reads);
      expect(env.chosen).toHaveLength(1);
      expect(env.chosen[0]?.actions).toEqual(
        reads === 0 ? ['Accept anyway'] : ['Open diff', 'Accept anyway'],
      );
    });

    it.each([
      ['en', 'Accept all skipped 1,000 files'],
      ['de', 'Accept all skipped 1.000 files'],
      // A tag `Intl` rejects: no exception, the number as the default language writes it.
      ['en_US', 'Accept all skipped 1'],
    ])('1,000 skipped files: the count in %s', async (language, text) => {
      const many = paths(1_000);
      const env = await task(many, [many], { language });
      expect(tasks(env.store).msg_u1?.again).toBe(true);
      await env.summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(env.accepted).toEqual([]);
      expect(env.infos).toHaveLength(1);
      expect(env.infos[0]?.startsWith(text)).toBe(true);
      expect(env.infos[0]).toMatch(/1.?000 files/);
    });

    it('`again` is written sorted: [b, a] and [a, b] are the same task end (no write)', async () => {
      const env = await task(['a.ts', 'b.ts'], [['b.ts', 'a.ts']]);
      expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts']);
      const writes = env.writer.writes.length;
      env.store.setMetadata('ses_a', {
        [REVIEW_KEY]: { tasks: { msg_u1: { at: 1_000_000, again: ['b.ts', 'a.ts'] } } },
      });
      await settle();
      // The same set in the record's order: nothing to write for it.
      await env.states.setTasks(
        'ses_a',
        new Map([['msg_u1', { at: 1_000_000, again: ['a.ts', 'b.ts'] }]]),
      );
      expect(env.writer.writes).toHaveLength(writes);
    });
  });
});

describe('a commit and the record of a task that ended before it (#295, review 2)', () => {
  const stored = (extra: Record<string, unknown>) => ({
    [REVIEW_KEY]: { tasks: { msg_u1: { at: 5, ...extra } } },
  });

  it('N-c: a commit at a step of the last user turn `to` of a task clears `again`, the gap does not matter', async () => {
    const env = setup({ metadata: stored({ to: 'msg_u2', again: ['b.ts'] }) });
    env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
    env.store.turns.set('ses_a', [
      indexed('msg_u1', 100, ['a.ts']),
      indexed('msg_u2', 120, ['b.ts'], { gapAfter: true }),
    ]);
    env.store.emit(
      ['ses_a'],
      [{ sessionID: 'ses_a', to: 'msg_u2_step', holder: 'msg_u2', known: true }],
    );
    await settle();
    expect(tasks(env.store).msg_u1).toMatchObject({ to: 'msg_u2' });
    expect(tasks(env.store).msg_u1?.again).toBeUndefined();
  });

  it('N-c: the holder is the last user turn `to` but the index does not place the boundary (no `known`): the gap keeps the record', async () => {
    const env = setup({ metadata: stored({ to: 'msg_u2', again: ['b.ts'] }) });
    env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
    env.store.turns.set('ses_a', [
      indexed('msg_u1', 100, ['a.ts']),
      indexed('msg_u2', 120, ['b.ts'], { gapAfter: true }),
    ]);
    const writes = env.writer.writes.length;
    env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u2_step', holder: 'msg_u2' }]);
    await settle();
    expect(env.writer.writes).toHaveLength(writes);
    expect(tasks(env.store).msg_u1?.again).toEqual(['b.ts']);
  });
});

describe('the store and the summary together (#295, review 2)', () => {
  let counter = 0;
  const ev = (type: string, data: Json): ApiEvent => {
    counter++;
    return { type, id: `evt_${String(counter)}`, created: 1_000 + counter, data, raw: {} };
  };
  let real: SessionStore;
  let steps = 0;

  /** The real store drives the index and the commits; the summary reads them through the fake one. */
  function together(again: unknown) {
    const env = setup({ metadata: { [REVIEW_KEY]: { tasks: { msg_u1: { at: 5, again } } } } });
    env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
    real = new SessionStore({ debug: () => undefined, warn: () => undefined });
    env.store.reviewTurns = (id) => [...real.reviewTurns(id)];
    real.onDidChange((one) => {
      if (one.committed.length > 0) env.store.emit(['ses_a'], [...one.committed]);
    });
    apply(ev('session.created', { sessionID: 'ses_a', location: { directory: '/work' } }));
    return env;
  }
  function apply(...events: ApiEvent[]) {
    for (const event of events) real.applyEvent(event);
  }
  const start = () => apply(ev('session.execution.started', { sessionID: 'ses_a' }));
  const end = () => apply(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
  const deliver = (inboxID: string, type = 'user') =>
    apply(
      ev('session.inbox.enqueued', {
        sessionID: 'ses_a',
        inboxID,
        item: { type, payload: { text: 'go' }, delivery: 'steer' },
      }),
      ev('session.inbox.delivered', { sessionID: 'ses_a', inboxID }),
    );
  const step = (files: string[]) => {
    steps++;
    apply(
      ev('session.step.ended', {
        sessionID: 'ses_a',
        assistantMessageID: `msg_a${String(steps)}`,
        finish: 'stop',
        cost: 0,
        tokens: {},
        snapshot: 'snap',
        files,
      }),
    );
  };
  const commit = async (to: string) => {
    apply(ev('session.revert.committed', { sessionID: 'ses_a', to }));
    await settle();
  };
  /** U1 (a.ts, b.ts), then a subagent's result V1 (a.ts), both ended. */
  const taskAndResult = () => {
    start();
    deliver('msg_u1');
    step(['a.ts', 'b.ts']);
    end();
    start();
    deliver('msg_v1', 'synthetic');
    step(['a.ts']);
    end();
  };

  it('M-A: a turn the index missed the start of (a step with no turn open) gaps the turns before it: a commit that removes it leaves the record', async () => {
    const env = together(['b.ts']);
    taskAndResult();
    // An execution OpenCode started without a delivery event: its step goes to an unnamed turn.
    start();
    step(['b.ts']);
    expect(real.reviewTurn('ses_a', UNKNOWN_TURN)).toBeDefined();
    const writes = env.writer.writes.length;
    // A boundary the index does not know (a step past the cap): the unnamed turn goes with it.
    await commit('msg_x1');
    expect(real.reviewTurn('ses_a', UNKNOWN_TURN)).toBeUndefined();
    expect(env.writer.writes).toHaveLength(writes);
    expect(tasks(env.store).msg_u1?.again).toEqual(['b.ts']);
  });

  it('N-c: a resync while the session works gaps the turns: a commit after it leaves the record', async () => {
    const env = together(['b.ts']);
    start();
    deliver('msg_u1');
    step(['a.ts', 'b.ts']);
    // The stream was down while a result turn began: the resync finds the session working.
    real.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1 } }],
      active: { ses_a: { type: 'running' } },
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    expect(real.reviewTurn('ses_a', 'msg_u1')?.gapAfter).toBe(true);
    step(['b.ts']);
    end();
    const writes = env.writer.writes.length;
    await commit('msg_x1');
    expect(env.writer.writes).toHaveLength(writes);
    expect(tasks(env.store).msg_u1?.again).toEqual(['b.ts']);
  });

  it('control: no gap and a boundary before the result turn: the commit cut it, `again` goes', async () => {
    const env = together(['a.ts', 'b.ts']);
    taskAndResult();
    expect(real.reviewTurn('ses_a', 'msg_u1')?.gapAfter).toBeUndefined();
    await commit('msg_v0');
    expect(real.reviewTurn('ses_a', 'msg_v1')).toBeUndefined();
    expect(tasks(env.store).msg_u1?.again).toBeUndefined();
  });
});

describe('the subagents of a task (SPEC-CHG-10, #303)', () => {
  /** A subagent of `parent` named `agent`, with its index turns. */
  const subagent = (
    store: FakeStore,
    id: string,
    turns: IndexedTurn[],
    parent = 'ses_a',
    agent = 'explore',
  ) => {
    store.add(id, { parentID: parent, agent });
    store.turns.set(id, turns);
  };
  const view = (summary: TaskResults, to?: string) =>
    summary.view('ses_a', {
      task: { from: 'msg_u1', at: 1, ...(to === undefined ? {} : { to }) },
      key: to === undefined ? 'msg_u1' : `msg_u1${RANGE}${to}`,
    });
  const childTasks = (store: FakeStore) =>
    (tasks(store).msg_u1 as { subagents?: unknown } | undefined)?.subagents;

  it('0 subagents: no sources, no subagent lines, the record has none', async () => {
    const { store, review, summary } = setup();
    // A subagent that changed nothing in the task is no source.
    subagent(store, 'ses_c1', [indexed('msg_c1', 105)]);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    expect(childTasks(store)).toBeUndefined();
    const result = view(summary);
    expect(result.files.map((file) => file.sources)).toEqual([undefined]);
    expect(result.subagents).toBeUndefined();
    expect(result.bySubagents).toBeUndefined();
  });

  it('1 subagent: one row per path naming who changed it, the head counts them, Accept all takes both', async () => {
    const { store, review, summary, accepted } = setup();
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts', 'b.ts'])]);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set('ses_c1', 'msg_c1', [change('a.ts'), change('b.ts', { kind: 'added' })]);
    expect(summary.ended('ses_a', 100)).toBe(true);
    await settle();
    // The record keeps the source, so that a reload still finds it.
    expect(childTasks(store)).toEqual([{ session: 'ses_c1', from: 'msg_c1' }]);
    const result = view(summary);
    expect(result.files.map((file) => [file.path, file.sources])).toEqual([
      ['a.ts', [{}, { child: 'ses_c1', name: 'explore' }]],
      ['b.ts', [{ child: 'ses_c1', name: 'explore' }]],
    ]);
    expect(result.subagents).toEqual([{ id: 'ses_c1', name: 'explore', files: 2 }]);
    expect(result.bySubagents).toBe(2);
    expect(result.unresolved).toBe(2);
    expect(flagged(store)).toBe(true);
    // The child's turns are known under its own session, by the task.
    expect(summary.knows('ses_c1', 'msg_c1')).toBe(true);
    expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts')).toEqual([
      { session: 'ses_a', turn: 'msg_u1', path: 'a.ts' },
      { session: 'ses_c1', turn: 'msg_c1', path: 'a.ts' },
    ]);
    expect(summary.sourceOf('ses_a', 'msg_u1', 'ses_c1')).toEqual({
      sessionID: 'ses_c1',
      key: 'msg_c1',
    });
    expect(summary.sourceOf('ses_a', 'msg_u1', 'ses_other')).toBeUndefined();
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([
      { turn: 'msg_u1', path: 'a.ts' },
      { session: 'ses_c1', turn: 'msg_c1', path: 'a.ts' },
      { session: 'ses_c1', turn: 'msg_c1', path: 'b.ts' },
    ]);
    await settle();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  it('a row is resolved only when every source is: the root accepted alone keeps it open', async () => {
    const { store, review, summary, states } = setup();
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set('ses_c1', 'msg_c1', [change('a.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted' as const]]));
    await settle();
    expect(view(summary).files[0]?.state).toBe('unreviewed');
    expect(view(summary).unresolved).toBe(1);
    expect(flagged(store)).toBe(true);
    // Accept in the child's chat: the row is resolved, the root waits no more.
    await states.set('ses_c1', 'msg_c1', 1, new Map([['a.ts', 'accepted' as const]]));
    await settle();
    expect(view(summary).files[0]?.state).toBe('accepted');
    expect(flagged(store)).toBe(false);
  });

  it('two subagents and a grandchild change one file: one row, three sources by start', async () => {
    const { store, review, summary } = setup();
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
    subagent(store, 'ses_c2', [indexed('msg_c2', 106, ['a.ts'])], 'ses_a', 'general');
    subagent(store, 'ses_g1', [indexed('msg_g1', 107, ['a.ts'])], 'ses_c1', 'review');
    store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    review.set('ses_a', 'msg_u1', []);
    review.set('ses_c1', 'msg_c1', [change('a.ts')]);
    review.set('ses_c2', 'msg_c2', [change('a.ts')]);
    review.set('ses_g1', 'msg_g1', [change('a.ts')]);
    // A task whose subagents alone changed files waits too.
    expect(summary.ended('ses_a', 100)).toBe(true);
    await settle();
    const result = view(summary);
    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.sources?.map((source) => source.child)).toEqual([
      'ses_c1',
      'ses_c2',
      'ses_g1',
    ]);
    expect(result.subagents?.map((one) => one.files)).toEqual([1, 1, 1]);
    expect(result.bySubagents).toBe(1);
    expect(result.unresolved).toBe(1);
  });

  it('a resumed subagent (2 turns) is one range; its turns before and after the task are left out', async () => {
    const { store, review, summary } = setup();
    subagent(store, 'ses_c1', [
      indexed('msg_c0', 50, ['old.ts']),
      indexed('msg_c1', 105, ['a.ts']),
      indexed('msg_c2', 108, ['b.ts']),
      indexed('msg_c9', 2_000_000, ['late.ts']),
    ]);
    store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    review.set('ses_a', 'msg_u1', []);
    review.set('ses_c1', `msg_c1${RANGE}msg_c2`, [change('a.ts'), change('b.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    expect(childTasks(store)).toEqual([{ session: 'ses_c1', from: 'msg_c1', to: 'msg_c2' }]);
    expect(view(summary).files.map((file) => file.path)).toEqual(['a.ts', 'b.ts']);
    expect(summary.has('ses_c1', 'msg_c1', 'msg_c2')).toBe(true);
    expect(summary.knows('ses_c1', 'msg_c2')).toBe(true);
    expect(summary.knows('ses_c1', 'msg_c0')).toBe(false);
  });

  it(`5 and past ${String(MAX_TASK_SUBAGENTS)} subagents: at most ${String(MAX_TASK_SUBAGENTS)} sources, the rest as rows no diff lists`, async () => {
    for (const count of [5, MAX_TASK_SUBAGENTS + 1]) {
      const { store, review, summary } = setup();
      for (let i = 0; i < count; i++) {
        const id = `ses_c${String(i).padStart(3, '0')}`;
        const turn = `msg_c${String(i).padStart(3, '0')}`;
        subagent(store, id, [indexed(turn, 101 + i, [`s${String(i)}.ts`])]);
        review.set(id, turn, [change(`s${String(i)}.ts`)]);
      }
      store.turns.set('ses_a', [indexed('msg_u1', 100)]);
      review.set('ses_a', 'msg_u1', []);
      summary.ended('ses_a', 100);
      await settle();
      const result = view(summary);
      const kept = Math.min(count, MAX_TASK_SUBAGENTS);
      expect(result.subagents).toHaveLength(kept);
      expect(result.files).toHaveLength(kept);
      // Past the cap: its file is still a row (Accept and Open file), under the main session.
      expect(result.unlisted?.length ?? 0).toBe(count - kept);
      expect(result.unresolved).toBe(count);
      results?.dispose();
    }
  });

  it('a subagent changing 0, 1, 30 and 1,000 files: rows up to the cap, the rest counted and open', async () => {
    for (const count of [0, 1, 30, 1000]) {
      const { store, review, summary } = setup();
      subagent(store, 'ses_c1', [indexed('msg_c1', 105, paths(Math.min(count, 1000)))]);
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      review.set(
        'ses_c1',
        'msg_c1',
        paths(count).map((path) => change(path)),
      );
      summary.ended('ses_a', 100);
      await settle();
      const result = view(summary);
      expect(result.subagents?.[0]?.files ?? 0).toBe(Math.min(count, MAX_VIEW_CHANGES));
      expect(result.files.length + (result.moreChanges ?? 0)).toBe(1 + count);
      expect(result.files.length).toBeLessThanOrEqual(MAX_VIEW_CHANGES);
      expect(result.unresolved).toBe(1 + count);
      results?.dispose();
    }
  });

  it('a subagent not read yet keeps the result reading; its read comes a few at a time', async () => {
    const { store, review, summary } = setup();
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
    store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    review.set('ses_a', 'msg_u1', []);
    summary.ended('ses_a', 100);
    await settle();
    expect(view(summary).state).toBe('loading');
    review.set('ses_c1', 'msg_c1', [change('a.ts')]);
    expect(view(summary).state).toBe('ready');
  });

  it("snapshots off in a subagent: it adds no row, the result stays ready with the main session's rows", async () => {
    const { store, review, summary } = setup();
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['b.ts'])]);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set('ses_c1', 'msg_c1', [], 'snapshotsOff');
    summary.ended('ses_a', 100);
    await settle();
    const result = view(summary);
    expect(result.state).toBe('ready');
    expect(result.files.map((file) => file.path)).toEqual(['a.ts']);
    expect(result.subagents).toBeUndefined();
  });

  it("the 2,000-entry cap of the states is per session: 2,000 accepted in a subagent leave the root's own entries", async () => {
    const { store, review, summary, states } = setup();
    const many = paths(MAX_REVIEW_ENTRIES, 'c');
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, many)]);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set(
      'ses_c1',
      'msg_c1',
      many.map((path) => change(path)),
    );
    summary.ended('ses_a', 100);
    await settle();
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted' as const]]));
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(Object.keys(reviewOf(store.metadata('ses_c1')).turns.msg_c1?.files ?? {})).toHaveLength(
      MAX_REVIEW_ENTRIES,
    );
    expect(reviewOf(store.metadata('ses_a')).turns.msg_u1?.files['a.ts']).toBe('accepted');
    expect(flagged(store)).toBe(false);
  });

  it('a deleted subagent: its paths stay rows (Accept, Open file) under the main session', async () => {
    const { store, review, summary, accepted } = setup();
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
    store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    review.set('ses_a', 'msg_u1', []);
    review.set('ses_c1', 'msg_c1', [change('a.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    store.records.delete('ses_c1');
    store.emit(['ses_c1']);
    const result = view(summary);
    expect(result.files).toEqual([]);
    expect(result.unlisted).toEqual([
      {
        path: 'a.ts',
        state: 'unreviewed',
        sources: [{ child: 'ses_c1', name: 'explore', deleted: true }],
      },
    ]);
    expect(result.subagents).toEqual([{ id: 'ses_c1', name: 'explore', files: 1, deleted: true }]);
    expect(summary.sourceOf('ses_a', 'msg_u1', 'ses_c1')).toBeUndefined();
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([{ turn: 'msg_u1', path: 'a.ts' }]);
  });

  it('Discard all takes every source, a file one of whose changes needs Revert is left out whole', async () => {
    const { store, review, summary, discarded } = setup();
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts', 'bin.png'])]);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts', 'bin.png'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts'), change('bin.png')]);
    review.set('ses_c1', 'msg_c1', [change('a.ts'), change('bin.png', { binary: true })]);
    summary.ended('ses_a', 100);
    await settle();
    await summary.discardAll('ses_a', 'msg_u1');
    expect(discarded.at(-1)).toEqual({
      changes: [
        { turn: 'msg_u1', path: 'a.ts' },
        { session: 'ses_c1', turn: 'msg_c1', path: 'a.ts' },
      ],
      skipped: ['bin.png'],
    });
  });

  it('after a reload the record names the sources: rows, states and Accept all still cover them', async () => {
    const first = setup();
    subagent(first.store, 'ses_c1', [indexed('msg_c1', 105, ['b.ts'])]);
    first.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    first.review.set('ses_a', 'msg_u1', [change('a.ts')]);
    first.summary.ended('ses_a', 100);
    await settle();
    const metadata = first.store.metadata('ses_a');
    first.summary.dispose();
    // A new window: no index turns, the record only.
    const { store, review, summary, accepted } = setup({ metadata });
    store.add('ses_c1', { parentID: 'ses_a', agent: 'explore' });
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set('ses_c1', 'msg_c1', [change('b.ts')]);
    expect(summary.knows('ses_c1', 'msg_c1')).toBe(true);
    const result = view(summary);
    expect(result.files.map((file) => file.path)).toEqual(['a.ts', 'b.ts']);
    expect(result.unresolved).toBe(2);
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([
      { turn: 'msg_u1', path: 'a.ts' },
      { session: 'ses_c1', turn: 'msg_c1', path: 'b.ts' },
    ]);
  });

  /** The record of the first window, read by a new one (a reload): the store's sessions stay. */
  const reload = async (first: ReturnType<typeof setup>) => {
    await settle();
    const metadata = first.store.metadata('ses_a');
    const children = [...first.store.records.values()].filter((one) => one.id !== 'ses_a');
    first.summary.dispose();
    const next = setup({ metadata });
    for (const child of children) next.store.records.set(child.id, child);
    return next;
  };

  it("the plan order: Accept in the subagent's chat, a reload, then the row in the main session", async () => {
    const first = setup();
    subagent(first.store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
    first.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    first.review.set('ses_a', 'msg_u1', [change('a.ts')]);
    first.review.set('ses_c1', 'msg_c1', [change('a.ts')]);
    first.summary.ended('ses_a', 100);
    await settle();
    // The subagent's own chat accepts its change first.
    await first.states.set('ses_c1', 'msg_c1', 1, new Map([['a.ts', 'accepted' as const]]));
    const { store, review, summary, states } = await reload(first);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set('ses_c1', 'msg_c1', [change('a.ts')]);
    // The manager knows the subagent's turns by the task, with no index and no history.
    expect(summary.knows('ses_c1', 'msg_c1')).toBe(true);
    expect(summary.knows('ses_c1', 'msg_c9')).toBe(false);
    expect(summary.knows('ses_a', 'msg_u1')).toBe(false);
    expect(view(summary).files[0]?.state).toBe('unreviewed');
    expect(view(summary).unresolved).toBe(1);
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted' as const]]));
    await settle();
    expect(view(summary).files[0]?.state).toBe('accepted');
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  it(`${String(MAX_TASK_SUBAGENTS + 1)} subagents with a reload: the one past the cap keeps the task open until Accept all`, async () => {
    const first = setup();
    for (let i = 0; i <= MAX_TASK_SUBAGENTS; i++) {
      const id = `ses_c${String(i).padStart(3, '0')}`;
      const turn = `msg_c${String(i).padStart(3, '0')}`;
      subagent(first.store, id, [indexed(turn, 101 + i, [`s${String(i)}.ts`])]);
      first.review.set(id, turn, [change(`s${String(i)}.ts`)]);
    }
    first.store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    first.review.set('ses_a', 'msg_u1', []);
    first.summary.ended('ses_a', 100);
    await settle();
    // This window: its row names "1 more subagent", not the main session.
    const seen = view(first.summary);
    expect(seen.unlisted).toEqual([
      { path: `s${String(MAX_TASK_SUBAGENTS)}.ts`, state: 'unreviewed', sources: [{ more: 1 }] },
    ]);
    expect(tasks(first.store).msg_u1).toMatchObject({ moreSubagents: 1, moreFiles: 1 });
    const { store, review, summary, accepted } = await reload(first);
    review.set('ses_a', 'msg_u1', []);
    for (let i = 0; i <= MAX_TASK_SUBAGENTS; i++) {
      const id = `ses_c${String(i).padStart(3, '0')}`;
      review.set(id, `msg_c${String(i).padStart(3, '0')}`, [change(`s${String(i)}.ts`)]);
    }
    // After the reload its file has no row: counted, open.
    const result = view(summary);
    expect(result.files).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(result.moreChanges).toBe(1);
    expect(result.unresolved).toBe(MAX_TASK_SUBAGENTS + 1);
    summary.refreshAll();
    await settle();
    expect(flagged(store)).toBe(true);
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(accepted.at(-1)).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(tasks(store).msg_u1?.moreSubagents).toBeUndefined();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  it('a subagent deleted after the task end, then a reload: open with one file counted until Accept all', async () => {
    const first = setup();
    subagent(first.store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
    first.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    first.review.set('ses_a', 'msg_u1', [change('a.ts')]);
    first.review.set('ses_c1', 'msg_c1', [change('c.ts')]);
    first.summary.ended('ses_a', 100);
    await settle();
    first.store.records.delete('ses_c1');
    const { store, review, summary, states } = await reload(first);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted' as const]]));
    await settle();
    const result = view(summary);
    expect(result.subagents).toEqual([{ id: 'ses_c1', files: 0, deleted: true }]);
    expect(result.moreChanges).toBe(1);
    expect(result.unresolved).toBe(1);
    expect(flagged(store)).toBe(true);
    expect(tasks(store).msg_u1?.done).toBeUndefined();
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(childTasks(store)).toBeUndefined();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  it('#343 (review 2 of #350, R2-N5): a record whose sources a size fold turned into counts (`folded`): the task result says its counts are a lower bound (`atLeast`), until Accept all clears them; without the mark, it does not', async () => {
    for (const [folded, count] of [
      [true, 1],
      [false, 1],
      [true, 5],
    ] as const) {
      const first = setup();
      subagent(first.store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
      first.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      first.review.set('ses_a', 'msg_u1', [change('a.ts')]);
      first.review.set('ses_c1', 'msg_c1', [change('c.ts')]);
      first.summary.ended('ses_a', 100);
      await settle();
      const stored = reviewOf(first.store.metadata('ses_a')).tasks.msg_u1;
      if (!stored) throw new Error('no record');
      const metadata = withStates(
        first.store.metadata('ses_a'),
        new Map(),
        1,
        new Map([
          [
            'msg_u1',
            {
              at: stored.at,
              ...(stored.to === undefined ? {} : { to: stored.to }),
              subagents: [],
              moreSubagents: count,
              moreFiles: count,
              ...(folded ? { folded: true as const } : {}),
            },
          ],
        ]),
      );
      if (metadata === undefined) throw new Error('no change');
      first.store.setMetadata('ses_a', metadata);
      const { store, review, summary } = await reload(first);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      summary.refreshAll();
      await settle();
      expect(view(summary).moreChanges).toBe(count);
      expect(view(summary).atLeast).toBe(folded ? true : undefined);
      await summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(tasks(store).msg_u1?.moreFiles).toBeUndefined();
      expect(view(summary).atLeast).toBeUndefined();
      summary.dispose();
    }
  });

  it('#343 (review 1 of #350, M2): Accept all of a counted task keeps the counts another window wrote after this window read the record (over-mark)', async () => {
    const first = setup();
    subagent(first.store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
    first.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    first.review.set('ses_a', 'msg_u1', [change('a.ts')]);
    first.review.set('ses_c1', 'msg_c1', [change('c.ts')]);
    first.summary.ended('ses_a', 100);
    await settle();
    first.store.records.delete('ses_c1');
    const { store, review, summary, states, writer } = await reload(first);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted' as const]]));
    await settle();
    expect(view(summary).unresolved).toBe(1);
    // Right after Accept all read the record, another window counts more of the task; this window
    // has not read that back when its write runs.
    let armed = false;
    let once = true;
    const setTasks = states.setTasks.bind(states);
    vi.spyOn(states, 'setTasks').mockImplementation((id, patches) => {
      armed = once;
      once = false;
      return setTasks(id, patches);
    });
    const update = writer.update.bind(writer);
    vi.spyOn(writer, 'update').mockImplementation((id, change) => {
      if (armed) {
        armed = false;
        const root = store.records.get('ses_a');
        const stored = reviewOf(root?.metadata ?? {}).tasks.msg_u1;
        if (root && stored) {
          const metadata = withStates(
            root.metadata,
            new Map(),
            1,
            new Map([
              [
                'msg_u1',
                {
                  at: stored.at,
                  ...(stored.to === undefined ? {} : { to: stored.to }),
                  moreSubagents: 3,
                  moreFiles: 4,
                },
              ],
            ]),
          );
          if (metadata !== undefined) store.records.set('ses_a', { ...root, metadata });
        }
      }
      return update(id, change);
    });
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(tasks(store).msg_u1).toMatchObject({ moreSubagents: 3, moreFiles: 4 });
    expect(tasks(store).msg_u1?.done).toBeUndefined();
  });

  it('snapshots off with only counted files after a reload: the result is ready with Accept all, which clears them (review 2, M2)', async () => {
    const first = setup();
    subagent(first.store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
    first.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    first.review.set('ses_a', 'msg_u1', [change('a.ts')]);
    first.review.set('ses_c1', 'msg_c1', [change('c.ts')]);
    first.summary.ended('ses_a', 100);
    await settle();
    first.store.records.delete('ses_c1');
    const { store, review, summary } = await reload(first);
    // The project keeps no snapshots: the root lists no rows after the reload.
    review.set('ses_a', 'msg_u1', [], 'snapshotsOff');
    summary.refreshAll();
    await settle();
    const result = view(summary);
    expect(result.state).toBe('ready');
    expect(result.files).toEqual([]);
    expect(result.moreChanges).toBe(1);
    expect(result.unresolved).toBe(1);
    expect(flagged(store)).toBe(true);
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(childTasks(store)).toBeUndefined();
    expect(view(summary).state).toBe('snapshotsOff');
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  it('a subagent whose changes OpenCode no longer has (`unavailable`): counted, open until Accept all, never cleared silently (review 2, M3)', async () => {
    const { store, review, summary, states } = setup();
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    // A revert of the subagent committed from another client: its range reads as `unavailable`.
    review.set('ses_c1', 'msg_c1', [], 'unavailable');
    summary.ended('ses_a', 100);
    await settle();
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted' as const]]));
    await settle();
    const result = view(summary);
    expect(result.files.map((file) => file.path)).toEqual(['a.ts']);
    expect(result.moreChanges).toBe(1);
    expect(result.unresolved).toBe(1);
    summary.refreshAll();
    await settle();
    expect(flagged(store)).toBe(true);
    expect(tasks(store).msg_u1?.done).toBeUndefined();
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(view(summary).moreChanges).toBeUndefined();
    expect(view(summary).unresolved).toBe(0);
    expect(childTasks(store)).toBeUndefined();
    summary.refreshAll();
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it('a record naming a sibling root and an unknown ID: neither is a source with actions (review 1, M4)', async () => {
    const metadata = {
      'vscodeExt.review': {
        turns: {},
        tasks: {
          msg_u1: {
            at: 1,
            subagents: [
              { session: 'ses_b', from: 'msg_b1' },
              { session: 'ses_x', from: 'msg_x1' },
              { session: 'ses_a', from: 'msg_u1' },
            ],
          },
        },
      },
    };
    const { store, review, summary } = setup({ metadata });
    // Another root of the store, with a change to the same path.
    store.add('ses_b');
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set('ses_b', 'msg_b1', [change('a.ts'), change('b.ts')]);
    const result = view(summary);
    expect(result.files.map((file) => [file.path, file.sources])).toEqual([['a.ts', [{}]]]);
    // The unknown one is a name only (deleted), with no actions.
    expect(result.subagents).toEqual([{ id: 'ses_x', files: 0, deleted: true }]);
    expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts')).toEqual([
      { session: 'ses_a', turn: 'msg_u1', path: 'a.ts' },
    ]);
    expect(summary.sourceOf('ses_a', 'msg_u1', 'ses_b')).toBeUndefined();
    expect(summary.sourceOf('ses_a', 'msg_u1', 'ses_x')).toBeUndefined();
    expect(summary.sources('ses_a', 'msg_u1')).toEqual([{ sessionID: 'ses_a', key: 'msg_u1' }]);
    expect(summary.knows('ses_b', 'msg_b1')).toBe(false);
    expect(summary.hasRow('ses_a', 'msg_u1', 'b.ts', () => false)).toBe(false);
  });

  it('a cache that holds one set: a view sent again keeps the rows of every subagent (review 1, M5)', async () => {
    const { store, review, summary } = setup();
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['b.ts'])]);
    subagent(store, 'ses_c2', [indexed('msg_c2', 106, ['c.ts'])]);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set('ses_c1', 'msg_c1', [change('b.ts')]);
    review.set('ses_c2', 'msg_c2', [change('c.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    const placement = { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' };
    expect(summary.view('ses_a', placement).files.map((file) => file.path)).toEqual([
      'a.ts',
      'b.ts',
      'c.ts',
    ]);
    // The cache let all but one go.
    review.cached.delete('msg_u1');
    review.cached.delete('msg_c1');
    const again = summary.view('ses_a', placement, undefined, { again: true });
    expect(again.files.map((file) => file.path)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(again.state).toBe('ready');
    expect(again.unresolved).toBe(3);
  });

  it('a descendant with no user turn in the task: its paths are rows of "1 more subagent", open until accepted', async () => {
    const { store, review, summary } = setup();
    // Only a synthetic turn in the window: no source.
    subagent(store, 'ses_c1', [indexed('msg_c1', 105, ['o.ts'], { synthetic: true })]);
    store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    review.set('ses_a', 'msg_u1', []);
    expect(summary.ended('ses_a', 100)).toBe(true);
    await settle();
    const result = view(summary);
    expect(result.unlisted).toEqual([
      { path: 'o.ts', state: 'unreviewed', sources: [{ more: 1 }] },
    ]);
    expect(result.unresolved).toBe(1);
  });
});

describe('a subagent deleted before the task end (#323, SPEC-CHG-10)', () => {
  const view = (summary: TaskResults) =>
    summary.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
  const childTasks = (store: FakeStore) =>
    (tasks(store).msg_u1 as { subagents?: unknown[] } | undefined)?.subagents;
  /** A subagent the store tells of (its turns), then deletes: the store's index goes with it. */
  const seen = (
    store: FakeStore,
    id: string,
    turns: IndexedTurn[],
    extra: Partial<SessionRecord> = {},
  ) => {
    store.add(id, { parentID: 'ses_a', agent: 'explore', ...extra });
    store.turns.set(id, turns);
    store.emit([id]);
  };
  const gone = (store: FakeStore, ...ids: string[]) => {
    for (const id of ids) {
      store.records.delete(id);
      store.turns.delete(id);
      store.emit([id]);
    }
  };

  it('0, 1 and 5 subagents deleted before the task end, with 0, 1 and 30 files: rows with Accept and Open file, counted, waiting for review', async () => {
    for (const count of [0, 1, 5]) {
      for (const files of [0, 1, 30]) {
        const { store, review, summary, accepted } = setup();
        const ids = Array.from({ length: count }, (_, i) => `ses_c${String(i)}`);
        ids.forEach((id, i) => {
          seen(store, id, [indexed(`msg_c${String(i)}`, 101 + i, paths(files, `c${String(i)}_`))]);
        });
        gone(store, ...ids);
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        expect(summary.ended('ses_a', 100)).toBe(true);
        await settle();
        // A subagent that named no file is no source.
        const sources = files === 0 ? [] : ids;
        expect(childTasks(store) ?? []).toEqual(
          sources.map((id, i) => ({ session: id, from: `msg_c${String(i)}` })),
        );
        const result = view(summary);
        expect(result.files.map((file) => file.path)).toEqual(['a.ts']);
        expect(result.subagents ?? []).toEqual(
          sources.map((id) => ({ id, name: 'explore', files, deleted: true })),
        );
        const rows = result.unlisted ?? [];
        expect(rows).toHaveLength(sources.length * files);
        for (const row of rows) {
          const id = `ses_c${row.path.slice(1, row.path.indexOf('_'))}`;
          expect(row).toEqual({
            path: row.path,
            state: 'unreviewed',
            sources: [{ child: id, name: 'explore', deleted: true }],
          });
        }
        // "N files changed (M by subagents)" and "waiting for review".
        expect(result.bySubagents ?? 0).toBe(sources.length * files);
        expect(result.unresolved).toBe(1 + sources.length * files);
        expect(flagged(store)).toBe(true);
        // Accept all takes them under the main session (no session of theirs is left).
        await summary.acceptAll('ses_a', 'msg_u1');
        await settle();
        expect(accepted.at(-1)).toHaveLength(1 + sources.length * files);
        expect(accepted.at(-1)?.every((ref) => ref.session === undefined)).toBe(true);
        expect(view(summary).unresolved).toBe(0);
        expect(flagged(store)).toBe(false);
        results?.dispose();
      }
    }
  });

  it(`a deleted subagent past ${String(MAX_VIEW_CHANGES)} files: rows up to the cap, the rest counted, open until Accept all`, async () => {
    const { store, review, summary } = setup();
    seen(store, 'ses_c1', [indexed('msg_c1', 105, paths(MAX_VIEW_CHANGES + 5), { more: 7 })]);
    gone(store, 'ses_c1');
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    const result = view(summary);
    expect(result.files.length + (result.unlisted?.length ?? 0)).toBe(MAX_VIEW_CHANGES);
    expect(result.subagents?.[0]?.files).toBe(MAX_VIEW_CHANGES);
    // One path past the rows, and its paths past those kept are not known: one more file counts,
    // so the task stays open. Each counts once.
    expect(result.moreChanges).toBe(2);
    expect(result.unresolved).toBe(1 + MAX_VIEW_CHANGES + 1);
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  it("a deleted subagent that changed the same file as the main session: one row naming both, resolved by the main session's Accept, not by its Discard (#333)", async () => {
    const { store, review, summary, states, discarded } = setup();
    seen(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts', 'b.ts'])]);
    gone(store, 'ses_c1');
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    const mark = { child: 'ses_c1', name: 'explore', deleted: true };
    const result = view(summary);
    expect(result.files.map((file) => [file.path, file.sources])).toEqual([['a.ts', [{}, mark]]]);
    expect(result.unlisted).toEqual([{ path: 'b.ts', state: 'unreviewed', sources: [mark] }]);
    expect(result.bySubagents).toBe(2);
    expect(result.unresolved).toBe(2);
    // No action reaches the deleted session: the row acts on the main session's change alone, and
    // its Discard's message says that the subagent's change stays (#333).
    expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts')).toEqual([
      { session: 'ses_a', turn: 'msg_u1', path: 'a.ts', subagentToo: true },
    ]);
    expect(summary.sourceOf('ses_a', 'msg_u1', 'ses_c1')).toBeUndefined();
    expect(summary.sources('ses_a', 'msg_u1')).toEqual([{ sessionID: 'ses_a', key: 'msg_u1' }]);
    expect(summary.hasRow('ses_a', 'msg_u1', 'b.ts', () => false)).toBe(true);
    // Discard all takes only the main session's change; b.ts has no change to take out.
    await summary.discardAll('ses_a', 'msg_u1');
    expect(discarded.at(-1)?.changes).toEqual([
      { turn: 'msg_u1', path: 'a.ts', subagentToo: true },
    ]);
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted' as const]]));
    await settle();
    expect(view(summary).files[0]?.state).toBe('accepted');
    expect(view(summary).unresolved).toBe(1);
    expect(flagged(store)).toBe(true);
    await states.set('ses_a', 'msg_u1', 1, new Map([['b.ts', 'accepted' as const]]));
    await settle();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  describe("the main session's Discard of a file a deleted subagent changed too (#333; review 1 of #323, M2)", () => {
    /** The main session discards its change of these paths, as `ReviewActions.discard` writes it. */
    const discard = (states: ReturnType<typeof setup>['states'], ...files: string[]) =>
      states.set('ses_a', 'msg_u1', 1, new Map(files.map((path) => [path, 'discarded' as const])));

    it('0, 1 and 3 deleted subagents on one path: the row stays open after the Discard, the row Accept resolves it', async () => {
      for (const count of [0, 1, 3]) {
        const { store, review, summary, states } = setup();
        const ids = Array.from({ length: count }, (_, i) => `ses_c${String(i)}`);
        ids.forEach((id, i) => {
          seen(store, id, [indexed(`msg_c${String(i)}`, 101 + i, ['a.ts'])]);
        });
        gone(store, ...ids);
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        summary.ended('ses_a', 100);
        await settle();
        expect(view(summary).files[0]?.sources?.length ?? 1).toBe(1 + count);
        await discard(states, 'a.ts');
        await settle();
        // The main session's state is discarded, the deleted part's is open (over-mark).
        const after = view(summary);
        expect(after.files[0]?.state).toBe(count === 0 ? 'discarded' : 'unreviewed');
        expect(after.unresolved).toBe(count === 0 ? 0 : 1);
        expect(flagged(store)).toBe(count > 0);
        expect(tasks(store).msg_u1?.done).toBe(count === 0 ? true : undefined);
        // The row Accept: no change of the main session to write (it stays discarded), the deleted
        // parts are taken.
        summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
        await settle();
        expect(view(summary).files[0]?.state).toBe('discarded');
        expect(view(summary).unresolved).toBe(0);
        expect(flagged(store)).toBe(false);
        expect(tasks(store).msg_u1?.done).toBe(true);
        results?.dispose();
      }
    });

    it('a subagent whose write the main session diff holds too (P8, "foreground") and one that wrote after the main session step ("background"): both stay open (nothing tells them apart)', async () => {
      for (const [at, after] of [
        // During the main session's step: the main session's index names its write too.
        [101, false],
        // After it: a turn its result started follows.
        [105, true],
      ] as const) {
        const { store, review, summary, states } = setup();
        seen(store, 'ses_c1', [indexed('msg_c1', at, ['a.ts'])]);
        gone(store, 'ses_c1');
        store.turns.set('ses_a', [
          indexed('msg_u1', 100, ['a.ts']),
          ...(after ? [indexed('msg_r1', 110, [], { synthetic: true })] : []),
        ]);
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        summary.ended('ses_a', 100);
        await settle();
        await discard(states, 'a.ts');
        await settle();
        expect(view(summary).files[0]?.state).toBe('unreviewed');
        expect(flagged(store)).toBe(true);
        results?.dispose();
      }
    });

    it('Accept all after the Discard takes the deleted parts (none of the main session is written again); a path changed again is skipped and stays open', async () => {
      const { store, review, summary, states, accepted, infos } = setup();
      seen(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts', 'b.ts', 'c.ts'])]);
      gone(store, 'ses_c1');
      // c.ts changed again after the task (#286): Accept all skips it everywhere.
      store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts', 'c.ts']),
        indexed('msg_r1', 110, ['c.ts'], { synthetic: true }),
      ]);
      review.set('ses_a', 'msg_u1', [change('a.ts'), change('c.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      await discard(states, 'a.ts');
      await settle();
      expect(view(summary).unresolved).toBe(3);
      await summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      // b.ts under the main session (no session of the subagent is left); a.ts has nothing to write.
      expect(accepted.at(-1)).toEqual([{ turn: 'msg_u1', path: 'b.ts' }]);
      expect(infos.at(-1)).toMatch(/^Accept all skipped 1 file /);
      const result = view(summary);
      expect(result.files.map((file) => [file.path, file.state])).toEqual([
        ['a.ts', 'discarded'],
        ['c.ts', 'unreviewed'],
      ]);
      expect(result.unresolved).toBe(1);
      expect(flagged(store)).toBe(true);
      summary.acceptParts('ses_a', 'msg_u1', 'c.ts');
      await states.set('ses_a', 'msg_u1', 1, new Map([['c.ts', 'accepted' as const]]));
      await settle();
      expect(view(summary).unresolved).toBe(0);
      expect(flagged(store)).toBe(false);
    });

    it(`30 and ${String(MAX_VIEW_CHANGES + 5)} shared paths, all discarded: each one kept of the subagent stays open, those past them count one file, until Accept all`, async () => {
      for (const count of [30, MAX_VIEW_CHANGES + 5]) {
        const { store, review, summary, states } = setup();
        const all = paths(count);
        seen(store, 'ses_c1', [indexed('msg_c1', 105, all)]);
        gone(store, 'ses_c1');
        store.turns.set('ses_a', [indexed('msg_u1', 100, all)]);
        review.set(
          'ses_a',
          'msg_u1',
          all.map((path) => change(path)),
        );
        summary.ended('ses_a', 100);
        await settle();
        await discard(states, ...all);
        await settle();
        const result = view(summary);
        expect(result.files.length).toBe(Math.min(count, MAX_VIEW_CHANGES));
        expect(result.files.every((file) => file.state === 'unreviewed')).toBe(true);
        // Past the paths kept of it (the cap of its rows), its part is not known: one file more.
        expect(result.unresolved).toBe(count > MAX_VIEW_CHANGES ? MAX_VIEW_CHANGES + 1 : count);
        expect(flagged(store)).toBe(true);
        await summary.acceptAll('ses_a', 'msg_u1');
        await settle();
        expect(view(summary).unresolved).toBe(0);
        expect(flagged(store)).toBe(false);
        results?.dispose();
      }
    });

    it('a subagent deleted after the task end (#303): the same, its part under the main session stays open after the Discard', async () => {
      const { store, review, summary, states } = setup();
      seen(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
      review.set('ses_c1', 'msg_c1', [change('a.ts')]);
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      // Its own chat accepted its change, then it was deleted: its states went with it.
      await states.set('ses_c1', 'msg_c1', 1, new Map([['a.ts', 'accepted' as const]]));
      gone(store, 'ses_c1');
      await discard(states, 'a.ts');
      await settle();
      expect(view(summary).files[0]).toMatchObject({ path: 'a.ts', state: 'unreviewed' });
      expect(flagged(store)).toBe(true);
      expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts', { listedOnly: true })).toEqual([
        { session: 'ses_a', turn: 'msg_u1', path: 'a.ts', subagentToo: true },
      ]);
      summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
      await settle();
      expect(flagged(store)).toBe(false);
    });

    it('a reload after the Discard: the deleted subagent counts as one file, open until Accept all', async () => {
      const first = setup();
      seen(first.store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
      gone(first.store, 'ses_c1');
      first.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      first.review.set('ses_a', 'msg_u1', [change('a.ts')]);
      first.summary.ended('ses_a', 100);
      await settle();
      await discard(first.states, 'a.ts');
      await settle();
      expect(flagged(first.store)).toBe(true);
      const metadata = first.store.metadata('ses_a');
      first.summary.dispose();
      const { store, review, summary } = setup({ metadata });
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      summary.refreshAll();
      await settle();
      const result = view(summary);
      expect(result.files[0]?.state).toBe('discarded');
      expect(result.unresolved).toBe(1);
      expect(flagged(store)).toBe(true);
      // The row Accept has no rows of the deleted subagent to take here: Accept all does.
      summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
      await settle();
      expect(flagged(store)).toBe(true);
      await summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(view(summary).unresolved).toBe(0);
      expect(flagged(store)).toBe(false);
    });

    it('Discard all names the shared paths for its message; a path the main session discarded already is not taken again', async () => {
      const { store, review, summary, states, discarded } = setup();
      seen(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts', 'b.ts'])]);
      gone(store, 'ses_c1');
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts', 'b.ts', 'c.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts'), change('c.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      await discard(states, 'b.ts');
      await settle();
      await summary.discardAll('ses_a', 'msg_u1');
      expect(discarded.at(-1)?.changes).toEqual([
        { turn: 'msg_u1', path: 'a.ts', subagentToo: true },
        { turn: 'msg_u1', path: 'c.ts' },
      ]);
    });

    it('M2 (review 1 of #335): Discard all with nothing left but parts the Discard left open says so (1 and 3 files); a part the row Accept took is not marked', async () => {
      for (const count of [1, 3]) {
        const { store, review, summary, states, discarded, infos } = setup();
        const all = paths(count);
        seen(store, 'ses_c1', [indexed('msg_c1', 105, all)]);
        gone(store, 'ses_c1');
        store.turns.set('ses_a', [indexed('msg_u1', 100, all)]);
        review.set(
          'ses_a',
          'msg_u1',
          all.map((path) => change(path)),
        );
        summary.ended('ses_a', 100);
        await settle();
        await discard(states, ...all);
        await settle();
        await summary.discardAll('ses_a', 'msg_u1');
        expect(discarded).toEqual([]);
        expect(infos).toEqual([
          count === 1
            ? 'The main session’s change to 1 file of this task is discarded already, but a subagent’s change to it is still to review: accept it.'
            : 'The main session’s changes to 3 files of this task are discarded already, but a subagent’s change to each of them is still to review: accept them.',
        ]);
        results?.dispose();
      }
      // N1: once the row Accept took the part, a Discard's ref no longer names it.
      const { store, review, summary } = setup();
      seen(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
      gone(store, 'ses_c1');
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
      expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts', { listedOnly: true })).toEqual([
        { session: 'ses_a', turn: 'msg_u1', path: 'a.ts' },
      ]);
    });

    it('M1 (review 1 of #335): "N more subagents" on a path the main session lists: a deleted one past the 50-source cap, a deleted one and a live one without a user turn; the Discard leaves their part open', async () => {
      for (const kind of ['past the cap', 'deleted, no user turn', 'live, no user turn'] as const) {
        const { store, review, summary, states } = setup();
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        if (kind === 'past the cap') {
          // 50 live sources take the slots first (review 1 of #323, N3).
          for (let i = 0; i < MAX_TASK_SUBAGENTS; i++) {
            const id = `ses_l${String(i).padStart(2, '0')}`;
            const turn = `msg_l${String(i).padStart(2, '0')}`;
            seen(store, id, [indexed(turn, 110 + i, [`l${String(i)}.ts`])]);
            review.set(id, turn, [change(`l${String(i)}.ts`)]);
          }
          seen(store, 'ses_d1', [indexed('msg_d1', 105, ['a.ts'])]);
          gone(store, 'ses_d1');
        } else {
          seen(store, 'ses_d1', [indexed('msg_d1', 105, ['a.ts'], { synthetic: true })]);
          if (kind === 'deleted, no user turn') gone(store, 'ses_d1');
        }
        summary.ended('ses_a', 100);
        await settle();
        const row = () => view(summary).files.find((file) => file.path === 'a.ts');
        expect(row()?.sources).toEqual([{}, { more: 1 }]);
        await discard(states, 'a.ts');
        await settle();
        expect(row()?.state, kind).toBe('unreviewed');
        expect(flagged(store), kind).toBe(true);
        expect(tasks(store).msg_u1?.done).toBeUndefined();
        expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts', { listedOnly: true })).toEqual([
          { session: 'ses_a', turn: 'msg_u1', path: 'a.ts', subagentToo: true },
        ]);
        if (kind === 'deleted, no user turn') {
          // The row Accept takes their part (this window's).
          summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
        } else {
          await summary.acceptAll('ses_a', 'msg_u1');
        }
        await settle();
        expect(row()?.state, kind).toBe('discarded');
        expect(view(summary).unresolved, kind).toBe(0);
        expect(flagged(store), kind).toBe(false);
        results?.dispose();
      }
    });

    it('R2-M1 (review 2 of #335): Accept all skips a path that changed again; "N more subagents"\' part of it stays open after a later Discard of the main session\'s change', async () => {
      const { store, review, summary, states, accepted, infos } = setup();
      store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts', 'b.ts']),
        indexed('msg_r1', 110, ['a.ts'], { synthetic: true }),
      ]);
      review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
      // A subagent without a user turn: one of "N more subagents".
      seen(store, 'ses_m1', [indexed('msg_m1', 105, ['a.ts', 'b.ts'], { synthetic: true })]);
      summary.ended('ses_a', 100);
      await settle();
      const row = (path: string) => view(summary).files.find((file) => file.path === path);
      expect(row('a.ts')?.sources).toEqual([{}, { more: 1 }]);
      await summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(accepted.at(-1)).toEqual([{ turn: 'msg_u1', path: 'b.ts' }]);
      expect(infos.at(-1)).toMatch(/^Accept all skipped 1 file /);
      expect(row('b.ts')?.state).toBe('accepted');
      expect(row('a.ts')?.state).toBe('unreviewed');
      // The main session's Discard of a.ts takes out its change alone: their part stays open.
      await discard(states, 'a.ts');
      await settle();
      expect(row('a.ts')?.state).toBe('unreviewed');
      expect(view(summary).unresolved).toBe(1);
      expect(flagged(store)).toBe(true);
      expect(tasks(store).msg_u1?.done).toBeUndefined();
      expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts', { listedOnly: true })).toEqual([
        { session: 'ses_a', turn: 'msg_u1', path: 'a.ts', subagentToo: true },
      ]);
      summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
      await settle();
      expect(row('a.ts')?.state).toBe('discarded');
      expect(view(summary).unresolved).toBe(0);
      expect(flagged(store)).toBe(false);
    });

    it('review 2 of #342, M1: every row of "N more subagents" accepted (1 and 3 of them) and the main session’s row reviewed: the record is `done`, so nothing waits after a reload', async () => {
      for (const count of [1, 3]) {
        const { store, review, summary, states } = setup();
        // Each subagent without a user turn changed a file the main session changed too: a row.
        const files = Array.from({ length: count }, (_, i) => `m${String(i)}.ts`);
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts', ...files])]);
        review.set(
          'ses_a',
          'msg_u1',
          ['a.ts', ...files].map((path) => change(path)),
        );
        files.forEach((path, i) => {
          seen(store, `ses_m${String(i)}`, [
            indexed(`msg_m${String(i)}`, 105 + i, [path], { synthetic: true }),
          ]);
        });
        summary.ended('ses_a', 100);
        await settle();
        expect(tasks(store).msg_u1).toMatchObject({ moreSubagents: count, moreFiles: count });
        await states.set(
          'ses_a',
          'msg_u1',
          1,
          new Map(['a.ts', ...files].map((path) => [path, 'accepted' as const])),
        );
        for (const path of files) summary.acceptParts('ses_a', 'msg_u1', path);
        await settle();
        expect(view(summary).unresolved).toBe(0);
        expect(flagged(store)).toBe(false);
        expect(tasks(store).msg_u1).toMatchObject({ done: true, moreSubagents: count });
        summary.dispose();
        const reloaded = setup({ metadata: store.metadata('ses_a') });
        reloaded.summary.refreshAll();
        await settle();
        expect(flagged(reloaded.store)).toBe(false);
        reloaded.summary.dispose();
      }
    });

    it(`R2-N1 (review 2 of #335): a path past the ${String(MAX_VIEW_CHANGES)} rows that a live subagent lists too: "N more subagents"' part counts once the Discards leave it open (0 and 1 of them)`, async () => {
      for (const more of [false, true]) {
        const { store, review, summary, states } = setup();
        const all = paths(MAX_VIEW_CHANGES + 5);
        const last = all.at(-1) ?? '';
        store.turns.set('ses_a', [indexed('msg_u1', 100, all)]);
        review.set(
          'ses_a',
          'msg_u1',
          all.map((path) => change(path)),
        );
        seen(store, 'ses_c1', [indexed('msg_c1', 105, [last])]);
        review.set('ses_c1', 'msg_c1', [change(last)]);
        if (more) seen(store, 'ses_m1', [indexed('msg_m1', 106, [last], { synthetic: true })]);
        summary.ended('ses_a', 100);
        await settle();
        await discard(states, ...all);
        await states.set('ses_c1', 'msg_c1', 1, new Map([[last, 'discarded' as const]]));
        await settle();
        expect(view(summary).files.length).toBe(MAX_VIEW_CHANGES);
        // The head and the flag agree.
        expect(view(summary).unresolved, String(more)).toBe(more ? 1 : 0);
        expect(flagged(store), String(more)).toBe(more);
        summary.acceptParts('ses_a', 'msg_u1', last);
        await settle();
        expect(view(summary).unresolved, String(more)).toBe(0);
        expect(flagged(store), String(more)).toBe(false);
        results?.dispose();
      }
    });

    it('N4/N6: two windows that saw the delete: the row Accept in one writes `done`, the flag goes in both; the other still shows the row open until its own Accept', async () => {
      const env = setup();
      const { store, review, states, summary } = env;
      const other = new TaskResults({
        store,
        review,
        states,
        mode: () => 'perTask',
        log: { debug: vi.fn(), warn: vi.fn() },
        t: (message) => message,
        now: () => 1_000_000,
        defer: (run) => queueMicrotask(run),
      });
      try {
        seen(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
        gone(store, 'ses_c1');
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        summary.ended('ses_a', 100);
        other.ended('ses_a', 100);
        await settle();
        await discard(states, 'a.ts');
        await settle();
        const inB = () => other.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
        expect(inB().files[0]?.state).toBe('unreviewed');
        summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
        await settle();
        expect(tasks(store).msg_u1?.done).toBe(true);
        expect(flagged(store)).toBe(false);
        expect(inB().files[0]?.state).toBe('unreviewed');
        other.acceptParts('ses_a', 'msg_u1', 'a.ts');
        expect(inB().files[0]?.state).toBe('discarded');
      } finally {
        other.dispose();
      }
    });
  });

  it('a reload after the task end: the record names it, one file counted, open until Accept all', async () => {
    const first = setup();
    seen(first.store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
    gone(first.store, 'ses_c1');
    first.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    first.review.set('ses_a', 'msg_u1', [change('a.ts')]);
    first.summary.ended('ses_a', 100);
    await settle();
    expect(childTasks(first.store)).toEqual([{ session: 'ses_c1', from: 'msg_c1' }]);
    const metadata = first.store.metadata('ses_a');
    first.summary.dispose();
    // A new window: no index, the record only.
    const { store, review, summary, states } = setup({ metadata });
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted' as const]]));
    await settle();
    const result = view(summary);
    expect(result.subagents).toEqual([{ id: 'ses_c1', files: 0, deleted: true }]);
    expect(result.moreChanges).toBe(1);
    expect(result.unresolved).toBe(1);
    expect(flagged(store)).toBe(true);
    expect(tasks(store).msg_u1?.done).toBeUndefined();
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(childTasks(store)).toBeUndefined();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  it('a child and its grandchild deleted in either order, one without a name: both are deleted sources', async () => {
    for (const order of [
      ['ses_c1', 'ses_g1'],
      ['ses_g1', 'ses_c1'],
    ]) {
      const { store, review, summary } = setup();
      // No agent and no title.
      store.add('ses_c1', { parentID: 'ses_a' });
      store.turns.set('ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
      store.emit(['ses_c1']);
      seen(store, 'ses_g1', [indexed('msg_g1', 106, ['g.ts'])], { parentID: 'ses_c1' });
      // The deletes of a tree come one by one: a change of the other in between keeps its root.
      gone(store, order[0] ?? '');
      store.emit([order[1] ?? '']);
      gone(store, order[1] ?? '');
      store.turns.set('ses_a', [indexed('msg_u1', 100)]);
      review.set('ses_a', 'msg_u1', []);
      expect(summary.ended('ses_a', 100)).toBe(true);
      await settle();
      const result = view(summary);
      // Without an agent or title, the webview names it "Subagent (deleted)".
      expect(result.subagents).toEqual([
        { id: 'ses_c1', files: 1, deleted: true },
        { id: 'ses_g1', name: 'explore', files: 1, deleted: true },
      ]);
      expect(result.unlisted?.map((row) => row.path)).toEqual(['c.ts', 'g.ts']);
      expect(result.unresolved).toBe(2);
      results?.dispose();
    }
  });

  it('a subagent deleted with turns before the task only, and a deleted subagent of another root: no source', async () => {
    const { store, review, summary } = setup();
    seen(store, 'ses_c1', [indexed('msg_c1', 50, ['old.ts'])]);
    gone(store, 'ses_c1');
    // Another root's subagent, deleted, then that root.
    store.add('ses_b');
    seen(store, 'ses_d1', [indexed('msg_d1', 105, ['d.ts'])], { parentID: 'ses_b' });
    gone(store, 'ses_d1', 'ses_b');
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    expect(childTasks(store)).toBeUndefined();
    const result = view(summary);
    expect(result.subagents).toBeUndefined();
    expect(result.unlisted).toBeUndefined();
    expect(result.unresolved).toBe(1);
  });

  it('a subagent deleted after the task end is still handled as before (#303): rows from what the task end saw', async () => {
    const { store, review, summary } = setup();
    seen(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
    store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    review.set('ses_a', 'msg_u1', []);
    review.set('ses_c1', 'msg_c1', [change('c.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    gone(store, 'ses_c1');
    const result = view(summary);
    expect(result.unlisted).toEqual([
      {
        path: 'c.ts',
        state: 'unreviewed',
        sources: [{ child: 'ses_c1', name: 'explore', deleted: true }],
      },
    ]);
    expect(result.unresolved).toBe(1);
  });

  /** The real store drives the index, the deletes and the resync; the summary reads it (#323). */
  function realSetup() {
    const real = new SessionStore({ debug: () => undefined, warn: () => undefined });
    let counter = 0;
    const ev = (type: string, data: Json): ApiEvent => {
      counter++;
      return { type, id: `evt323_${String(counter)}`, created: 1_000 + counter, data, raw: {} };
    };
    const apply = (...events: ApiEvent[]) => {
      for (const event of events) real.applyEvent(event);
    };
    const deliver = (sessionID: string, inboxID: string) =>
      apply(
        ev('session.inbox.enqueued', {
          sessionID,
          inboxID,
          item: { type: 'user', payload: { text: 'go' }, delivery: 'steer' },
        }),
        ev('session.inbox.delivered', { sessionID, inboxID }),
      );
    const step = (sessionID: string, id: string, files: string[]) =>
      apply(
        ev('session.step.ended', {
          sessionID,
          assistantMessageID: id,
          finish: 'stop',
          cost: 0,
          tokens: {},
          snapshot: 'snap',
          files,
        }),
      );
    const writer = {
      update(sessionID: string, change: (metadata: Json) => Json | undefined): Promise<void> {
        return Promise.resolve().then(() => {
          const next = change(real.session(sessionID)?.metadata ?? {});
          if (next !== undefined)
            apply(ev('session.metadata.updated', { sessionID, metadata: next }));
        });
      },
    };
    const reads = {
      metadata: (id: string) => real.session(id)?.metadata ?? {},
      reviewTurns: (id: string) => real.reviewTurns(id),
    } as unknown as FakeStore;
    const review = fakeReview(reads);
    const summary = new TaskResults({
      store: real,
      review,
      states: new ReviewStates(writer),
      mode: () => 'perTask',
      log: { debug: vi.fn(), warn: vi.fn() },
      t: (message) => message,
      defer: (run) => queueMicrotask(run),
    });
    results = summary;
    /** The main session's turn `msg_u1` (`a.ts`), then the subagent `ses_c1` with its turn `msg_c1`. */
    const begin = () => {
      apply(ev('session.created', { sessionID: 'ses_a', location: { directory: '/work' } }));
      apply(ev('session.execution.started', { sessionID: 'ses_a' }));
      deliver('ses_a', 'msg_u1');
      step('ses_a', 'msg_a1', ['a.ts']);
      apply(
        ev('session.created', {
          sessionID: 'ses_c1',
          parentID: 'ses_a',
          agent: 'explore',
          location: { directory: '/work' },
        }),
      );
      apply(ev('session.execution.started', { sessionID: 'ses_c1' }));
      deliver('ses_c1', 'msg_c1');
    };
    const record = () =>
      (reviewOf(real.session('ses_a')?.metadata ?? {}).tasks.msg_u1 as { subagents?: unknown })
        .subagents;
    return { real, ev, apply, deliver, step, review, summary, begin, record };
  }

  it('with the real store: a step of the subagent, its delete (the index goes with it), then the task end', async () => {
    const { real, ev, apply, step, review, summary, begin, record } = realSetup();
    begin();
    step('ses_c1', 'msg_ca1', ['c.ts']);
    step('ses_c1', 'msg_ca2', ['d.ts']);
    apply(ev('session.deleted', { sessionID: 'ses_c1' }));
    expect(real.reviewTurns('ses_c1')).toEqual([]);
    apply(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    expect(summary.ended('ses_a', 0)).toBe(true);
    await settle();
    expect(record()).toEqual([{ session: 'ses_c1', from: 'msg_c1' }]);
    const result = summary.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
    expect(result.subagents).toEqual([{ id: 'ses_c1', name: 'explore', files: 2, deleted: true }]);
    expect(result.unlisted?.map((row) => row.path)).toEqual(['c.ts', 'd.ts']);
    expect(result.unresolved).toBe(3);
    expect(real.hasFlag('ses_a', 'review')).toBe(true);
  });

  it('M1 with the real store: a new turn, a step and the delete in the batch of a resync count one file more', async () => {
    const { real, ev, apply, deliver, step, review, summary, begin, record } = realSetup();
    begin();
    step('ses_c1', 'msg_ca1', ['c.ts']);
    // The stream was down: the resync's snapshot still has the subagent, and its buffered events
    // (a new turn, a step, the delete) run in the same batch, so no change shows the new turn.
    real.batch(() => {
      real.applySnapshot({
        sessions: [
          { id: 'ses_a', time: { created: 1 } },
          { id: 'ses_c1', parentID: 'ses_a', agent: 'explore', time: { created: 1 } },
        ],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      deliver('ses_c1', 'msg_c2');
      step('ses_c1', 'msg_ca2', ['unseen.ts']);
      apply(ev('session.deleted', { sessionID: 'ses_c1' }));
    });
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    expect(summary.ended('ses_a', 0)).toBe(true);
    await settle();
    expect(record()).toEqual([{ session: 'ses_c1', from: 'msg_c1' }]);
    const result = summary.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
    // c.ts is a row; what it changed unseen counts as one more file, open until Accept all.
    expect(result.unlisted?.map((row) => row.path)).toEqual(['c.ts']);
    expect(result.moreChanges).toBe(1);
    expect(result.unresolved).toBe(3);
    // The task end took it: nothing of it is kept any more.
    expect(summary.keptDeleted()).toEqual({ kept: 0, folded: 0 });
    expect(real.hasFlag('ses_a', 'review')).toBe(true);
  });

  /** A resync of the fake store: the sessions it no longer has are gone. */
  const resync = (store: FakeStore) => {
    const change = {
      kinds: new Set(['sessions']),
      sessionIDs: new Set<string>(),
      reset: true,
      withdrawn: { permissions: [], forms: [] },
      settled: [],
      settledForms: [],
      filesystem: [],
      committed: [],
    } as unknown as StoreChange;
    for (const listener of [...store.listeners]) listener(change);
  };

  it('M1: a subagent deleted while the stream was down (gone from the resync) counts one file more', async () => {
    const { store, review, summary } = setup();
    seen(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
    // Not in the resync's snapshot: no `session.deleted` came.
    store.records.delete('ses_c1');
    store.turns.delete('ses_c1');
    resync(store);
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    const result = view(summary);
    expect(result.unlisted?.map((row) => row.path)).toEqual(['c.ts']);
    expect(result.moreChanges).toBe(1);
    expect(result.unresolved).toBe(3);
    // A gone one with no turn of its own in the task still counts: one file of "1 more subagent".
    const other = setup();
    other.store.add('ses_c2', { parentID: 'ses_a' });
    other.store.emit(['ses_c2']);
    other.store.records.delete('ses_c2');
    resync(other.store);
    other.store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    other.review.set('ses_a', 'msg_u1', []);
    expect(other.summary.ended('ses_a', 100)).toBe(true);
    await settle();
    expect(tasks(other.store).msg_u1).toMatchObject({ moreSubagents: 1, moreFiles: 1 });
    expect(view(other.summary).unresolved).toBe(1);
  });

  describe('what is kept of deleted subagents, and when it goes (review 1 of #323, M4, N2)', () => {
    it('a task end takes it once: it goes, and the next task end does not take it again', async () => {
      const { store, review, summary, tick } = setup();
      seen(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
      gone(store, 'ses_c1');
      expect(summary.keptDeleted()).toEqual({ kept: 1, folded: 0 });
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      expect(summary.keptDeleted()).toEqual({ kept: 0, folded: 0 });
      tick(1_000);
      store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts']),
        indexed('msg_u2', 1_000_500, ['b.ts']),
      ]);
      review.set('ses_a', 'msg_u2', [change('b.ts')]);
      summary.ended('ses_a', 1_000_500);
      await settle();
      expect((tasks(store).msg_u2 as { subagents?: unknown }).subagents).toBeUndefined();
    });

    it('kept while a task end of the root waits for the names of its turns; that task end takes it', async () => {
      const { store, review, summary, tick } = setup();
      seen(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
      gone(store, 'ses_c1');
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts']), indexed(UNKNOWN_TURN, 101)]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      expect(summary.ended('ses_a', 100)).toBe(true);
      await settle();
      expect(tasks(store)).toEqual({});
      // Another task end records meanwhile: the waiting one still needs it.
      tick(1_000);
      store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts']),
        indexed(UNKNOWN_TURN, 101),
        indexed('msg_u2', 1_000_500, ['b.ts']),
      ]);
      review.set('ses_a', 'msg_u2', [change('b.ts')]);
      summary.ended('ses_a', 1_000_500);
      await settle();
      expect((tasks(store).msg_u2 as { subagents?: unknown }).subagents).toBeUndefined();
      expect(summary.keptDeleted()).toEqual({ kept: 1, folded: 0 });
      // The names come: the waiting task end records, with the deleted subagent.
      store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts']),
        indexed('msg_x1', 101),
        indexed('msg_u2', 1_000_500, ['b.ts']),
      ]);
      store.emit(['ses_a']);
      await settle();
      expect(childTasks(store)).toEqual([{ session: 'ses_c1', from: 'msg_c1' }]);
      expect(summary.keptDeleted()).toEqual({ kept: 0, folded: 0 });
    });

    it("the root's delete takes along what was kept of its subagents, in either order", () => {
      for (const rootFirst of [false, true]) {
        const { store, summary } = setup();
        seen(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
        seen(store, 'ses_c2', [indexed('msg_c2', 106, ['d.ts'])]);
        gone(store, 'ses_c1');
        expect(summary.keptDeleted().kept).toBe(1);
        if (rootFirst) {
          gone(store, 'ses_a', 'ses_c2');
        } else {
          gone(store, 'ses_c2', 'ses_a');
        }
        expect(summary.keptDeleted()).toEqual({ kept: 0, folded: 0 });
        results?.dispose();
      }
    });

    it('nothing is kept of a delete that named no file, or whose turns all came by the last task end', async () => {
      const { store, review, summary } = setup();
      seen(store, 'ses_c0', [indexed('msg_c0', 105)]);
      gone(store, 'ses_c0');
      expect(summary.keptDeleted().kept).toBe(0);
      // A subagent the task end took alive, deleted after it: the task's own rows keep it (#303).
      seen(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
      store.turns.set('ses_a', [indexed('msg_u1', 100)]);
      review.set('ses_a', 'msg_u1', []);
      review.set('ses_c1', 'msg_c1', [change('c.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      gone(store, 'ses_c1');
      expect(summary.keptDeleted().kept).toBe(0);
      expect(view(summary).unlisted?.map((row) => row.path)).toEqual(['c.ts']);
    });

    it(`10,000 subagents over 100 tasks: never more kept than one task's, none after each task end`, async () => {
      const { store, review, summary, tick } = setup();
      const rootTurns: IndexedTurn[] = [];
      let most = 0;
      for (let task = 0; task < 100; task++) {
        tick(10_000);
        const start = 1_000_000 + 10_000 * (task + 1) - 5_000;
        const user = `msg_u${String(task).padStart(3, '0')}`;
        rootTurns.push(indexed(user, start));
        store.turns.set('ses_a', [...rootTurns]);
        review.set('ses_a', user, []);
        for (let i = 0; i < 100; i++) {
          const id = `ses_c${String(task).padStart(3, '0')}_${String(i).padStart(3, '0')}`;
          seen(store, id, [indexed(`msg_${id}`, start + 1 + i, [`${id}.ts`])]);
          gone(store, id);
          most = Math.max(most, summary.keptDeleted().kept);
        }
        expect(summary.ended('ses_a', start)).toBe(true);
        await settle();
        expect(summary.keptDeleted()).toEqual({ kept: 0, folded: 0 });
      }
      expect(most).toBe(100);
      expect(tasks(store).msg_u099).toMatchObject({ moreSubagents: 50, moreFiles: 50 });
    });

    it(`${String(MAX_KEPT_DELETED + 100)} deleted in one task: ${String(MAX_KEPT_DELETED)} kept, the rest folded and counted, open until Accept all`, async () => {
      const { store, review, summary } = setup();
      const count = MAX_KEPT_DELETED + 100;
      for (let i = 0; i < count; i++) {
        const id = `ses_c${String(i).padStart(4, '0')}`;
        seen(store, id, [
          indexed(`msg_c${String(i).padStart(4, '0')}`, 101 + i, [`s${String(i)}.ts`]),
        ]);
        gone(store, id);
      }
      expect(summary.keptDeleted()).toEqual({ kept: MAX_KEPT_DELETED, folded: 100 });
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      expect(summary.keptDeleted()).toEqual({ kept: 0, folded: 0 });
      expect(tasks(store).msg_u1).toMatchObject({
        moreSubagents: count - MAX_TASK_SUBAGENTS,
        moreFiles: count - MAX_TASK_SUBAGENTS,
      });
      const result = view(summary);
      expect(result.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
      // The folded ones have no rows: counted only.
      expect(result.files.length + (result.unlisted?.length ?? 0)).toBe(1 + MAX_KEPT_DELETED);
      expect(result.unresolved).toBe(1 + count);
      await summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(view(summary).unresolved).toBe(0);
      expect(flagged(store)).toBe(false);
    });
  });

  it('M3: a second window that did not see the delete keeps the task open by the record, and writes no `done`', async () => {
    const { store, review, states, summary } = setup();
    seen(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
    gone(store, 'ses_c1');
    // Window B connects after the delete: it never saw ses_c1.
    const other = new TaskResults({
      store,
      review,
      states,
      mode: () => 'perTask',
      log: { debug: vi.fn(), warn: vi.fn() },
      t: (message) => message,
      now: () => 1_000_000,
      defer: (run) => queueMicrotask(run),
    });
    try {
      seen(store, 'ses_c2', [indexed('msg_c2', 106, ['d.ts'])]);
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      review.set('ses_c2', 'msg_c2', [change('d.ts')]);
      summary.ended('ses_a', 100);
      other.ended('ses_a', 100);
      await settle();
      // The record joins both windows' lists.
      expect(childTasks(store)).toEqual([
        { session: 'ses_c1', from: 'msg_c1' },
        { session: 'ses_c2', from: 'msg_c2' },
      ]);
      // Everything window B has rows for is accepted.
      await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'accepted' as const]]));
      await states.set('ses_c2', 'msg_c2', 1, new Map([['d.ts', 'accepted' as const]]));
      other.refreshAll();
      await settle();
      // B takes the deleted one from the record: one file it does not know, open until Accept all.
      const seenByB = other.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
      expect(seenByB.subagents).toContainEqual({ id: 'ses_c1', files: 0, deleted: true });
      expect(seenByB.unresolved).toBe(1);
      expect(tasks(store).msg_u1?.done).toBeUndefined();
      expect(flagged(store)).toBe(true);
      // Window A shows its row.
      expect(view(summary).unlisted?.map((row) => row.path)).toEqual(['c.ts']);
    } finally {
      other.dispose();
    }
  });

  it(`${String(MAX_TASK_SUBAGENTS + 5)} deleted ones and 3 live ones: the live ones get source slots first (N3)`, async () => {
    const { store, review, summary } = setup();
    for (let i = 0; i < MAX_TASK_SUBAGENTS + 5; i++) {
      const id = `ses_d${String(i).padStart(3, '0')}`;
      seen(store, id, [
        indexed(`msg_d${String(i).padStart(3, '0')}`, 101 + i, [`d${String(i)}.ts`]),
      ]);
      gone(store, id);
    }
    for (let i = 0; i < 3; i++) {
      const id = `ses_l${String(i)}`;
      seen(store, id, [indexed(`msg_l${String(i)}`, 500 + i, [`l${String(i)}.ts`])]);
      review.set(id, `msg_l${String(i)}`, [change(`l${String(i)}.ts`)]);
    }
    store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    review.set('ses_a', 'msg_u1', []);
    summary.ended('ses_a', 100);
    await settle();
    const result = view(summary);
    const heads = result.subagents ?? [];
    expect(heads).toHaveLength(MAX_TASK_SUBAGENTS);
    // By start: the 47 first deleted ones, then the live ones, which keep their diff and actions.
    expect(heads.slice(-3).map((head) => [head.id, head.deleted])).toEqual([
      ['ses_l0', undefined],
      ['ses_l1', undefined],
      ['ses_l2', undefined],
    ]);
    expect(heads.filter((head) => head.deleted === true)).toHaveLength(MAX_TASK_SUBAGENTS - 3);
    // The 8 deleted ones past the cap: rows of "8 more subagents".
    expect(tasks(store).msg_u1).toMatchObject({ moreSubagents: 8, moreFiles: 8 });
    expect(result.unresolved).toBe(MAX_TASK_SUBAGENTS + 5 + 3);
  });

  describe('review 2 of #323', () => {
    const second = (env: ReturnType<typeof setup>) =>
      new TaskResults({
        store: env.store,
        review: env.review,
        states: env.states,
        mode: () => 'perTask',
        log: { debug: vi.fn(), warn: vi.fn() },
        t: (message) => message,
        now: () => 1_000_000,
        defer: (run) => queueMicrotask(run),
      });

    it('Major 1: after a reload, deletes whose turns all came by the recorded task end are not kept; a later one is, and counts', async () => {
      const first = setup();
      first.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      first.review.set('ses_a', 'msg_u1', [change('a.ts')]);
      first.summary.ended('ses_a', 100);
      await settle();
      const metadata = first.store.metadata('ses_a');
      first.summary.dispose();
      // A new window: no task end of its own, the record's.
      const { store, review, summary, tick } = setup({ metadata });
      for (const count of [0, 1, MAX_KEPT_DELETED + 100]) {
        const ids = Array.from({ length: count }, (_, i) => `ses_o${String(count)}_${String(i)}`);
        for (const id of ids) seen(store, id, [indexed(`msg_${id}`, 105, [`${id}.ts`])]);
        gone(store, ...ids);
        expect(summary.keptDeleted()).toEqual({ kept: 0, folded: 0 });
      }
      tick(10_000);
      seen(store, 'ses_n1', [indexed('msg_n1', 1_000_700, ['n.ts'])]);
      gone(store, 'ses_n1');
      expect(summary.keptDeleted()).toEqual({ kept: 1, folded: 0 });
      store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts']),
        indexed('msg_u2', 1_000_600, ['b.ts']),
      ]);
      review.set('ses_a', 'msg_u2', [change('b.ts')]);
      summary.ended('ses_a', 1_000_600);
      await settle();
      expect(tasks(store).msg_u2).not.toHaveProperty('moreSubagents');
      expect((tasks(store).msg_u2 as { subagents?: unknown }).subagents).toEqual([
        { session: 'ses_n1', from: 'msg_n1' },
      ]);
      expect(summary.keptDeleted()).toEqual({ kept: 0, folded: 0 });
    });

    it(`Major 1: ${String(MAX_KEPT_DELETED + 100)} deletes of an idle root, by events or gone with a resync: the folded ones count only in a task whose window holds them`, async () => {
      for (const byResync of [false, true]) {
        const { store, review, summary, tick } = setup();
        const ids = Array.from(
          { length: MAX_KEPT_DELETED + 100 },
          (_, i) => `ses_c${String(i).padStart(4, '0')}`,
        );
        ids.forEach((id, i) => {
          seen(store, id, [indexed(`msg_${id}`, 101 + i, [`${id}.ts`])]);
        });
        if (byResync) {
          for (const id of ids) {
            store.records.delete(id);
            store.turns.delete(id);
          }
          resync(store);
        } else {
          gone(store, ...ids);
        }
        expect(summary.keptDeleted()).toEqual({ kept: MAX_KEPT_DELETED, folded: 100 });
        // The next task starts long after them, and after the resync.
        tick(10_000);
        store.turns.set('ses_a', [indexed('msg_u1', 1_005_000, ['a.ts'])]);
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        summary.ended('ses_a', 1_005_000);
        await settle();
        expect(tasks(store).msg_u1).not.toHaveProperty('moreSubagents');
        expect(childTasks(store)).toBeUndefined();
        expect(view(summary).unresolved).toBe(1);
        expect(summary.keptDeleted()).toEqual({ kept: 0, folded: 0 });
        results?.dispose();
      }
    });

    it('Major 2: a second window with descendants that are no source of its own still counts what the record has beyond them; no `done`', async () => {
      const env = setup();
      const { store, review, states, summary } = env;
      // Window A sees a deleted one with no user turn in the task: "1 more subagent".
      seen(store, 'ses_o1', [indexed('msg_o1', 105, ['o1.ts'], { synthetic: true })]);
      gone(store, 'ses_o1');
      const other = second(env);
      try {
        // Both see a live one with no user turn in the task.
        seen(store, 'ses_o2', [indexed('msg_o2', 106, ['o2.ts'], { synthetic: true })]);
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        summary.ended('ses_a', 100);
        other.ended('ses_a', 100);
        await settle();
        expect(tasks(store).msg_u1).toMatchObject({ moreSubagents: 2, moreFiles: 2 });
        // Window B accepts every row it shows.
        await states.set(
          'ses_a',
          'msg_u1',
          1,
          new Map([
            ['a.ts', 'accepted' as const],
            ['o2.ts', 'accepted' as const],
          ]),
        );
        other.refreshAll();
        await settle();
        const seenByB = other.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
        expect(seenByB.unlisted?.map((row) => row.path)).toEqual(['o2.ts']);
        expect(seenByB.unresolved).toBe(1);
        expect(tasks(store).msg_u1?.done).toBeUndefined();
        expect(flagged(store)).toBe(true);
        // Window A shows the deleted one's row; Accept all there takes it.
        expect(
          view(summary)
            .unlisted?.map((row) => row.path)
            .sort(),
        ).toEqual(['o1.ts', 'o2.ts']);
        await summary.acceptAll('ses_a', 'msg_u1');
        await settle();
        other.refreshAll();
        await settle();
        expect(flagged(store)).toBe(false);
      } finally {
        other.dispose();
      }
    });

    it('N4: a child whose parent was deleted first and that is still there at the task end: a live source with its own turns; deleted after, it keeps its rows', async () => {
      const { store, review, summary } = setup();
      seen(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
      seen(store, 'ses_g1', [indexed('msg_g1', 106, ['g.ts'])], { parentID: 'ses_c1' });
      gone(store, 'ses_c1');
      // A step of the child after its parent's delete.
      store.turns.set('ses_g1', [indexed('msg_g1', 106, ['g.ts', 'h.ts'])]);
      store.emit(['ses_g1']);
      review.set('ses_g1', 'msg_g1', [change('g.ts'), change('h.ts')]);
      store.turns.set('ses_a', [indexed('msg_u1', 100)]);
      review.set('ses_a', 'msg_u1', []);
      expect(summary.ended('ses_a', 100)).toBe(true);
      await settle();
      expect(childTasks(store)).toEqual([
        { session: 'ses_c1', from: 'msg_c1' },
        { session: 'ses_g1', from: 'msg_g1' },
      ]);
      expect(view(summary).subagents).toEqual([
        { id: 'ses_c1', name: 'explore', files: 1, deleted: true },
        { id: 'ses_g1', name: 'explore', files: 2 },
      ]);
      expect(view(summary).unresolved).toBe(3);
      gone(store, 'ses_g1');
      expect(summary.keptDeleted().kept).toBe(0);
      expect(view(summary).unlisted?.map((row) => row.path)).toEqual(['c.ts', 'g.ts', 'h.ts']);
      expect(view(summary).unresolved).toBe(3);
    });

    it(`Nit 1: ${String(MAX_TASK_SUBAGENTS)} sources of this window and 2 more of another window's in the record: ${String(MAX_TASK_SUBAGENTS)} shown, each one past them one file, open until Accept all`, async () => {
      // Another window recorded 2 deleted sources first; this window's list joins it up to the cap.
      const theirs = ['ses_x0', 'ses_x1'].map((session, i) => ({
        session,
        from: `msg_x${String(i)}`,
      }));
      const { store, review, summary } = setup({
        metadata: {
          'vscodeExt.review': { turns: {}, tasks: { msg_u1: { at: 1, subagents: theirs } } },
        },
      });
      for (let i = 0; i < MAX_TASK_SUBAGENTS; i++) {
        const id = `ses_m${String(i).padStart(2, '0')}`;
        seen(store, id, [
          indexed(`msg_m${String(i).padStart(2, '0')}`, 101 + i, [`m${String(i)}.ts`]),
        ]);
        gone(store, id);
      }
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      expect(childTasks(store)).toHaveLength(MAX_TASK_SUBAGENTS);
      const result = view(summary);
      expect(result.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
      expect(result.subagents?.some((head) => head.id.startsWith('ses_x'))).toBe(false);
      // a.ts, this window's 50 rows, and one file for each of the record's 2 past the cap.
      expect(result.unresolved).toBe(1 + MAX_TASK_SUBAGENTS + 2);
      expect(flagged(store)).toBe(true);
      await summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(
        childTasks(store)?.some((one) => (one as { session: string }).session.startsWith('ses_x')),
      ).toBe(false);
      expect(view(summary).unresolved).toBe(0);
      expect(flagged(store)).toBe(false);
    });
  });
});

describe('a commit at the last user turn of a task (#316, SPEC-CHG-10)', () => {
  const key = `msg_u1${RANGE}msg_u2`;
  const marked = (files: ViewChange[]) =>
    files.filter((file) => file.changedAgain === true).map((file) => file.path);
  const u1 = (extra: Partial<IndexedTurn> = {}) => indexed('msg_u1', 100, ['a.ts', 'b.ts'], extra);
  const result = (id: string, at: number, files: string[], extra: Partial<IndexedTurn> = {}) =>
    indexed(id, at, files, { synthetic: true, ...extra });

  /** The task U1..U2 with the result turns `between` them (S0, S1, ...) ended and recorded. */
  async function task(between: string[][], options: Parameters<typeof setup>[0] = {}) {
    const env = setup(options);
    env.store.turns.set('ses_a', [
      u1(),
      ...between.map((files, i) => result(`msg_s${String(i)}`, 105 + i, files)),
      indexed('msg_u2', 120, ['c.ts']),
    ]);
    env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
    env.review.set('ses_a', key, [change('a.ts'), change('b.ts'), change('c.ts')]);
    env.summary.ended('ses_a', 100);
    await settle();
    expect(tasks(env.store).msg_u1).toMatchObject({ to: 'msg_u2' });
    return env;
  }
  /** The commit at `to`: the index keeps `left` (the store dropped the rest first). */
  async function commit(
    env: Awaited<ReturnType<typeof task>>,
    to: string,
    left: IndexedTurn[],
    extra: Partial<CommittedRevert> = {},
  ) {
    env.store.turns.set('ses_a', left);
    env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to, ...extra }]);
    await settle();
  }
  const view = (env: Awaited<ReturnType<typeof task>>) =>
    env.summary.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });

  it('1: one result turn S0 between U1 and U2: a commit at U2 keeps its marks and its unlisted row', async () => {
    const env = await task([['n0.ts', 'a.ts']]);
    await commit(env, 'msg_u2', [u1(), result('msg_s0', 105, ['n0.ts', 'a.ts'])]);
    expect(tasks(env.store).msg_u1).toMatchObject({ again: ['a.ts', 'n0.ts'] });
    expect(tasks(env.store).msg_u1?.to).toBeUndefined();
    const shown = view(env);
    expect(marked(shown.files)).toEqual(['a.ts']);
    expect(shown.unlisted?.map((row) => row.path)).toEqual(['n0.ts']);
    expect(env.summary.changedAgain('ses_a', 'msg_u1')('a.ts')).toBe(true);
    expect(env.summary.changedAgain('ses_a', 'msg_u1')('b.ts')).toBe(false);
    // The row Accept of the marked path asks first (the over-mark the rule keeps).
    await env.summary.askAccept('ses_a', 'msg_u1', 'a.ts');
    expect(env.chosen).toHaveLength(1);
  });

  it('0: no result turn between U1 and U2: the record has no `again`, nothing is marked', async () => {
    const env = await task([]);
    await commit(env, 'msg_u2', [u1()]);
    expect(tasks(env.store).msg_u1?.again).toBeUndefined();
    expect(tasks(env.store).msg_u1?.to).toBeUndefined();
    const shown = view(env);
    expect(marked(shown.files)).toEqual([]);
    expect(shown.unlisted).toBeUndefined();
  });

  it('2 (n): two result turns between U1 and U2: both name their paths', async () => {
    const env = await task([
      ['n0.ts', 'a.ts'],
      ['n1.ts', 'b.ts'],
    ]);
    await commit(env, 'msg_u2', [
      u1(),
      result('msg_s0', 105, ['n0.ts', 'a.ts']),
      result('msg_s1', 106, ['n1.ts', 'b.ts']),
    ]);
    expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'b.ts', 'n0.ts', 'n1.ts']);
    expect(marked(view(env).files)).toEqual(['a.ts', 'b.ts']);
    expect(view(env).unlisted?.map((row) => row.path)).toEqual(['n0.ts', 'n1.ts']);
  });

  it('a boundary between U1 and U2, after S0 (a message the index does not know): the turns before it keep their marks', async () => {
    const env = await task([
      ['n0.ts', 'a.ts'],
      ['n1.ts', 'b.ts'],
    ]);
    await commit(env, 'msg_u1b', [u1(), result('msg_s0', 105, ['n0.ts', 'a.ts'])]);
    expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts', 'n0.ts']);
    expect(marked(view(env).files)).toEqual(['a.ts']);
  });

  it('n user turns: U1, U2, S, U3 with a commit at U3: the task becomes U1..U2 with the marks of S', async () => {
    const env = setup();
    env.store.turns.set('ses_a', [
      u1(),
      indexed('msg_u2', 110, ['c.ts']),
      result('msg_s0', 115, ['c.ts', 'n0.ts']),
      indexed('msg_u3', 120, ['d.ts']),
    ]);
    env.review.set('ses_a', 'msg_u1', [change('a.ts')]);
    env.summary.ended('ses_a', 100);
    await settle();
    await commit(env, 'msg_u3', [
      u1(),
      indexed('msg_u2', 110, ['c.ts']),
      result('msg_s0', 115, ['c.ts', 'n0.ts']),
    ]);
    // U3 is gone and S now follows the last user turn U2 of the task `to`: the shrink branch.
    expect(tasks(env.store).msg_u1).toMatchObject({ to: 'msg_u2', again: ['c.ts', 'n0.ts'] });
  });

  it('a cap: a result turn that changed more than the index keeps: `true`, every listed path is marked', async () => {
    const env = await task([['n0.ts']]);
    await commit(env, 'msg_u2', [u1(), result('msg_s0', 105, ['n0.ts'], { more: 3 })]);
    expect(tasks(env.store).msg_u1?.again).toBe(true);
    expect(marked(view(env).files)).toEqual(['a.ts', 'b.ts']);
  });

  it('very large: more than MAX_AGAIN_PATHS paths in the result turns: `true`; past MAX_INDEXED_PATHS too', async () => {
    const env = await task([paths(MAX_AGAIN_PATHS + 1, 'n')]);
    await commit(env, 'msg_u2', [u1(), result('msg_s0', 105, paths(MAX_AGAIN_PATHS + 1, 'n'))]);
    expect(tasks(env.store).msg_u1?.again).toBe(true);
    expect(marked(view(env).files)).toEqual(['a.ts', 'b.ts']);
    const large = await task([['n0.ts']]);
    await commit(large, 'msg_u2', [u1(), result('msg_s0', 105, paths(MAX_INDEXED_PATHS + 1, 'n'))]);
    expect(tasks(large.store).msg_u1?.again).toBe(true);
    expect(marked(view(large).files)).toEqual(['a.ts', 'b.ts']);
  });

  it('a resync since U1 (`gapAfter`): the index may miss a result turn: `again: true`, also with none left', async () => {
    const env = await task([]);
    await commit(env, 'msg_u2', [u1({ gapAfter: true })]);
    expect(tasks(env.store).msg_u1?.again).toBe(true);
    expect(marked(view(env).files)).toEqual(['a.ts', 'b.ts']);
  });

  it('the index does not know U1: `again: true`', async () => {
    const env = await task([['n0.ts']]);
    await commit(env, 'msg_u2', []);
    expect(tasks(env.store).msg_u1?.again).toBe(true);
    expect(marked(view(env).files)).toEqual(['a.ts', 'b.ts']);
  });

  it('an unnamed turn after U1 (no `synthetic`): its place is not known: `again: true`', async () => {
    const env = await task([['n0.ts']]);
    await commit(env, 'msg_u2', [u1(), indexed(UNKNOWN_TURN, 106, ['n0.ts'])]);
    expect(tasks(env.store).msg_u1?.again).toBe(true);
    expect(marked(view(env).files)).toEqual(['a.ts', 'b.ts']);
  });

  it('a task without `to` (U1 alone): a commit at U1 deletes the record, no `again` written', async () => {
    const env = setup();
    env.store.turns.set('ses_a', [u1(), result('msg_s0', 105, ['a.ts'])]);
    env.review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts')]);
    env.summary.ended('ses_a', 100);
    await settle();
    expect(tasks(env.store).msg_u1?.again).toEqual(['a.ts']);
    await commit(env, 'msg_u1', []);
    expect(tasks(env.store).msg_u1).toBeUndefined();
  });
});

describe("a reverted task keeps its subagents' changes reviewable (#322, SPEC-CHG-10)", () => {
  const subagent = (store: FakeStore, id: string, turns: IndexedTurn[], parent = 'ses_a') => {
    store.add(id, { parentID: parent, agent: 'explore' });
    store.turns.set(id, turns);
  };
  const view = (summary: TaskResults) =>
    summary.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
  const rows = (summary: TaskResults) =>
    view(summary).files.map((file) => [file.path, file.state, file.sources?.length ?? 0]);
  /** A staged revert of the root to before the task's first turn (SPEC-CHG-07). */
  const stage = (store: FakeStore) => {
    const record = store.session('ses_a');
    if (!record) throw new Error('no session');
    store.records.set('ses_a', { ...record, revert: { messageID: 'msg_u1' } } as SessionRecord);
    store.emit(['ses_a']);
  };
  /** The root with no staged revert. */
  const unstaged = (store: FakeStore): SessionRecord => {
    const record = store.session('ses_a');
    if (!record) throw new Error('no session');
    const next = { ...record };
    delete next.revert;
    return next;
  };
  /** Undo revert: the root's turns are back. */
  const undo = (store: FakeStore) => {
    store.records.set('ses_a', unstaged(store));
    store.emit(['ses_a']);
  };
  /** The commit of the revert: the root's turns from `msg_u1` on are gone, its entries too. */
  const commit = (env: ReturnType<typeof setup>) => {
    env.store.records.set('ses_a', unstaged(env.store));
    env.store.turns.set('ses_a', []);
    env.review.cached.delete('msg_u1');
    env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u1' }]);
  };
  const accept = (env: ReturnType<typeof setup>, session: string, turn: string, files: string[]) =>
    env.states.set(session, turn, 1, new Map(files.map((path) => [path, 'accepted' as const])));
  /**
   * A task whose root changed `a.ts` and `c.ts`, with `count` subagents: the first changed `a.ts`
   * and `b0.ts`, each other one `b<i>.ts`.
   */
  async function ended(count: number, options: Parameters<typeof setup>[0] = {}) {
    const env = setup(options);
    const { store, review, summary } = env;
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts', 'c.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts'), change('c.ts')]);
    for (let i = 0; i < count; i++) {
      const files = i === 0 ? ['a.ts', 'b0.ts'] : [`b${String(i)}.ts`];
      const id = `ses_c${String(i).padStart(2, '0')}`;
      const turn = `msg_c${String(i).padStart(2, '0')}`;
      subagent(store, id, [indexed(turn, 101 + i, files)]);
      review.set(
        id,
        turn,
        files.map((path) => change(path)),
      );
    }
    summary.ended('ses_a', 100);
    await settle();
    return env;
  }

  it('0 subagents: no review and no flag while staged, the record goes with the commit (as before)', async () => {
    const env = await ended(0);
    const { store, summary, accepted, asked } = env;
    expect(flagged(store)).toBe(true);
    stage(store);
    await settle();
    expect(flagged(store)).toBe(false);
    expect(view(summary).reverted).toBe(true);
    expect(view(summary).reviewSubagents).toBeUndefined();
    await summary.acceptAll('ses_a', 'msg_u1');
    await summary.discardAll('ses_a', 'msg_u1');
    expect(accepted).toEqual([]);
    expect(asked).toEqual([]);
    commit(env);
    await settle();
    expect(tasks(store)).toEqual({});
    expect(flagged(store)).toBe(false);
  });

  it("1 subagent, staged: its rows stay reviewable on their own states, the root's stay dimmed; Accept all takes its changes alone, no `done`; Undo revert brings the root's back", async () => {
    const env = await ended(1);
    const { store, summary, accepted } = env;
    stage(store);
    await settle();
    // The subagent's changes are still on disk: the root waits for review.
    expect(flagged(store)).toBe(true);
    const result = view(summary);
    expect(result.reverted).toBe(true);
    expect(result.reviewSubagents).toBe(true);
    expect(rows(summary)).toEqual([
      ['a.ts', 'unreviewed', 2],
      ['c.ts', 'unreviewed', 1],
      ['b0.ts', 'unreviewed', 1],
    ]);
    // Only the rows a subagent changed count.
    expect(result.unresolved).toBe(2);
    // A row's actions take the subagent's change alone; the root's own row none of its own.
    expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts')).toEqual([
      { session: 'ses_c00', turn: 'msg_c00', path: 'a.ts', reverted: true },
    ]);
    expect(await summary.rowRefs('ses_a', 'msg_u1', 'c.ts')).toEqual([]);
    // Accept in the subagent's own chat resolves the row, though the root's part is open.
    await accept(env, 'ses_c00', 'msg_c00', ['a.ts']);
    await settle();
    expect(rows(summary)[0]).toEqual(['a.ts', 'accepted', 2]);
    expect(view(summary).unresolved).toBe(1);
    expect(flagged(store)).toBe(true);
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([{ session: 'ses_c00', turn: 'msg_c00', path: 'b0.ts' }]);
    await settle();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
    // Not done: the root's rows are taken back only while the revert is staged.
    expect(tasks(store).msg_u1?.done).toBeUndefined();
    undo(store);
    await settle();
    expect(flagged(store)).toBe(true);
    expect(view(summary).reviewSubagents).toBeUndefined();
    expect(view(summary).unresolved).toBe(2);
  });

  it('5 subagents, staged: Discard all and its count take the subagents’ changes alone; the flag goes with the last one', async () => {
    const env = await ended(5);
    const { store, summary, asked, discarded } = env;
    stage(store);
    await settle();
    expect(view(summary).unresolved).toBe(6);
    expect(view(summary).bySubagents).toBe(6);
    await summary.discardAll('ses_a', 'msg_u1');
    expect(asked.at(-1)?.message).toBe('Discard the changes to 6 files of this task?');
    // Review 1 N1: the dialog says the main session's changes are reverted already.
    expect(asked.at(-1)?.detail).toMatch(/^Only the changes of the subagents are taken out; /);
    expect(discarded.at(-1)?.changes.every((one) => one.session?.startsWith('ses_c'))).toBe(true);
    expect(discarded.at(-1)?.changes).toHaveLength(6);
    await accept(env, 'ses_c00', 'msg_c00', ['a.ts', 'b0.ts']);
    for (let i = 1; i < 4; i++) {
      await accept(env, `ses_c0${String(i)}`, `msg_c0${String(i)}`, [`b${String(i)}.ts`]);
    }
    await settle();
    expect(flagged(store)).toBe(true);
    await accept(env, 'ses_c04', 'msg_c04', ['b4.ts']);
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it('a subagent whose changes were all accepted before the revert: no flag while staged, and the commit drops the record', async () => {
    const env = await ended(1);
    const { store, summary } = env;
    await accept(env, 'ses_c00', 'msg_c00', ['a.ts', 'b0.ts']);
    await settle();
    expect(flagged(store)).toBe(true);
    stage(store);
    await settle();
    expect(flagged(store)).toBe(false);
    expect(view(summary).reviewSubagents).toBe(true);
    expect(view(summary).unresolved).toBe(0);
    commit(env);
    await settle();
    expect(tasks(store)).toEqual({});
    expect(flagged(store)).toBe(false);
  });

  it('a reload after the revert: the record’s sources stay reviewable', async () => {
    const first = await ended(1);
    stage(first.store);
    await settle();
    const metadata = first.store.metadata('ses_a');
    const children = [...first.store.records.values()].filter((one) => one.id !== 'ses_a');
    first.summary.dispose();
    const env = setup({ metadata });
    const { store, review, summary, accepted } = env;
    for (const child of children) store.records.set(child.id, child);
    review.set('ses_a', 'msg_u1', [change('a.ts'), change('c.ts')]);
    review.set('ses_c00', 'msg_c00', [change('a.ts'), change('b0.ts')]);
    stage(store);
    await settle();
    expect(flagged(store)).toBe(true);
    expect(view(summary).reviewSubagents).toBe(true);
    expect(view(summary).unresolved).toBe(2);
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([
      { session: 'ses_c00', turn: 'msg_c00', path: 'a.ts' },
      { session: 'ses_c00', turn: 'msg_c00', path: 'b0.ts' },
    ]);
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it('a commit after the revert keeps the sources in the record until each is resolved in its own chat', async () => {
    const env = await ended(1);
    const { store, review, summary } = env;
    stage(store);
    await settle();
    commit(env);
    await settle();
    expect(tasks(store).msg_u1).toEqual({
      at: 1_000_000,
      dropped: true,
      subagents: [{ session: 'ses_c00', from: 'msg_c00' }],
    });
    expect(flagged(store)).toBe(true);
    // Its messages are gone: the result shows nowhere, the subagent's chat is where it is reviewed.
    expect(summary.placements('ses_a', [], new Set()).size).toBe(0);
    expect(summary.knows('ses_c00', 'msg_c00')).toBe(true);
    await accept(env, 'ses_c00', 'msg_c00', ['a.ts']);
    await settle();
    expect(flagged(store)).toBe(true);
    await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(flagged(store)).toBe(false);
    expect(tasks(store).msg_u1).toMatchObject({ done: true, dropped: true });
  });

  it('a commit after a reload: the source not read yet is read, a change in its chat resolves it, a cached set is not read again', async () => {
    const first = await ended(1);
    stage(first.store);
    await settle();
    const metadata = first.store.metadata('ses_a');
    const children = [...first.store.records.values()].filter((one) => one.id !== 'ses_a');
    first.summary.dispose();
    const env = setup({ metadata });
    const { store, review } = env;
    for (const child of children) store.records.set(child.id, child);
    const listed = vi.spyOn(review, 'listed');
    stage(store);
    await settle();
    commit(env);
    await settle();
    expect(listed).toHaveBeenCalledWith('ses_c00', 'msg_c00');
    expect(tasks(store).msg_u1?.dropped).toBe(true);
    expect(flagged(store)).toBe(true);
    // Its chat opens and accepts: the set is known now, so its states resolve the task.
    review.set('ses_c00', 'msg_c00', [change('a.ts'), change('b0.ts')]);
    await accept(env, 'ses_c00', 'msg_c00', ['a.ts', 'b0.ts']);
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(flagged(store)).toBe(false);
    // A cached set is not read again by a change.
    listed.mockClear();
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(listed).not.toHaveBeenCalled();
  });

  it('descendants that are no source and a deleted subagent: reviewable under the root while staged; the commit drops them with the record', async () => {
    const env = setup();
    const { store, review, summary, accepted } = env;
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    // No user turn in the task: no source, its path a row of "1 more subagent".
    subagent(store, 'ses_o1', [indexed('msg_o1', 105, ['o.ts'], { synthetic: true })]);
    subagent(store, 'ses_d1', [indexed('msg_d1', 106, ['d.ts'])]);
    review.set('ses_d1', 'msg_d1', [change('d.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    store.records.delete('ses_d1');
    store.emit(['ses_d1']);
    stage(store);
    await settle();
    expect(flagged(store)).toBe(true);
    const result = view(summary);
    expect(result.reviewSubagents).toBe(true);
    expect(result.unlisted?.map((row) => [row.path, row.sources])).toEqual([
      ['o.ts', [{ more: 1 }]],
      ['d.ts', [{ child: 'ses_d1', name: 'explore', deleted: true }]],
    ]);
    expect(result.unresolved).toBe(2);
    expect(await summary.rowRefs('ses_a', 'msg_u1', 'o.ts')).toEqual([
      { session: 'ses_a', turn: 'msg_u1', path: 'o.ts', reverted: true },
    ]);
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([
      { turn: 'msg_u1', path: 'o.ts' },
      { turn: 'msg_u1', path: 'd.ts' },
    ]);
    await settle();
    expect(flagged(store)).toBe(false);
    // Nothing a commit could leave reviewable: the record goes.
    commit(env);
    await settle();
    expect(tasks(store)).toEqual({});
  });

  it(`${String(MAX_TASK_SUBAGENTS + 1)} subagents: staged, every one reviewable; the commit makes the one past the cap a source and the record names all ${String(MAX_TASK_SUBAGENTS + 1)} (#337, N6), until its own chat resolves it (#331)`, async () => {
    const env = await ended(MAX_TASK_SUBAGENTS + 1);
    const { store, summary } = env;
    expect(tasks(store).msg_u1).toMatchObject({ moreSubagents: 1, moreFiles: 1 });
    stage(store);
    await settle();
    expect(view(summary).unresolved).toBe(MAX_TASK_SUBAGENTS + 2);
    commit(env);
    await settle();
    const record = tasks(store).msg_u1;
    expect(record?.dropped).toBe(true);
    // #337 (N6): a `dropped` record names up to 100: the 51st too, so nothing is counted.
    expect(record?.subagents).toHaveLength(MAX_TASK_SUBAGENTS + 1);
    expect(record?.subagents?.some((one) => one.session === 'ses_c50')).toBe(true);
    expect(record?.moreSubagents).toBeUndefined();
    expect(flagged(store)).toBe(true);
    // Its own chat knows its turns as the task's, and a Discard there offers no restore.
    expect(summary.knows('ses_c50', 'msg_c50')).toBe(true);
    expect(summary.revertedSource('ses_c50', 'msg_c50')).toBe(true);
    // A second commit further back counts it once still.
    env.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u0' }]);
    await settle();
    expect(tasks(store).msg_u1?.subagents).toHaveLength(MAX_TASK_SUBAGENTS + 1);
    expect(tasks(store).msg_u1?.moreSubagents).toBeUndefined();
    await accept(env, 'ses_c00', 'msg_c00', ['a.ts', 'b0.ts']);
    for (let i = 1; i < MAX_TASK_SUBAGENTS; i++) {
      const at = String(i).padStart(2, '0');
      await accept(env, `ses_c${at}`, `msg_c${at}`, [`b${String(i)}.ts`]);
    }
    await settle();
    // Before #331 the flag went here, with b50.ts still on disk.
    expect(flagged(store)).toBe(true);
    await accept(env, 'ses_c50', 'msg_c50', ['b50.ts']);
    await settle();
    expect(flagged(store)).toBe(false);
    expect(tasks(store).msg_u1).toMatchObject({ done: true, dropped: true });
  });

  // Review 1 of #322.
  const user = (id: string, created: number): Message => ({
    kind: 'user',
    id,
    text: 'go',
    time: { created },
  });
  /** A record of the task `msg_u1` that says a commit took it back, with or without its source. */
  const droppedRecord = (withSource: boolean): Json => ({
    'vscodeExt.review': {
      turns: {},
      tasks: {
        msg_u1: {
          at: 1,
          dropped: true,
          ...(withSource ? { subagents: [{ session: 'ses_c00', from: 'msg_c00' }] } : {}),
        },
      },
    },
  });

  it('a deleted subagent and a descendant that is no source on a path the root changed too: that row stays dimmed, nothing writes its state under the root while staged (M2)', async () => {
    const env = setup();
    const { store, review, summary, accepted } = env;
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    subagent(store, 'ses_o1', [indexed('msg_o1', 105, ['a.ts', 'o.ts'], { synthetic: true })]);
    subagent(store, 'ses_d1', [indexed('msg_d1', 106, ['a.ts', 'd.ts'])]);
    review.set('ses_d1', 'msg_d1', [change('a.ts'), change('d.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    store.records.delete('ses_d1');
    store.emit(['ses_d1']);
    stage(store);
    await settle();
    const result = view(summary);
    expect(result.files.map((file) => [file.path, file.state, file.sources])).toEqual([
      ['a.ts', 'unreviewed', [{}, { child: 'ses_d1', name: 'explore', deleted: true }]],
    ]);
    // Only o.ts and d.ts are the subagents' alone.
    expect(result.unresolved).toBe(2);
    expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts')).toEqual([]);
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([
      { turn: 'msg_u1', path: 'o.ts' },
      { turn: 'msg_u1', path: 'd.ts' },
    ]);
    await settle();
    expect(flagged(store)).toBe(false);
    // Undo revert: the root's own change of a.ts is still open.
    undo(store);
    await settle();
    expect(view(summary).files[0]).toMatchObject({ path: 'a.ts', state: 'unreviewed' });
    expect(flagged(store)).toBe(true);
  });

  it('#333 (I5 of #323): the main session discarded a file a deleted subagent changed too, then a revert: dimmed while staged (the revert restored the file), open again after Undo revert until Accept', async () => {
    const env = setup();
    const { store, review, summary, states, accepted } = env;
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    subagent(store, 'ses_d1', [indexed('msg_d1', 106, ['a.ts', 'd.ts'])]);
    review.set('ses_d1', 'msg_d1', [change('a.ts'), change('d.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    store.records.delete('ses_d1');
    store.emit(['ses_d1']);
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'discarded' as const]]));
    await settle();
    expect(view(summary).unresolved).toBe(2);
    stage(store);
    await settle();
    // Only d.ts is the subagent's alone; a.ts is the main session's, dimmed.
    expect(view(summary).unresolved).toBe(1);
    summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([{ turn: 'msg_u1', path: 'd.ts' }]);
    await settle();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
    // Undo revert: the subagent's part of a.ts is open again, the main session's stays discarded.
    undo(store);
    await settle();
    expect(view(summary).files[0]).toMatchObject({ path: 'a.ts', state: 'unreviewed' });
    expect(view(summary).unresolved).toBe(1);
    expect(flagged(store)).toBe(true);
    summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
    await settle();
    expect(view(summary).files[0]).toMatchObject({ path: 'a.ts', state: 'discarded' });
    expect(flagged(store)).toBe(false);
  });

  it('R2-M1 (review 2 of #335): Accept all while staged leaves "N more subagents"\' part of a path the main session changed open; after Undo revert the main session\'s Discard does not resolve it', async () => {
    const env = setup();
    const { store, review, summary, states, accepted } = env;
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    // A subagent without a user turn: one of "N more subagents".
    subagent(store, 'ses_m1', [indexed('msg_m1', 106, ['a.ts', 'd.ts'], { synthetic: true })]);
    summary.ended('ses_a', 100);
    await settle();
    stage(store);
    await settle();
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    // Only d.ts is theirs alone; a.ts shares the main session's reverted state.
    expect(accepted.at(-1)).toEqual([{ turn: 'msg_u1', path: 'd.ts' }]);
    undo(store);
    await settle();
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'discarded' as const]]));
    await settle();
    expect(view(summary).files[0]).toMatchObject({ path: 'a.ts', state: 'unreviewed' });
    expect(view(summary).unresolved).toBe(1);
    expect(flagged(store)).toBe(true);
    expect(tasks(store).msg_u1?.done).toBeUndefined();
    summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
    await settle();
    expect(view(summary).files[0]).toMatchObject({ path: 'a.ts', state: 'discarded' });
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  it('a nested source and a file only a subagent changed: reviewable while staged, each change in its own session', async () => {
    const env = setup();
    const { store, review, summary, accepted } = env;
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    subagent(store, 'ses_c00', [indexed('msg_c00', 101, ['b.ts'])]);
    subagent(store, 'ses_g00', [indexed('msg_g00', 102, ['g.ts'])], 'ses_c00');
    review.set('ses_c00', 'msg_c00', [change('b.ts')]);
    review.set('ses_g00', 'msg_g00', [change('g.ts')]);
    summary.ended('ses_a', 100);
    await settle();
    stage(store);
    await settle();
    expect(view(summary).unresolved).toBe(2);
    expect(await summary.rowRefs('ses_a', 'msg_u1', 'g.ts', { listedOnly: true })).toEqual([
      { session: 'ses_g00', turn: 'msg_g00', path: 'g.ts', reverted: true },
    ]);
    expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts', { listedOnly: true })).toEqual([]);
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([
      { session: 'ses_c00', turn: 'msg_c00', path: 'b.ts' },
      { session: 'ses_g00', turn: 'msg_g00', path: 'g.ts' },
    ]);
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it('a commit: a source whose set OpenCode no longer has counts as resolved only once its turns are gone from the store (M3)', async () => {
    const env = await ended(1);
    const { store, review } = env;
    stage(store);
    await settle();
    commit(env);
    await settle();
    expect(flagged(store)).toBe(true);
    // Its range read answers 404 (a commit in its own chat to a turn inside it, or not final yet).
    review.set('ses_c00', 'msg_c00', [], 'unavailable');
    // Its messages not known, then its turn still there: open (over-mark).
    for (const history of [[], [user('msg_c00', 101)]]) {
      store.history.set('ses_c00', history);
      store.emit(['ses_c00']);
      review.emit('ses_c00', 'msg_c00');
      await settle();
      expect(flagged(store)).toBe(true);
    }
    store.history.set('ses_c00', [user('msg_b00', 99)]);
    store.emit(['ses_c00']);
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it('a `dropped` record whose root turns are still in the store reads as a live task; it counts once they are gone (M4)', async () => {
    const env = setup({ metadata: droppedRecord(true) });
    const { store, review, summary } = env;
    store.history.set('ses_a', [user('msg_u1', 100)]);
    subagent(store, 'ses_c00', [indexed('msg_c00', 101, ['b0.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set('ses_c00', 'msg_c00', [change('b0.ts')]);
    summary.refreshAll();
    await settle();
    expect(summary.tasksOf('ses_a')[0]?.dropped).toBeUndefined();
    expect(view(summary).files.map((file) => file.path)).toEqual(['a.ts', 'b0.ts']);
    expect(view(summary).unresolved).toBe(2);
    await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
    review.emit('ses_c00', 'msg_c00');
    await settle();
    // The root's own change still counts: no `done`.
    expect(flagged(store)).toBe(true);
    expect(tasks(store).msg_u1?.done).toBeUndefined();
    // The store holds the root's messages, none of the task's (a commit): `dropped` counts.
    store.history.set('ses_a', [user('msg_u0', 50)]);
    store.emit(['ses_a']);
    await settle();
    expect(summary.tasksOf('ses_a')[0]?.dropped).toBe(true);
    expect(flagged(store)).toBe(false);
    expect(tasks(store).msg_u1?.done).toBe(true);
  });

  it('a `dropped` record with no source: no flag and never `done` (M4)', async () => {
    const env = setup({ metadata: droppedRecord(false) });
    const { store, summary } = env;
    store.history.set('ses_a', [user('msg_u0', 50)]);
    summary.refreshAll();
    await settle();
    expect(summary.tasksOf('ses_a')[0]?.dropped).toBe(true);
    expect(flagged(store)).toBe(false);
    expect(tasks(store).msg_u1?.done).toBeUndefined();
  });

  it('a reload after the commit: the flag stays, no read for it; a change in the subagent’s chat reads its set, and its states clear the flag', async () => {
    const first = await ended(1);
    stage(first.store);
    await settle();
    commit(first);
    await settle();
    const metadata = first.store.metadata('ses_a');
    const children = [...first.store.records.values()].filter((one) => one.id !== 'ses_a');
    first.summary.dispose();
    const env = setup({ metadata });
    const { store, review, summary } = env;
    for (const child of children) store.records.set(child.id, child);
    // The store holds the root's messages before the task: the task's are gone.
    store.history.set('ses_a', [user('msg_u0', 50)]);
    const listed = vi.spyOn(review, 'listed');
    summary.refreshAll();
    await settle();
    expect(flagged(store)).toBe(true);
    expect(listed).not.toHaveBeenCalled();
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(listed).toHaveBeenCalledWith('ses_c00', 'msg_c00');
    review.set('ses_c00', 'msg_c00', [change('a.ts'), change('b0.ts')]);
    await accept(env, 'ses_c00', 'msg_c00', ['a.ts', 'b0.ts']);
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it(`a commit with ${String(MAX_TASK_SUBAGENTS)} sources not cached reads at most ${String(MAX_DROP_READS)} of them (N3)`, async () => {
    const first = await ended(MAX_TASK_SUBAGENTS);
    const metadata = first.store.metadata('ses_a');
    const children = [...first.store.records.values()].filter((one) => one.id !== 'ses_a');
    first.summary.dispose();
    const env = setup({ metadata });
    const { store, review } = env;
    for (const child of children) store.records.set(child.id, child);
    const listed = vi.spyOn(review, 'listed');
    stage(store);
    await settle();
    listed.mockClear();
    commit(env);
    await settle();
    expect(listed.mock.calls.filter(([id]) => id !== 'ses_a')).toHaveLength(MAX_DROP_READS);
    expect(tasks(store).msg_u1?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
    expect(flagged(store)).toBe(true);
  });

  // Review 2 of #322.
  /** A page of 50 messages, all after `after` (IDs ascend): what a chat loads first. */
  const page = (prefix: string) =>
    Array.from({ length: 50 }, (_, i) => user(`${prefix}${String(i).padStart(2, '0')}`, 200 + i));

  it("a subagent's own turn inside a source of a reverted task: staged, committed, and a record that says so (R2-M1)", async () => {
    const env = await ended(1);
    const { store, summary } = env;
    expect(summary.revertedSource('ses_c00', 'msg_c00')).toBe(false);
    stage(store);
    await settle();
    expect(summary.revertedSource('ses_c00', 'msg_c00')).toBe(true);
    // A turn of the subagent outside the source, the root, an unknown session: no.
    expect(summary.revertedSource('ses_c00', 'msg_c99')).toBe(false);
    expect(summary.revertedSource('ses_a', 'msg_u1')).toBe(false);
    expect(summary.revertedSource('ses_x', 'msg_c00')).toBe(false);
    undo(store);
    await settle();
    expect(summary.revertedSource('ses_c00', 'msg_c00')).toBe(false);
    stage(store);
    await settle();
    commit(env);
    await settle();
    expect(summary.revertedSource('ses_c00', 'msg_c00')).toBe(true);
    // Another window, the root's messages not loaded: the record says so; no restore either.
    const metadata = store.metadata('ses_a');
    const children = [...store.records.values()].filter((one) => one.id !== 'ses_a');
    summary.dispose();
    const other = setup({ metadata });
    for (const child of children) other.store.records.set(child.id, child);
    expect(other.summary.tasksOf('ses_a')[0]).toMatchObject({ droppedClaim: true });
    expect(other.summary.revertedSource('ses_c00', 'msg_c00')).toBe(true);
  });

  it('a page of 50 messages with an older page left proves nothing gone: a poisoned `dropped` reads as live; the whole history does (R2-M2, M4)', async () => {
    const env = setup({ metadata: droppedRecord(true) });
    const { store, review, summary } = env;
    subagent(store, 'ses_c00', [indexed('msg_c00', 101, ['b0.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    review.set('ses_c00', 'msg_c00', [change('b0.ts')]);
    // msg_u1 is older than the page, which has more before it.
    store.history.set('ses_a', page('msg_v'));
    store.older.set('ses_a', 'cursor');
    summary.refreshAll();
    await settle();
    expect(summary.tasksOf('ses_a')[0]).toMatchObject({ droppedClaim: true });
    expect(summary.tasksOf('ses_a')[0]?.dropped).toBeUndefined();
    await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(flagged(store)).toBe(true);
    expect(tasks(store).msg_u1?.done).toBeUndefined();
    // The whole history is loaded: none of the task's messages is in it.
    store.older.delete('ses_a');
    store.emit(['ses_a']);
    await settle();
    expect(summary.tasksOf('ses_a')[0]?.dropped).toBe(true);
    expect(flagged(store)).toBe(false);
  });

  it('a page of 50 messages with an older page left: an `unavailable` dropped source stays open until the history reaches back past it (R2-M2, M3)', async () => {
    const env = await ended(1);
    const { store, review } = env;
    stage(store);
    await settle();
    commit(env);
    await settle();
    review.set('ses_c00', 'msg_c00', [], 'unavailable');
    store.history.set('ses_c00', page('msg_d'));
    store.older.set('ses_c00', 'cursor');
    store.emit(['ses_c00']);
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(flagged(store)).toBe(true);
    // An older page loaded: a message before the source, none in it.
    store.history.set('ses_c00', [user('msg_b00', 99), ...page('msg_d')]);
    store.emit(['ses_c00']);
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it('a reload after the commit, the subagent’s chat opened before the main session’s: its set is read, and the flag goes once the main session’s messages arrive (R2-M3)', async () => {
    const first = await ended(1);
    stage(first.store);
    await settle();
    commit(first);
    await settle();
    const metadata = first.store.metadata('ses_a');
    const children = [...first.store.records.values()].filter((one) => one.id !== 'ses_a');
    first.summary.dispose();
    const env = setup({ metadata });
    const { store, review, summary } = env;
    for (const child of children) store.records.set(child.id, child);
    const listed = vi.spyOn(review, 'listed');
    summary.refreshAll();
    await settle();
    expect(flagged(store)).toBe(true);
    // The main session's messages are not in the store: the record only says `dropped`.
    expect(summary.tasksOf('ses_a')[0]).toMatchObject({ droppedClaim: true });
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(listed).toHaveBeenCalledWith('ses_c00', 'msg_c00');
    review.set('ses_c00', 'msg_c00', [change('a.ts'), change('b0.ts')]);
    await accept(env, 'ses_c00', 'msg_c00', ['a.ts', 'b0.ts']);
    review.emit('ses_c00', 'msg_c00');
    await settle();
    expect(flagged(store)).toBe(true);
    // The main session's chat opens: its messages, none of the task's.
    store.history.set('ses_a', [user('msg_u0', 50)]);
    store.emit(['ses_a']);
    await settle();
    expect(flagged(store)).toBe(false);
  });

  it(`I1 (#323): a staged revert with a subagent deleted before the task end past ${String(MAX_VIEW_CHANGES)} files: each of its files counts once`, async () => {
    const env = setup();
    const { store, review, summary } = env;
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    subagent(store, 'ses_d1', [indexed('msg_d1', 105, paths(MAX_VIEW_CHANGES + 5), { more: 7 })]);
    store.emit(['ses_d1']);
    store.records.delete('ses_d1');
    store.turns.delete('ses_d1');
    store.emit(['ses_d1']);
    summary.ended('ses_a', 100);
    await settle();
    stage(store);
    await settle();
    const result = view(summary);
    expect(result.reviewSubagents).toBe(true);
    // The root's own a.ts no longer counts: the subagent's rows (all but a.ts), the path past
    // them, and one file for its paths not known.
    expect(result.files.length + (result.unlisted?.length ?? 0)).toBe(MAX_VIEW_CHANGES);
    expect(result.moreChanges).toBe(2);
    expect(result.unresolved).toBe(MAX_VIEW_CHANGES - 1 + 2);
    expect(flagged(store)).toBe(true);
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  it('I7 (#323): a `dropped` record that still names a source deleted after the commit (or an ID the store does not know): it counts, as one deleted before the commit does (review 1 of #336, N2)', async () => {
    const env = setup({
      metadata: {
        'vscodeExt.review': {
          turns: {},
          tasks: {
            msg_u1: { at: 1, dropped: true, subagents: [{ session: 'ses_x1', from: 'msg_x1' }] },
          },
        },
      },
    });
    const { store, summary } = env;
    store.history.set('ses_a', [user('msg_u0', 50)]);
    summary.refreshAll();
    await settle();
    expect(summary.tasksOf('ses_a')[0]?.dropped).toBe(true);
    // Its states went with it, and nothing else can take it: open, never `done` (over-mark).
    expect(flagged(store)).toBe(true);
    expect(tasks(store).msg_u1?.done).toBeUndefined();
  });

  describe('the commit keeps what only the task result listed (#331; M5 of review 1 of #322, I6 of review 2 of #323)', () => {
    /** The task `msg_u1`: the root changed a.ts; `add` adds its subagents before the task end. */
    async function task(
      add: (env: ReturnType<typeof setup>) => void,
      options: Parameters<typeof setup>[0] = {},
    ) {
      const env = setup(options);
      env.store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      env.review.set('ses_a', 'msg_u1', [change('a.ts')]);
      add(env);
      env.summary.ended('ses_a', 100);
      await settle();
      return env;
    }
    /** A subagent with a user turn `turn` at `at` that changed `files` (its set cached). */
    const child = (
      env: ReturnType<typeof setup>,
      id: string,
      turn: string,
      at: number,
      files: string[],
    ) => {
      subagent(env.store, id, [indexed(turn, at, files)]);
      env.review.set(
        id,
        turn,
        files.map((path) => change(path)),
      );
    };
    /** No user turn in the task: its changes are in a turn a subagent's result started. */
    const orphan = (env: ReturnType<typeof setup>, id: string, files: string[]) => {
      subagent(env.store, id, [indexed(`msg_${id.slice(4)}`, 105, files, { synthetic: true })]);
    };
    const remove = (env: ReturnType<typeof setup>, ...ids: string[]) => {
      for (const id of ids) {
        env.store.records.delete(id);
        env.store.turns.delete(id);
        env.store.emit([id]);
      }
    };
    /** A reload: a new window with the metadata and the subagents left, the root's history loaded. */
    const reload = (env: ReturnType<typeof setup>) => {
      const metadata = env.store.metadata('ses_a');
      const children = [...env.store.records.values()].filter((one) => one.id !== 'ses_a');
      env.summary.dispose();
      const next = setup({ metadata });
      for (const one of children) next.store.records.set(one.id, one);
      next.store.history.set('ses_a', [user('msg_u0', 50)]);
      return next;
    };

    it('1 subagent and a descendant with no user turn in the task (1 and 1,000 files): the subagent stays a source, the descendant is counted, and the flag stays after the subagent is resolved, also after a reload; "No review" ends the wait', async () => {
      for (const files of [1, 1_000]) {
        const env = await task((one) => {
          child(one, 'ses_c00', 'msg_c00', 101, ['b0.ts']);
          orphan(one, 'ses_o1', paths(files, 'o'));
        });
        const { store } = env;
        stage(store);
        await settle();
        expect(flagged(store)).toBe(true);
        commit(env);
        await settle();
        const record = tasks(store).msg_u1;
        expect(record).toMatchObject({
          dropped: true,
          subagents: [{ session: 'ses_c00', from: 'msg_c00' }],
          moreSubagents: 1,
          moreFiles: files,
        });
        expect(flagged(store)).toBe(true);
        await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
        await settle();
        // Before #331 the flag went here, with the descendant's files still on disk.
        expect(flagged(store)).toBe(true);
        expect(tasks(store).msg_u1?.done).toBeUndefined();
        const next = reload(env);
        next.review.set('ses_c00', 'msg_c00', [change('b0.ts')]);
        next.summary.refreshAll();
        await settle();
        expect(next.summary.tasksOf('ses_a')[0]?.dropped).toBe(true);
        expect(flagged(next.store)).toBe(true);
        // "No review" mutes the wait; "Per task" again brings it back: the record is unchanged
        // until the next task end of the main session takes the counts over (#337).
        next.setMode('none');
        await settle();
        expect(flagged(next.store)).toBe(false);
        next.setMode('perTask');
        await settle();
        expect(flagged(next.store)).toBe(true);
        next.summary.dispose();
      }
    });

    it('0 left: a descendant with no user turn whose files were accepted on their rows before the commit, or with Accept all: the record goes', async () => {
      for (const how of ['row', 'all'] as const) {
        const env = await task((one) => orphan(one, 'ses_o1', ['o1.ts', 'o2.ts']));
        const { store, summary } = env;
        stage(store);
        await settle();
        if (how === 'row') {
          summary.acceptParts('ses_a', 'msg_u1', 'o1.ts');
          summary.acceptParts('ses_a', 'msg_u1', 'o2.ts');
        } else await summary.acceptAll('ses_a', 'msg_u1');
        await settle();
        commit(env);
        await settle();
        expect(tasks(store)).toEqual({});
        expect(flagged(store)).toBe(false);
        summary.dispose();
      }
    });

    it('subagents deleted after the task end: counted after the commit, unless the main session changed their files too (the revert restored them) or they were accepted on their rows', async () => {
      const env = await task((one) => {
        child(one, 'ses_d1', 'msg_d1', 106, ['d.ts', 'a.ts']);
        child(one, 'ses_d2', 'msg_d2', 107, ['a.ts']);
        child(one, 'ses_d3', 'msg_d3', 108, ['e.ts']);
      });
      const { store, summary } = env;
      remove(env, 'ses_d1', 'ses_d2', 'ses_d3');
      stage(store);
      await settle();
      expect(view(summary).unresolved).toBe(2);
      summary.acceptParts('ses_a', 'msg_u1', 'e.ts');
      await settle();
      // The commit drops the main session's set from the cache first (the manager hears of it first).
      commit(env);
      await settle();
      // Before #341: 1 subagent, 1 file (a.ts of both counted as restored without a check).
      expect(tasks(store).msg_u1).toMatchObject({ dropped: true, moreSubagents: 2, moreFiles: 3 });
      expect(tasks(store).msg_u1?.subagents).toBeUndefined();
      expect(flagged(store)).toBe(true);
    });

    it('a subagent deleted after the task end whose only file the main session changed too: counted after the commit, as no check found its change out of the file (#341; before: the record went)', async () => {
      const env = await task((one) => child(one, 'ses_d2', 'msg_d2', 107, ['a.ts']));
      const { store } = env;
      remove(env, 'ses_d2');
      stage(store);
      await settle();
      commit(env);
      await settle();
      expect(tasks(store).msg_u1).toMatchObject({ dropped: true, moreSubagents: 1, moreFiles: 1 });
      expect(flagged(store)).toBe(true);
    });

    it('#348 (review 1 of #346, M2): a descendant with no user turn whose files the main session changed too (0 of 1, 1 of 1, 1 of 3, 3 of 3, 1 of 1,000): counted after the commit, as no check of its change goes into the record (before: such a path counted as restored)', async () => {
      const cases: [string[], string[], number][] = [
        [['o1.ts'], ['a.ts'], 1],
        [['a.ts'], ['a.ts'], 1],
        [['a.ts', 'o1.ts', 'o2.ts'], ['a.ts'], 3],
        [['a.ts', 'b.ts', 'c.ts'], ['a.ts', 'b.ts', 'c.ts'], 3],
        [['a.ts', ...paths(999, 'o')], ['a.ts'], 1_000],
      ];
      for (const [files, mine, counted] of cases) {
        const env = setup();
        env.store.turns.set('ses_a', [indexed('msg_u1', 100, mine)]);
        env.review.set(
          'ses_a',
          'msg_u1',
          mine.map((path) => change(path)),
        );
        orphan(env, 'ses_o1', files);
        env.summary.ended('ses_a', 100);
        await settle();
        const { store } = env;
        stage(store);
        await settle();
        commit(env);
        await settle();
        const label = `${String(files.length)} ${files[0] ?? ''}`;
        expect(tasks(store).msg_u1, label).toMatchObject({
          dropped: true,
          moreSubagents: 1,
          moreFiles: counted,
        });
        expect(flagged(store), label).toBe(true);
        env.summary.dispose();
      }
    });

    it(`review 2 of #355, N7: the ${String(MAX_TASK_SUBAGENTS + 1)}st subagent (past the sources) changed only a file the main session changed too: live, the commit makes it a source; deleted, it counts one file (before: taken as restored)`, async () => {
      for (const deleted of [false, true]) {
        const env = await task((one) => {
          for (let i = 0; i < MAX_TASK_SUBAGENTS; i++) {
            const at = String(i).padStart(2, '0');
            child(one, `ses_c${at}`, `msg_c${at}`, 101 + i, [`b${String(i)}.ts`]);
          }
          child(one, 'ses_c50', 'msg_c50', 101 + MAX_TASK_SUBAGENTS, ['a.ts']);
        });
        const { store } = env;
        if (deleted) remove(env, 'ses_c50');
        stage(store);
        await settle();
        commit(env);
        await settle();
        const record = tasks(store).msg_u1;
        const label = String(deleted);
        expect(record?.dropped, label).toBe(true);
        expect(record?.subagents?.length, label).toBe(
          deleted ? MAX_TASK_SUBAGENTS : MAX_TASK_SUBAGENTS + 1,
        );
        expect(record?.moreSubagents, label).toBe(deleted ? 1 : undefined);
        expect(record?.moreFiles, label).toBe(deleted ? 1 : undefined);
        env.summary.dispose();
      }
    });

    it(`I6: ${String(MAX_KEPT_DELETED + 1)} subagents deleted before the task end (two folded past the cap) and a deleted one with no user turn: all counted after the commit`, async () => {
      const count = MAX_KEPT_DELETED + 1;
      const env = await task((one) => {
        for (let i = 0; i < count; i++) {
          const id = `ses_k${String(i).padStart(4, '0')}`;
          subagent(one.store, id, [
            indexed(`msg_k${String(i).padStart(4, '0')}`, 101 + i, [`k${String(i)}.ts`]),
          ]);
          one.store.emit([id]);
          remove(one, id);
        }
        orphan(one, 'ses_o1', ['o.ts']);
        one.store.emit(['ses_o1']);
        remove(one, 'ses_o1');
        expect(one.summary.keptDeleted()).toEqual({ kept: MAX_KEPT_DELETED, folded: 2 });
      });
      const { store, summary } = env;
      expect(tasks(store).msg_u1).toMatchObject({
        moreSubagents: count + 1 - MAX_TASK_SUBAGENTS,
      });
      expect(tasks(store).msg_u1?.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
      stage(store);
      await settle();
      expect(view(summary).unresolved).toBe(count + 1);
      commit(env);
      await settle();
      // Before #331 the record went with all of them.
      expect(tasks(store).msg_u1).toMatchObject({
        dropped: true,
        moreSubagents: count + 1,
        moreFiles: count + 1,
      });
      expect(tasks(store).msg_u1?.subagents).toBeUndefined();
      expect(flagged(store)).toBe(true);
    });

    it(`a reload after a commit of ${String(MAX_TASK_SUBAGENTS + 1)} subagents: the record names the 51st too (#337, N6), so it is known and resolves in its own chat after the reload`, async () => {
      const env = await ended(MAX_TASK_SUBAGENTS + 1);
      stage(env.store);
      await settle();
      commit(env);
      await settle();
      const next = reload(env);
      for (let i = 0; i < MAX_TASK_SUBAGENTS; i++) {
        const at = String(i).padStart(2, '0');
        const files = i === 0 ? ['a.ts', 'b0.ts'] : [`b${String(i)}.ts`];
        next.review.set(
          `ses_c${at}`,
          `msg_c${at}`,
          files.map((path) => change(path)),
        );
        await accept(next, `ses_c${at}`, `msg_c${at}`, files);
      }
      next.summary.refreshAll();
      await settle();
      expect(flagged(next.store)).toBe(true);
      expect(tasks(next.store).msg_u1?.done).toBeUndefined();
      // Known after the reload: a Discard in its own chat offers no restore (R2-M1 of #322).
      expect(next.summary.knows('ses_c50', 'msg_c50')).toBe(true);
      expect(next.summary.revertedSource('ses_c50', 'msg_c50')).toBe(true);
      next.review.set('ses_c50', 'msg_c50', [change('b50.ts')]);
      await accept(next, 'ses_c50', 'msg_c50', ['b50.ts']);
      next.summary.refreshAll();
      await settle();
      expect(flagged(next.store)).toBe(false);
      expect(tasks(next.store).msg_u1).toMatchObject({ done: true, dropped: true });
    });

    it(`the ${String(MAX_TASK_SUBAGENTS + 1)}st, deleted after the commit unreviewed: it counts (the record names it), also after a reload`, async () => {
      const env = await ended(MAX_TASK_SUBAGENTS + 1);
      stage(env.store);
      await settle();
      commit(env);
      await settle();
      expect(tasks(env.store).msg_u1?.subagents).toHaveLength(MAX_TASK_SUBAGENTS + 1);
      expect(tasks(env.store).msg_u1?.moreSubagents).toBeUndefined();
      remove(env, 'ses_c50');
      await settle();
      for (let i = 0; i < MAX_TASK_SUBAGENTS; i++) {
        const at = String(i).padStart(2, '0');
        await accept(
          env,
          `ses_c${at}`,
          `msg_c${at}`,
          i === 0 ? ['a.ts', 'b0.ts'] : [`b${String(i)}.ts`],
        );
      }
      await settle();
      expect(flagged(env.store)).toBe(true);
      const next = reload(env);
      next.summary.refreshAll();
      await settle();
      expect(flagged(next.store)).toBe(true);
      expect(tasks(next.store).msg_u1?.done).toBeUndefined();
    });

    it(`very large: ${String(2 * MAX_TASK_SUBAGENTS + 1)} subagents: the record names ${String(MAX_DROPPED_SOURCES)} (#337, N6; past ${String(MAX_TASK_SUBAGENTS)} with \`again: true\` only), and the last one is counted`, async () => {
      const total = 2 * MAX_TASK_SUBAGENTS + 1;
      const env = await ended(total);
      const { store, summary } = env;
      stage(store);
      await settle();
      commit(env);
      await settle();
      expect(tasks(store).msg_u1?.subagents).toHaveLength(MAX_DROPPED_SOURCES);
      expect(tasks(store).msg_u1).toMatchObject({ moreSubagents: 1, moreFiles: 1 });
      expect(
        summary.knows(
          `ses_c${String(2 * MAX_TASK_SUBAGENTS - 1)}`,
          `msg_c${String(2 * MAX_TASK_SUBAGENTS - 1)}`,
        ),
      ).toBe(true);
      expect(summary.knows(`ses_c${String(total - 1)}`, `msg_c${String(total - 1)}`)).toBe(false);
      for (let i = 0; i < total - 1; i++) {
        const at = String(i).padStart(2, '0');
        await accept(
          env,
          `ses_c${at}`,
          `msg_c${at}`,
          i === 0 ? ['a.ts', 'b0.ts'] : [`b${String(i)}.ts`],
        );
      }
      await settle();
      // The last one is not.
      expect(flagged(store)).toBe(true);
      expect(tasks(store).msg_u1?.done).toBeUndefined();
    });

    it('R2-M1 (review 2 of #336): a source accepted in its own chat and then deleted takes nothing along: the record lets it go, and the other source resolves the task', async () => {
      const env = await task((one) => {
        child(one, 'ses_c01', 'msg_c01', 101, ['c.ts']);
        child(one, 'ses_c02', 'msg_c02', 102, ['d.ts']);
      });
      const { store } = env;
      stage(store);
      await settle();
      commit(env);
      await settle();
      await accept(env, 'ses_c01', 'msg_c01', ['c.ts']);
      await settle();
      expect(flagged(store)).toBe(true);
      remove(env, 'ses_c01');
      await settle();
      expect(flagged(store)).toBe(true);
      expect(tasks(store).msg_u1?.subagents).toEqual([{ session: 'ses_c02', from: 'msg_c02' }]);
      await accept(env, 'ses_c02', 'msg_c02', ['d.ts']);
      await settle();
      expect(flagged(store)).toBe(false);
      expect(tasks(store).msg_u1).toMatchObject({ done: true, dropped: true });
    });

    it('R2-M1: a source deleted unreviewed, or after a reload by a window that never found it resolved: it counts, the flag stays once the other one is resolved', async () => {
      for (const how of ['unreviewed', 'reload'] as const) {
        const first = await task((one) => {
          child(one, 'ses_c01', 'msg_c01', 101, ['c.ts']);
          child(one, 'ses_c02', 'msg_c02', 102, ['d.ts']);
        });
        stage(first.store);
        await settle();
        commit(first);
        await settle();
        let env = first;
        if (how === 'reload') {
          await accept(first, 'ses_c01', 'msg_c01', ['c.ts']);
          await settle();
          // The new window has no set of ses_c01 cached: it never finds it resolved.
          env = reload(first);
          env.review.set('ses_c02', 'msg_c02', [change('d.ts')]);
          env.summary.refreshAll();
          await settle();
        }
        remove(env, 'ses_c01');
        await settle();
        expect(tasks(env.store).msg_u1?.subagents).toContainEqual({
          session: 'ses_c01',
          from: 'msg_c01',
        });
        await accept(env, 'ses_c02', 'msg_c02', ['d.ts']);
        await settle();
        expect(flagged(env.store)).toBe(true);
        expect(tasks(env.store).msg_u1?.done).toBeUndefined();
        env.summary.dispose();
      }
    });

    it('R2-N4 (review 2 of #336): a source deleted after the commit whose only file the main session changed too: nothing left once the check of the staged revert found its change out of the file; without that check it counts (#341, P1 of review 1 of #344)', async () => {
      const checks = [
        { name: 'none', options: {} },
        {
          name: 'out',
          options: {
            outOfFile: (_rootID: string, _key: string, changes: readonly unknown[]) =>
              Promise.resolve(changes.map(() => true)),
          },
        },
        {
          name: 'still in',
          options: {
            outOfFile: (_rootID: string, _key: string, changes: readonly unknown[]) =>
              Promise.resolve(changes.map(() => false)),
          },
        },
      ];
      for (const { name, options } of checks) {
        const env = await task((one) => child(one, 'ses_c01', 'msg_c01', 101, ['a.ts']), options);
        const { store, summary } = env;
        stage(store);
        await settle();
        // The dimmed result shows: this window finds the main session's set (`rootSeen`).
        expect(view(summary).reverted, name).toBe(true);
        commit(env);
        await settle();
        remove(env, 'ses_c01');
        await settle();
        // This window found the change out of its file: its own view counts it no more, but no
        // write takes that over (review 1 of #346, M2; #339, N3): the record stays, never `done`.
        expect(flagged(store), name).toBe(name !== 'out');
        expect(tasks(store).msg_u1, name).toMatchObject({ dropped: true });
        expect(tasks(store).msg_u1?.done, name).toBeUndefined();
        // Another window, or this one after a reload, did not check: it counts.
        const next = reload(env);
        next.summary.refreshAll();
        await settle();
        expect(flagged(next.store), name).toBe(true);
        results?.dispose();
      }
    });

    it('R2-N1 (review 2 of #336, #337): a reload, then a commit further back: a source deleted after the first commit adds to the count of a descendant with no user turn', async () => {
      const env = await task((one) => {
        child(one, 'ses_c01', 'msg_c01', 101, ['c.ts']);
        orphan(one, 'ses_o1', ['o.ts']);
      });
      stage(env.store);
      await settle();
      commit(env);
      await settle();
      expect(tasks(env.store).msg_u1).toMatchObject({
        subagents: [{ session: 'ses_c01', from: 'msg_c01' }],
        moreSubagents: 1,
        moreFiles: 1,
      });
      remove(env, 'ses_c01');
      await settle();
      const next = reload(env);
      next.summary.refreshAll();
      await settle();
      expect(flagged(next.store)).toBe(true);
      next.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u0' }]);
      await settle();
      // The record's count is taken as another window's (`theirs`, max), but the source it lists
      // existed at its commit, so it was not in it: both count (before #337: 1).
      expect(tasks(next.store).msg_u1).toMatchObject({
        dropped: true,
        moreSubagents: 2,
        moreFiles: 2,
      });
      expect(tasks(next.store).msg_u1?.subagents).toBeUndefined();
      expect(flagged(next.store)).toBe(true);
    });

    it('N2 (review 1 of #336): a source deleted after the commit counts, and a commit further back counts it once', async () => {
      const env = await task((one) => child(one, 'ses_c01', 'msg_c01', 101, ['c.ts']));
      const { store } = env;
      stage(store);
      await settle();
      commit(env);
      await settle();
      expect(tasks(store).msg_u1).toMatchObject({
        dropped: true,
        subagents: [{ session: 'ses_c01', from: 'msg_c01' }],
      });
      remove(env, 'ses_c01');
      await settle();
      expect(flagged(store)).toBe(true);
      for (let i = 0; i < 2; i++) {
        store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u0' }]);
        await settle();
        expect(tasks(store).msg_u1).toMatchObject({
          dropped: true,
          moreSubagents: 1,
          moreFiles: 1,
        });
        expect(tasks(store).msg_u1?.subagents).toBeUndefined();
        expect(flagged(store)).toBe(true);
      }
    });

    it('a poisoned record at the commit (an ID the store does not know, counts at `Number.MAX_SAFE_INTEGER`): counted, capped there, the flag stays', async () => {
      const env = setup({
        metadata: {
          'vscodeExt.review': {
            turns: {},
            tasks: {
              msg_u1: {
                at: 1,
                subagents: [{ session: 'ses_x9', from: 'msg_x9' }],
                moreSubagents: Number.MAX_SAFE_INTEGER,
                moreFiles: Number.MAX_SAFE_INTEGER,
              },
            },
          },
        },
      });
      const { store, summary } = env;
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      summary.refreshAll();
      await settle();
      commit(env);
      await settle();
      expect(tasks(store).msg_u1).toMatchObject({
        dropped: true,
        moreSubagents: Number.MAX_SAFE_INTEGER,
        moreFiles: Number.MAX_SAFE_INTEGER,
      });
      expect(flagged(store)).toBe(true);
    });

    describe('N4, N5 (review 1 of #336): two windows commit, in both orders; A saw the task end, B did not', () => {
      /** Window B: the same sessions and manager, its own store events and writes. */
      const windowB = (env: ReturnType<typeof setup>) => {
        const store = Object.create(env.store) as FakeStore;
        Object.defineProperty(store, 'listeners', { value: new Set() });
        const results = new TaskResults({
          store,
          review: env.review,
          states: new ReviewStates(fakeWriter(store)),
          mode: () => 'perTask',
          log: { debug: vi.fn(), warn: vi.fn() },
          t: (message) => message,
          now: () => 1_000_000,
          defer: (run) => queueMicrotask(run),
        });
        return { store, results };
      };
      const committed = [{ sessionID: 'ses_a', to: 'msg_u1' }];

      it.each([
        ['d1', 'A first', { sessions: 1, files: 1 }],
        ['d1', 'B first', { sessions: 1, files: 1 }],
        // A took o.ts on its row: its record counts d1 alone. B cannot know: over-mark, no sum.
        ['d1 and o1', 'A first', { sessions: 1, files: 1 }],
        ['d1 and o1', 'B first', { sessions: 2, files: 2 }],
      ] as const)('%s, %s: counted %o', async (which, order, expected) => {
        const env = await task((one) => {
          child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']);
          if (which === 'd1 and o1') orphan(one, 'ses_o1', ['o.ts']);
        });
        const { store, review, summary } = env;
        remove(env, 'ses_d1');
        stage(store);
        await settle();
        if (which === 'd1 and o1') summary.acceptParts('ses_a', 'msg_u1', 'o.ts');
        await settle();
        const b = windowB(env);
        try {
          b.results.refreshAll();
          await settle();
          if (order === 'A first') {
            commit(env);
            await settle();
            b.store.emit(['ses_a'], committed);
          } else {
            store.records.set('ses_a', unstaged(store));
            store.turns.set('ses_a', []);
            review.cached.delete('msg_u1');
            b.store.emit(['ses_a'], committed);
            await settle();
            store.emit(['ses_a'], committed);
          }
          await settle();
          expect(tasks(store).msg_u1).toMatchObject({
            dropped: true,
            moreSubagents: expected.sessions,
            moreFiles: expected.files,
          });
          expect(flagged(store)).toBe(true);
        } finally {
          b.results.dispose();
        }
      });
    });

    describe('the next task end takes over what a commit left counted (#337, a.1; review 1 of #336, M1)', () => {
      /** The view of the main session's next task, `msg_u2`. */
      const nextView = (summary: TaskResults) =>
        summary.view('ses_a', { task: { from: 'msg_u2', at: 1 }, key: 'msg_u2' });
      /** The main session's next task (its first user turn `msg_u2`) ends, changing `files`. */
      const next = (env: ReturnType<typeof setup>, files: string[] = ['x.ts']) => {
        env.store.turns.set('ses_a', [indexed('msg_u2', 200, files)]);
        env.review.set(
          'ses_a',
          'msg_u2',
          files.map((path) => change(path)),
        );
        return env.summary.ended('ses_a', 200);
      };
      /** The commit of the revert of `msg_u1` (`commit`), with the root's history loaded. */
      const commitLoaded = async (env: ReturnType<typeof setup>) => {
        env.store.history.set('ses_a', [user('msg_u0', 50)]);
        commit(env);
        await settle();
      };
      /**
       * Window B: the same sessions and manager, its own store events, writes and flags (review 1
       * of #342, N5); with `history: false` none of the root's history loaded.
       */
      const windowB = (env: ReturnType<typeof setup>, own: { history?: boolean } = {}) => {
        const store = Object.create(env.store) as FakeStore;
        Object.defineProperty(store, 'listeners', { value: new Set() });
        Object.defineProperty(store, 'flags', { value: new Set<string>() });
        Object.defineProperty(store, 'flagSets', { value: [] });
        if (own.history === false) Object.defineProperty(store, 'history', { value: new Map() });
        const results = new TaskResults({
          store,
          review: env.review,
          states: new ReviewStates(fakeWriter(store)),
          mode: () => 'perTask',
          log: { debug: vi.fn(), warn: vi.fn() },
          t: (message) => message,
          now: () => 1_000_000,
          defer: (run) => queueMicrotask(run),
        });
        return { store, results };
      };

      it.each([
        0,
        1,
        MAX_TASK_SUBAGENTS,
        MAX_TASK_SUBAGENTS + 1,
        MAX_DROPPED_SOURCES,
        MAX_DROPPED_SOURCES + 1,
      ])(
        'subagents: %i committed: the record names up to 100, counts the rest; after a reload each named one is known, the next task takes the count over, and the flag goes once all are resolved',
        async (count) => {
          const env = await ended(count);
          stage(env.store);
          await settle();
          await commitLoaded(env);
          const named = Math.min(count, MAX_DROPPED_SOURCES);
          if (count === 0) {
            expect(tasks(env.store).msg_u1).toBeUndefined();
            expect(flagged(env.store)).toBe(false);
            return;
          }
          expect(tasks(env.store).msg_u1?.subagents).toHaveLength(named);
          expect(tasks(env.store).msg_u1?.moreSubagents).toBe(
            count > named ? count - named : undefined,
          );
          const reloaded = reload(env);
          const id = (i: number) => String(i).padStart(2, '0');
          expect(reloaded.summary.knows(`ses_c${id(named - 1)}`, `msg_c${id(named - 1)}`)).toBe(
            true,
          );
          // Nothing to take over up to 100: the next task, which changed no file, does not wait.
          expect(next(reloaded, [])).toBe(count > named);
          await settle();
          expect(tasks(reloaded.store).msg_u2?.carriedSubagents).toBe(
            count > named ? count - named : undefined,
          );
          expect(tasks(reloaded.store).msg_u1?.moreSubagents).toBeUndefined();
          reloaded.review.set('ses_a', 'msg_u2', []);
          await reloaded.summary.acceptAll('ses_a', 'msg_u2');
          for (let i = 0; i < named; i++) {
            const files = i === 0 ? ['a.ts', 'b0.ts'] : [`b${String(i)}.ts`];
            reloaded.review.set(
              `ses_c${id(i)}`,
              `msg_c${id(i)}`,
              files.map((path) => change(path)),
            );
            await accept(reloaded, `ses_c${id(i)}`, `msg_c${id(i)}`, files);
          }
          reloaded.summary.refreshAll();
          await settle();
          expect(flagged(reloaded.store)).toBe(false);
          expect(tasks(reloaded.store).msg_u1).toMatchObject({ done: true, dropped: true });
        },
      );
      it('0: nothing counted (its one source is there): the next task takes nothing over, the record stays', async () => {
        const env = await task((one) => child(one, 'ses_c01', 'msg_c01', 101, ['c.ts']));
        const { store } = env;
        stage(store);
        await settle();
        await commitLoaded(env);
        expect(next(env)).toBe(true);
        await settle();
        expect(tasks(store).msg_u1).toMatchObject({
          dropped: true,
          subagents: [{ session: 'ses_c01', from: 'msg_c01' }],
        });
        expect(tasks(store).msg_u2?.carriedSubagents).toBeUndefined();
        expect(nextView(env.summary).unresolved).toBe(1);
      });

      it('1: a subagent deleted before the commit: the next task takes its count over, its Accept all clears it, and the record of the committed task goes; also after a reload', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        const { store, summary } = env;
        remove(env, 'ses_d1');
        stage(store);
        await settle();
        await commitLoaded(env);
        expect(tasks(store).msg_u1).toMatchObject({
          dropped: true,
          moreSubagents: 1,
          moreFiles: 1,
        });
        expect(flagged(store)).toBe(true);
        // The next task changed no file: it still waits, for what it took over.
        expect(next(env, [])).toBe(true);
        await settle();
        expect(tasks(store).msg_u1).toBeUndefined();
        expect(tasks(store).msg_u2).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
        expect(tasks(store).msg_u2?.moreSubagents).toBeUndefined();
        expect(tasks(store).msg_u2?.done).toBeUndefined();
        expect(flagged(store)).toBe(true);
        const shown = nextView(summary);
        expect(shown.unresolved).toBe(1);
        expect(shown.moreChanges).toBe(1);
        const reloaded = reload(env);
        reloaded.summary.refreshAll();
        await settle();
        expect(flagged(reloaded.store)).toBe(true);
        expect(nextView(reloaded.summary).unresolved).toBe(1);
        // The main session's list of the task (it changed no file), as the manager reads it.
        reloaded.review.set('ses_a', 'msg_u2', []);
        await reloaded.summary.acceptAll('ses_a', 'msg_u2');
        await settle();
        expect(flagged(reloaded.store)).toBe(false);
        expect(tasks(reloaded.store).msg_u2?.carriedSubagents).toBeUndefined();
        const again = reload(reloaded);
        again.summary.refreshAll();
        await settle();
        expect(flagged(again.store)).toBe(false);
      });

      it('n: a descendant with no user turn (1 and 1,000 files), a deleted subagent and a source deleted after the commit unreviewed: all taken over, with the next task’s own changes; the source left stays the committed task’s', async () => {
        for (const files of [1, 1_000]) {
          const env = await task((one) => {
            child(one, 'ses_c01', 'msg_c01', 101, ['c.ts']);
            child(one, 'ses_c02', 'msg_c02', 102, ['e.ts']);
            child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']);
            orphan(one, 'ses_o1', paths(files, 'o'));
          });
          const { store, summary } = env;
          remove(env, 'ses_d1');
          stage(store);
          await settle();
          await commitLoaded(env);
          expect(tasks(store).msg_u1).toMatchObject({
            moreSubagents: 2,
            moreFiles: files + 1,
          });
          remove(env, 'ses_c02');
          await settle();
          expect(next(env)).toBe(true);
          await settle();
          expect(tasks(store).msg_u2).toMatchObject({
            carriedSubagents: 3,
            carriedFiles: files + 2,
          });
          expect(tasks(store).msg_u1).toEqual(
            expect.objectContaining({
              dropped: true,
              subagents: [{ session: 'ses_c01', from: 'msg_c01' }],
            }),
          );
          expect(tasks(store).msg_u1?.moreSubagents).toBeUndefined();
          expect(nextView(summary).unresolved).toBe(1 + files + 2);
          await summary.acceptAll('ses_a', 'msg_u2');
          await settle();
          // ses_c01 still waits in its own chat.
          expect(flagged(store)).toBe(true);
          await accept(env, 'ses_c01', 'msg_c01', ['c.ts']);
          await settle();
          expect(flagged(store)).toBe(false);
          expect(tasks(store).msg_u1).toMatchObject({ done: true, dropped: true });
          summary.dispose();
        }
      });

      it('a source whose changes OpenCode lost (its set unavailable, its turns still there) deleted after the commit: counted, then taken over', async () => {
        const env = await task((one) => child(one, 'ses_c01', 'msg_c01', 101, ['c.ts']));
        const { store, review, summary } = env;
        stage(store);
        await settle();
        await commitLoaded(env);
        review.set('ses_c01', 'msg_c01', [], 'unavailable');
        summary.refreshAll();
        await settle();
        expect(flagged(store)).toBe(true);
        remove(env, 'ses_c01');
        await settle();
        expect(flagged(store)).toBe(true);
        expect(next(env, [])).toBe(true);
        await settle();
        expect(tasks(store).msg_u1).toBeUndefined();
        expect(tasks(store).msg_u2).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
        await summary.acceptAll('ses_a', 'msg_u2');
        await settle();
        expect(flagged(store)).toBe(false);
      });

      it('"No review", then "Per task": the task end in "No review" takes the counts over too, and its Accept all ends the wait', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        const { store, summary } = env;
        remove(env, 'ses_d1');
        stage(store);
        await settle();
        await commitLoaded(env);
        env.setMode('none');
        await settle();
        expect(flagged(store)).toBe(false);
        expect(next(env)).toBe(false);
        await settle();
        expect(tasks(store).msg_u1).toBeUndefined();
        expect(tasks(store).msg_u2).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
        env.setMode('perTask');
        await settle();
        expect(flagged(store)).toBe(true);
        await summary.acceptAll('ses_a', 'msg_u2');
        await settle();
        expect(flagged(store)).toBe(false);
      });

      it('no next task: the counts stay (over-mark) until a task end of the main session takes them over', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        remove(env, 'ses_d1');
        stage(env.store);
        await settle();
        await commitLoaded(env);
        const reloaded = reload(env);
        reloaded.summary.refreshAll();
        await settle();
        expect(flagged(reloaded.store)).toBe(true);
        expect(tasks(reloaded.store).msg_u1).toMatchObject({ moreSubagents: 1 });
        expect(next(reloaded, [])).toBe(true);
        await settle();
        expect(tasks(reloaded.store).msg_u1).toBeUndefined();
        expect(tasks(reloaded.store).msg_u2).toMatchObject({ carriedSubagents: 1 });
      });

      it('very large: counts of Number.MAX_SAFE_INTEGER taken over, with the next task’s own descendants: at most Number.MAX_SAFE_INTEGER, and Accept all clears them', async () => {
        const huge = Number.MAX_SAFE_INTEGER;
        const env = setup({
          metadata: {
            [REVIEW_KEY]: {
              turns: {},
              tasks: { msg_u1: { at: 1, dropped: true, moreSubagents: huge, moreFiles: huge } },
            },
          },
        });
        const { store, summary } = env;
        store.history.set('ses_a', [user('msg_u0', 50)]);
        orphan(env, 'ses_o1', ['o.ts']);
        store.turns.set('ses_o1', [indexed('msg_o1', 205, ['o.ts'], { synthetic: true })]);
        summary.refreshAll();
        await settle();
        expect(flagged(store)).toBe(true);
        expect(next(env)).toBe(true);
        await settle();
        expect(tasks(store).msg_u1).toBeUndefined();
        expect(tasks(store).msg_u2).toMatchObject({
          moreSubagents: 1,
          moreFiles: 1,
          carriedSubagents: huge,
          carriedFiles: huge,
        });
        expect(summary.tasksOf('ses_a')[0]).toMatchObject({ moreSubagents: huge, moreFiles: huge });
        expect(nextView(summary).unresolved).toBeGreaterThan(1);
        await summary.acceptAll('ses_a', 'msg_u2');
        await settle();
        expect(flagged(store)).toBe(false);
      });

      it('a commit of the task that took the counts over counts them again in its record', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        const { store } = env;
        remove(env, 'ses_d1');
        stage(store);
        await settle();
        await commitLoaded(env);
        next(env);
        await settle();
        expect(tasks(store).msg_u2).toMatchObject({ carriedSubagents: 1 });
        const record = store.session('ses_a');
        if (!record) throw new Error('no session');
        store.records.set('ses_a', { ...record, revert: { messageID: 'msg_u2' } } as SessionRecord);
        store.emit(['ses_a']);
        await settle();
        store.records.set('ses_a', unstaged(store));
        store.turns.set('ses_a', []);
        env.review.cached.delete('msg_u2');
        store.history.set('ses_a', [user('msg_u0', 50)]);
        store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u2' }]);
        await settle();
        expect(tasks(store).msg_u2).toMatchObject({
          dropped: true,
          moreSubagents: 1,
          moreFiles: 1,
        });
        expect(tasks(store).msg_u2?.carriedSubagents).toBeUndefined();
        expect(flagged(store)).toBe(true);
      });

      it.each([
        ['both heard the commit', 'A first'],
        ['both heard the commit', 'B first'],
        ['B reloaded after the commit', 'A first'],
        ['B reloaded after the commit', 'B first'],
      ] as const)(
        'two windows (%s), the task ends %s: counted once in the next task, and each window waits until Accept all',
        async (how, order) => {
          const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
          const { store, summary } = env;
          remove(env, 'ses_d1');
          stage(store);
          await settle();
          store.history.set('ses_a', [user('msg_u0', 50)]);
          const b = windowB(env);
          try {
            b.results.refreshAll();
            await settle();
            commit(env);
            await settle();
            if (how === 'both heard the commit')
              b.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u1' }]);
            await settle();
            store.turns.set('ses_a', [indexed('msg_u2', 200, ['x.ts'])]);
            env.review.set('ses_a', 'msg_u2', [change('x.ts')]);
            const ends = order === 'A first' ? [summary, b.results] : [b.results, summary];
            for (const one of ends) {
              one.ended('ses_a', 200);
              await settle();
            }
            expect(tasks(store).msg_u1).toBeUndefined();
            expect(tasks(store).msg_u2).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
            b.results.refreshAll();
            summary.refreshAll();
            await settle();
            expect(flagged(store)).toBe(true);
            expect(b.store.hasFlag('ses_a', 'review')).toBe(true);
            await summary.acceptAll('ses_a', 'msg_u2');
            await settle();
            b.results.refreshAll();
            await settle();
            expect(flagged(store)).toBe(false);
            expect(b.store.hasFlag('ses_a', 'review')).toBe(false);
          } finally {
            b.results.dispose();
          }
        },
      );

      it.each(['A first', 'B first'] as const)(
        `R2-N2 (review 2 of #336): two windows, ${String(MAX_TASK_SUBAGENTS + 1)} subagents, A saw the task end and B did not, %s: the record names all, counts none, and the flag goes once each is resolved`,
        async (order) => {
          const env = await ended(MAX_TASK_SUBAGENTS + 1);
          const { store, review } = env;
          stage(store);
          await settle();
          const b = windowB(env);
          const committed = [{ sessionID: 'ses_a', to: 'msg_u1' }];
          try {
            b.results.refreshAll();
            await settle();
            if (order === 'A first') {
              commit(env);
              await settle();
              b.store.emit(['ses_a'], committed);
            } else {
              store.records.set('ses_a', unstaged(store));
              store.turns.set('ses_a', []);
              review.cached.delete('msg_u1');
              b.store.emit(['ses_a'], committed);
              await settle();
              store.emit(['ses_a'], committed);
            }
            await settle();
            expect(tasks(store).msg_u1?.subagents).toHaveLength(MAX_TASK_SUBAGENTS + 1);
            expect(tasks(store).msg_u1?.moreSubagents).toBeUndefined();
            for (let i = 0; i <= MAX_TASK_SUBAGENTS; i++) {
              const at = String(i).padStart(2, '0');
              await accept(
                env,
                `ses_c${at}`,
                `msg_c${at}`,
                i === 0 ? ['a.ts', 'b0.ts'] : [`b${String(i)}.ts`],
              );
            }
            await settle();
            expect(flagged(store)).toBe(false);
          } finally {
            b.results.dispose();
          }
        },
      );
      /** A later task of the main session, `turn` at `at`, that changed no file. */
      /** How many sessions seen go a window keeps (`MAX_GONE_SEEN` of summary.ts). */
      const GONE_SEEN = 1_000;
      const later = (env: ReturnType<typeof setup>, turn: string, at: number) => {
        env.store.turns.set('ses_a', [indexed(turn, at, [])]);
        env.review.set('ses_a', turn, []);
        return env.summary.ended('ses_a', at);
      };

      it.each([
        ['both heard the commit', 'A first'],
        ['both heard the commit', 'B first'],
        ['B reloaded after the commit', 'A first'],
        ['B reloaded after the commit', 'B first'],
        ['B has not loaded the history (droppedClaim)', 'A first'],
        ['B has not loaded the history (droppedClaim)', 'B first'],
      ] as const)(
        'review 1 of #342, B1: two windows (%s), the next task changes no file and ends %s: no `done` over what it took over, and each window waits until Accept all',
        async (how, order) => {
          const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
          const { store, summary } = env;
          remove(env, 'ses_d1');
          stage(store);
          await settle();
          store.history.set('ses_a', [user('msg_u0', 50)]);
          const claim = how === 'B has not loaded the history (droppedClaim)';
          const b = windowB(env, { history: !claim });
          try {
            b.results.refreshAll();
            await settle();
            commit(env);
            await settle();
            if (how === 'both heard the commit')
              b.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u1' }]);
            await settle();
            store.turns.set('ses_a', [indexed('msg_u2', 200, [])]);
            env.review.set('ses_a', 'msg_u2', []);
            const ends = order === 'A first' ? [summary, b.results] : [b.results, summary];
            for (const one of ends) {
              one.ended('ses_a', 200);
              await settle();
            }
            expect(tasks(store).msg_u1).toBeUndefined();
            expect(tasks(store).msg_u2).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
            expect(tasks(store).msg_u2?.done).toBeUndefined();
            b.store.emit(['ses_a']);
            b.results.refreshAll();
            summary.refreshAll();
            await settle();
            expect(flagged(store)).toBe(true);
            expect(b.store.hasFlag('ses_a', 'review')).toBe(true);
            await summary.acceptAll('ses_a', 'msg_u2');
            await settle();
            b.store.emit(['ses_a']);
            b.results.refreshAll();
            await settle();
            expect(flagged(store)).toBe(false);
            expect(b.store.hasFlag('ses_a', 'review')).toBe(false);
          } finally {
            b.results.dispose();
          }
        },
      );

      it('review 1 of #342, N7: a window that heard the commit but misses the next task end lets the task go once its record is gone, and no task end of it takes the counts over again', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        const { store, summary } = env;
        remove(env, 'ses_d1');
        stage(store);
        await settle();
        store.history.set('ses_a', [user('msg_u0', 50)]);
        const b = windowB(env);
        try {
          b.results.refreshAll();
          await settle();
          commit(env);
          await settle();
          b.store.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u1' }]);
          await settle();
          b.results.refreshAll();
          await settle();
          expect(b.store.hasFlag('ses_a', 'review')).toBe(true);
          expect(next(env)).toBe(true);
          await settle();
          expect(tasks(store).msg_u1).toBeUndefined();
          await summary.acceptAll('ses_a', 'msg_u2');
          await settle();
          b.store.emit(['ses_a']);
          b.results.refreshAll();
          await settle();
          expect(b.store.hasFlag('ses_a', 'review')).toBe(false);
          expect(b.results.tasksOf('ses_a').find((one) => one.from === 'msg_u1')).toBeUndefined();
          store.turns.set('ses_a', [indexed('msg_u3', 300, [])]);
          env.review.set('ses_a', 'msg_u3', []);
          expect(b.results.ended('ses_a', 300)).toBe(false);
          await settle();
          expect(tasks(store).msg_u3?.carriedSubagents).toBeUndefined();
        } finally {
          b.results.dispose();
        }
      });

      it('review 1 of #342, N8: two task ends in one window before the first write is read back take the counts over once', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        const { store, summary } = env;
        remove(env, 'ses_d1');
        stage(store);
        await settle();
        await commitLoaded(env);
        store.turns.set('ses_a', [indexed('msg_u2', 200, [])]);
        env.review.set('ses_a', 'msg_u2', []);
        expect(summary.ended('ses_a', 200)).toBe(true);
        store.turns.set('ses_a', [indexed('msg_u2', 200, []), indexed('msg_u3', 300, [])]);
        env.review.set('ses_a', 'msg_u3', []);
        summary.ended('ses_a', 300);
        await settle();
        const all = tasks(store);
        expect(all.msg_u1).toBeUndefined();
        expect((all.msg_u2?.carriedSubagents ?? 0) + (all.msg_u3?.carriedSubagents ?? 0)).toBe(1);
        expect((all.msg_u2?.carriedFiles ?? 0) + (all.msg_u3?.carriedFiles ?? 0)).toBe(1);
        // Read back: a later task end takes nothing over.
        expect(later(env, 'msg_u4', 400)).toBe(false);
        await settle();
        expect(tasks(store).msg_u4?.carriedSubagents).toBeUndefined();
      });

      it('#343 (review 1 of #342): a failed take-over write keeps the counts on the committed task, and the next task end takes them over (#352: the retry joins the carried counts into the new task too, over-mark)', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        const { store } = env;
        remove(env, 'ses_d1');
        stage(store);
        await settle();
        await commitLoaded(env);
        const update = env.writer.update.bind(env.writer);
        let failures = 1;
        vi.spyOn(env.writer, 'update').mockImplementation((id, change) =>
          failures-- > 0
            ? Promise.reject(new OpenCodeError(500, 'ServerError', 'down', undefined))
            : update(id, change),
        );
        next(env);
        await settle();
        expect(tasks(store).msg_u1).toMatchObject({ dropped: true, moreSubagents: 1 });
        expect(tasks(store).msg_u2).toBeUndefined();
        // Review 3 of #350, N5: the flag stays meanwhile (the new task's view keeps the carry).
        expect(flagged(store)).toBe(true);
        expect(later(env, 'msg_u3', 300)).toBe(true);
        await settle();
        expect(tasks(store).msg_u1).toBeUndefined();
        expect(tasks(store).msg_u3).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
      });

      it('review 3 of #350, N5: a failed take-over of a source deleted after the commit (listed, `cleared` in this window): the flag stays, and after a reload the committed task’s record counts it again', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        const { store } = env;
        stage(store);
        await settle();
        await commitLoaded(env);
        expect(tasks(store).msg_u1?.subagents).toEqual([{ session: 'ses_d1', from: 'msg_d1' }]);
        remove(env, 'ses_d1');
        await settle();
        vi.spyOn(env.writer, 'update').mockImplementation(() =>
          Promise.reject(new OpenCodeError(500, 'ServerError', 'down', undefined)),
        );
        next(env);
        await settle();
        expect(tasks(store).msg_u1?.subagents).toEqual([{ session: 'ses_d1', from: 'msg_d1' }]);
        expect(tasks(store).msg_u2).toBeUndefined();
        expect(flagged(store)).toBe(true);
        const metadata = store.metadata('ses_a');
        env.summary.dispose();
        const reload = setup({ metadata });
        await settle();
        expect(flagged(reload.store)).toBe(true);
      });

      it('#343 (review 1 of #342): a take-over written but not read back yet: a second task end takes nothing over; once read back, the committed task’s record is gone', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        const { store } = env;
        remove(env, 'ses_d1');
        stage(store);
        await settle();
        await commitLoaded(env);
        // OpenCode's copy takes the writes; the store hears of them later.
        let server = store.metadata('ses_a');
        vi.spyOn(env.writer, 'update').mockImplementation((_id, change) =>
          Promise.resolve().then(() => {
            const changed = change(server);
            if (changed !== undefined) server = changed;
          }),
        );
        expect(next(env)).toBe(true);
        await settle();
        expect(tasks(store).msg_u1).toMatchObject({ dropped: true, moreSubagents: 1 });
        expect(later(env, 'msg_u3', 300)).toBe(false);
        await settle();
        const written = reviewOf(server).tasks;
        expect(written.msg_u1).toBeUndefined();
        expect(written.msg_u2).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
        expect(written.msg_u3?.carriedSubagents).toBeUndefined();
        store.setMetadata('ses_a', server);
        await settle();
        expect(tasks(store).msg_u1).toBeUndefined();
        expect(later(env, 'msg_u4', 400)).toBe(false);
        await settle();
        expect(reviewOf(server).tasks.msg_u4?.carriedSubagents).toBeUndefined();
      });

      it.each([
        [GONE_SEEN - 1, 'still seen go: it goes from the list'],
        [GONE_SEEN, 'forgotten (the 1,001st): it stays listed, its count taken over once'],
      ])(
        '#343 (review 1 of #342): a listed source seen go, then %i more sessions seen go: %s',
        async (more) => {
          const env = await task((one) => child(one, 'ses_c01', 'msg_c01', 101, ['c.ts']));
          stage(env.store);
          await settle();
          await commitLoaded(env);
          const reloaded = reload(env);
          const { store, summary } = reloaded;
          const root = store.records.get('ses_a');
          if (!root) throw new Error('no session');
          store.records.delete('ses_c01');
          store.emit(['ses_c01']);
          store.emit(Array.from({ length: more }, (_, i) => `ses_gone${String(i)}`));
          const list = vi
            .spyOn(store, 'sessions')
            .mockReturnValue(Array.from({ length: MAX_SESSIONS }, () => root));
          try {
            summary.refreshAll();
            await settle();
            expect(next(reloaded)).toBe(true);
            await settle();
            expect(tasks(store).msg_u2).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
            if (more < GONE_SEEN) expect(tasks(store).msg_u1).toBeUndefined();
            else {
              expect(tasks(store).msg_u1).toMatchObject({
                dropped: true,
                subagents: [{ session: 'ses_c01', from: 'msg_c01' }],
              });
            }
          } finally {
            list.mockRestore();
            summary.dispose();
          }
        },
      );

      it('review 1 of #342, N9: a record with keys this version cannot read (a later version’s, a raw list) keeps them when the next task takes its counts over', async () => {
        for (const [extra, read] of [
          [{ future: { kept: true } }, { rest: { future: { kept: true } } }],
          [
            { subagents: [{ session: 'ses_z1', shape: 'later' }] },
            { otherSubagents: [{ session: 'ses_z1', shape: 'later' }] },
          ],
        ] as const) {
          const env = setup({
            metadata: {
              [REVIEW_KEY]: {
                turns: {},
                tasks: {
                  msg_u1: { at: 1, dropped: true, moreSubagents: 2, moreFiles: 3, ...extra },
                },
              },
            },
          });
          env.store.history.set('ses_a', [user('msg_u0', 50)]);
          env.summary.refreshAll();
          await settle();
          expect(next(env, [])).toBe(true);
          await settle();
          expect(tasks(env.store).msg_u2).toMatchObject({ carriedSubagents: 2, carriedFiles: 3 });
          expect(tasks(env.store).msg_u1).toMatchObject({ dropped: true, ...read });
          expect(tasks(env.store).msg_u1?.moreSubagents).toBeUndefined();
          expect(tasks(env.store).msg_u1?.moreFiles).toBeUndefined();
          // Nothing left to take over.
          expect(later(env, 'msg_u3', 300)).toBe(false);
          await settle();
          expect(tasks(env.store).msg_u3?.carriedSubagents).toBeUndefined();
          await env.summary.acceptAll('ses_a', 'msg_u2');
          await settle();
          expect(flagged(env.store)).toBe(false);
          env.summary.dispose();
        }
      });

      it('review 1 of #342, N1: a next turn with no user turn (a background result) takes nothing over and does not report a wait for it', async () => {
        // Named, and not named yet (the path that waits for names).
        for (const turn of ['msg_r1', UNKNOWN_TURN]) {
          const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
          const { store, summary } = env;
          remove(env, 'ses_d1');
          stage(store);
          await settle();
          await commitLoaded(env);
          store.turns.set('ses_a', [indexed(turn, 200, [], { synthetic: true })]);
          expect(summary.ended('ses_a', 200)).toBe(false);
          await settle();
          expect(tasks(store).msg_u1).toMatchObject({ moreSubagents: 1, moreFiles: 1 });
          expect(flagged(store)).toBe(true);
          summary.dispose();
        }
      });

      it('review 1 of #342, N6, and review 2, N-b: a listed source the store has not loaded (its list at the cap) stays listed, but the next task takes its count over once and Accept all clears it; one whose delete was seen goes from the list', async () => {
        for (const seenGo of [false, true]) {
          const env = await task((one) => child(one, 'ses_c01', 'msg_c01', 101, ['c.ts']));
          stage(env.store);
          await settle();
          await commitLoaded(env);
          const reloaded = reload(env);
          const { store, summary } = reloaded;
          const source = store.records.get('ses_c01');
          const root = store.records.get('ses_a');
          if (!source || !root) throw new Error('no session');
          store.records.delete('ses_c01');
          // Seen go: the store tells of the delete.
          if (seenGo) store.emit(['ses_c01']);
          const list = vi
            .spyOn(store, 'sessions')
            .mockReturnValue(Array.from({ length: MAX_SESSIONS }, () => root));
          try {
            summary.refreshAll();
            await settle();
            expect(flagged(store)).toBe(true);
            expect(next(reloaded)).toBe(true);
            await settle();
            expect(tasks(store).msg_u2).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
            if (seenGo) expect(tasks(store).msg_u1).toBeUndefined();
            else {
              expect(tasks(store).msg_u1).toMatchObject({
                dropped: true,
                subagents: [{ session: 'ses_c01', from: 'msg_c01' }],
              });
              expect(tasks(store).msg_u1?.moreSubagents).toBeUndefined();
            }
            await summary.acceptAll('ses_a', 'msg_u2');
            await settle();
            expect(flagged(store)).toBe(false);
            // A later task takes it over no more.
            expect(later(reloaded, 'msg_u3', 300)).toBe(false);
            await settle();
            expect(tasks(store).msg_u3?.carriedSubagents).toBeUndefined();
            expect(flagged(store)).toBe(false);
            if (!seenGo) {
              // It loads: still known.
              store.records.set('ses_c01', source);
              store.emit(['ses_c01']);
              await settle();
              expect(summary.knows('ses_c01', 'msg_c01')).toBe(true);
            }
          } finally {
            list.mockRestore();
            summary.dispose();
          }
        }
      });

      /**
       * Review 1 of #342, N5: `MAX_DROPPED_SOURCES` subagents of this window, and two another
       * window's task end named (`ses_x0`, `ses_x1`) that this window did not see end with the task;
       * committed in this window, which holds the two past the record's list.
       */
      const heldTask = async () => {
        const others = ['ses_x0', 'ses_x1'];
        const env = await ended(MAX_DROPPED_SOURCES, {
          metadata: {
            [REVIEW_KEY]: {
              turns: {},
              tasks: {
                msg_u1: {
                  at: 1,
                  subagents: others.map((id) => ({ session: id, from: `msg_${id.slice(4)}` })),
                },
              },
            },
          },
        });
        const { store } = env;
        const filesOf = (id: string) => {
          if (others.includes(id)) return [`${id.slice(4)}.ts`];
          const i = Number(id.slice(5));
          return i === 0 ? ['a.ts', 'b0.ts'] : [`b${String(i)}.ts`];
        };
        const fromOf = (id: string) => `msg_${id.slice(4)}`;
        for (const id of others) {
          subagent(store, id, [indexed(fromOf(id), 90, filesOf(id))]);
          env.review.set(
            id,
            fromOf(id),
            filesOf(id).map((path) => change(path)),
          );
        }
        stage(store);
        await settle();
        await commitLoaded(env);
        const record = tasks(store).msg_u1;
        expect(record).toMatchObject({ dropped: true, moreSubagents: 2, moreFiles: 2 });
        expect(record?.subagents).toHaveLength(MAX_DROPPED_SOURCES);
        const listed = new Set(record?.subagents?.map((one) => one.session));
        const all = [
          ...others,
          ...Array.from(
            { length: MAX_DROPPED_SOURCES },
            (_, i) => `ses_c${String(i).padStart(2, '0')}`,
          ),
        ];
        const held = all.filter((id) => !listed.has(id));
        expect(held).toHaveLength(2);
        /** Accepts the changes of each source the record lists, in its own chat. */
        const acceptListed = async (into: ReturnType<typeof setup>) => {
          for (const one of record?.subagents ?? []) {
            into.review.set(
              one.session,
              one.from,
              filesOf(one.session).map((path) => change(path)),
            );
            await accept(into, one.session, one.from, filesOf(one.session));
          }
        };
        return {
          env,
          held: [held[0] ?? '', held[1] ?? ''] as const,
          filesOf,
          fromOf,
          acceptListed,
        };
      };

      it(`review 1 of #342, N5: ${String(MAX_DROPPED_SOURCES)} subagents of this window and 2 of another window's task end: the committing window holds the 2 past the record's list; each deleted unreviewed is taken over by the next task, the other stays held`, async () => {
        const { env, held, acceptListed } = await heldTask();
        const { store } = env;
        // Nothing deleted: nothing to take over (after the subagents' turns, up to 200).
        expect(later(env, 'msg_u2', 500)).toBe(false);
        await settle();
        expect(tasks(store).msg_u2?.carriedSubagents).toBeUndefined();
        remove(env, held[0]);
        await settle();
        expect(later(env, 'msg_u3', 600)).toBe(true);
        await settle();
        expect(tasks(store).msg_u3).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
        expect(tasks(store).msg_u1).toMatchObject({ moreSubagents: 1, moreFiles: 1 });
        expect(tasks(store).msg_u1?.subagents).toHaveLength(MAX_DROPPED_SOURCES);
        remove(env, held[1]);
        await settle();
        expect(later(env, 'msg_u4', 700)).toBe(true);
        await settle();
        expect(tasks(store).msg_u4).toMatchObject({ carriedSubagents: 1, carriedFiles: 1 });
        expect(tasks(store).msg_u1?.moreSubagents).toBeUndefined();
        expect(tasks(store).msg_u1?.subagents).toHaveLength(MAX_DROPPED_SOURCES);
        await env.summary.acceptAll('ses_a', 'msg_u3');
        await env.summary.acceptAll('ses_a', 'msg_u4');
        await acceptListed(env);
        env.summary.refreshAll();
        await settle();
        expect(flagged(store)).toBe(false);
      });

      it('review 1 of #342, N5: a held source reviewed in its own chat, then deleted after a reload: the next task takes the record’s count over (both held ones: over-mark), and Accept all clears it', async () => {
        const { env, held, filesOf, fromOf, acceptListed } = await heldTask();
        await accept(env, held[0], fromOf(held[0]), filesOf(held[0]));
        await settle();
        expect(flagged(env.store)).toBe(true);
        const reloaded = reload(env);
        const { store, summary } = reloaded;
        summary.refreshAll();
        await settle();
        remove(reloaded, held[0]);
        await settle();
        expect(later(reloaded, 'msg_u2', 500)).toBe(true);
        await settle();
        expect(tasks(store).msg_u2).toMatchObject({ carriedSubagents: 2, carriedFiles: 2 });
        expect(tasks(store).msg_u1?.moreSubagents).toBeUndefined();
        expect(tasks(store).msg_u1?.subagents).toHaveLength(MAX_DROPPED_SOURCES);
        await summary.acceptAll('ses_a', 'msg_u2');
        await acceptListed(reloaded);
        summary.refreshAll();
        await settle();
        expect(flagged(store)).toBe(false);
      });

      it('review 2 of #342, M1: the holding window resolves the held sources and the listed ones in their own chats: the record of the commit is `done`, and a reload does not wait', async () => {
        const { env, held, filesOf, fromOf, acceptListed } = await heldTask();
        for (const id of held) await accept(env, id, fromOf(id), filesOf(id));
        await acceptListed(env);
        env.summary.refreshAll();
        await settle();
        expect(flagged(env.store)).toBe(false);
        expect(tasks(env.store).msg_u1).toMatchObject({ dropped: true, done: true });
        const reloaded = reload(env);
        reloaded.summary.refreshAll();
        await settle();
        expect(flagged(reloaded.store)).toBe(false);
      });

      it.each(['A first', 'B first'] as const)(
        'review 2 of #342 (B1 with n sources): two windows, 3 subagents deleted before the commit, B without the history, the next task changes no file and ends %s: all taken over once, no `done`, and each window waits until Accept all',
        async (order) => {
          const env = await task((one) => {
            child(one, 'ses_d1', 'msg_d1', 106, ['d1.ts']);
            child(one, 'ses_d2', 'msg_d2', 107, ['d2.ts', 'e2.ts']);
            child(one, 'ses_d3', 'msg_d3', 108, ['d3.ts']);
          });
          const { store, summary } = env;
          remove(env, 'ses_d1', 'ses_d2', 'ses_d3');
          stage(store);
          await settle();
          store.history.set('ses_a', [user('msg_u0', 50)]);
          const b = windowB(env, { history: false });
          try {
            b.results.refreshAll();
            await settle();
            commit(env);
            await settle();
            const committed = tasks(store).msg_u1;
            expect(committed).toMatchObject({ dropped: true, moreSubagents: 3 });
            store.turns.set('ses_a', [indexed('msg_u2', 200, [])]);
            env.review.set('ses_a', 'msg_u2', []);
            const ends = order === 'A first' ? [summary, b.results] : [b.results, summary];
            for (const one of ends) {
              one.ended('ses_a', 200);
              await settle();
            }
            expect(tasks(store).msg_u1).toBeUndefined();
            expect(tasks(store).msg_u2).toMatchObject({
              carriedSubagents: 3,
              carriedFiles: committed?.moreFiles,
            });
            expect(tasks(store).msg_u2?.done).toBeUndefined();
            b.store.emit(['ses_a']);
            b.results.refreshAll();
            summary.refreshAll();
            await settle();
            expect(flagged(store)).toBe(true);
            expect(b.store.hasFlag('ses_a', 'review')).toBe(true);
            await summary.acceptAll('ses_a', 'msg_u2');
            await settle();
            b.store.emit(['ses_a']);
            b.results.refreshAll();
            await settle();
            expect(flagged(store)).toBe(false);
            expect(b.store.hasFlag('ses_a', 'review')).toBe(false);
          } finally {
            b.results.dispose();
          }
        },
      );

      it('review 2 of #342, N-e: a record of a commit read back that goes past the record cap (100 newer ones) leaves this window counting it (over-mark)', async () => {
        const env = await task((one) => child(one, 'ses_d1', 'msg_d1', 106, ['d.ts']));
        const { store, summary } = env;
        remove(env, 'ses_d1');
        stage(store);
        await settle();
        await commitLoaded(env);
        summary.refreshAll();
        await settle();
        expect(flagged(store)).toBe(true);
        const newer = Object.fromEntries(
          Array.from({ length: MAX_REVIEW_TASKS }, (_, i) => [
            `msg_z${String(i)}`,
            { at: 2_000_000 + i, done: true },
          ]),
        );
        store.setMetadata('ses_a', { [REVIEW_KEY]: { turns: {}, tasks: newer } });
        summary.refreshAll();
        await settle();
        expect(summary.tasksOf('ses_a').find((one) => one.from === 'msg_u1')).toMatchObject({
          dropped: true,
          moreSubagents: 1,
        });
        expect(flagged(store)).toBe(true);
      });
    });
  });

  describe('rows a revert already restored are not left to review (#332, M6 of review 1, R2-M4 of review 2)', () => {
    type Ref = { session?: string; turn: string; path: string };
    /** `outOfFile` of the host: what it was asked, and a subagent's change it finds out of its file. */
    const checker = (out: (session: string, path: string) => boolean) => {
      const calls: { rootID: string; rootKey: string; changes: string[] }[] = [];
      const outOfFile = (rootID: string, rootKey: string, changes: readonly Ref[]) => {
        calls.push({
          rootID,
          rootKey,
          changes: changes.map((one) => `${one.session ?? ''}:${one.turn}:${one.path}`),
        });
        return Promise.resolve(changes.map((one) => out(one.session ?? '', one.path)));
      };
      return { calls, outOfFile };
    };
    const id = (i: number) => String(i).padStart(2, '0');
    /**
     * A task whose root changed `a.ts` and `c.ts`, with `count` foreground subagents: each changed
     * `a.ts` too (during the root's step, P8: the root's set lists it) and `b<i>.ts`.
     */
    async function shared(
      count: number,
      out: (session: string, path: string) => boolean,
      options: NonNullable<Parameters<typeof setup>[0]> = {},
    ) {
      const check = checker(out);
      // The same object: a test may change `busy` later.
      options.outOfFile = check.outOfFile;
      const env = setup(options);
      const { store, review, summary } = env;
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts', 'c.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts'), change('c.ts')]);
      for (let i = 0; i < count; i++) {
        const files = ['a.ts', `b${String(i)}.ts`];
        subagent(store, `ses_c${id(i)}`, [indexed(`msg_c${id(i)}`, 101 + i, files)]);
        review.set(
          `ses_c${id(i)}`,
          `msg_c${id(i)}`,
          files.map((path) => change(path)),
        );
      }
      summary.ended('ses_a', 100);
      await settle();
      return { ...env, check };
    }
    const row = (summary: TaskResults, path: string) =>
      view(summary).files.find((file) => file.path === path);
    /** A revert staged in the subagent `ses_c00`'s own chat, or none (Undo revert, a commit). */
    const ownRevert = (store: FakeStore, revert?: { messageID: string }, emit = true) => {
      const record = store.session('ses_c00');
      if (!record) throw new Error('no session');
      const next = { ...record } as SessionRecord & { revert?: unknown };
      delete next.revert;
      store.records.set('ses_c00', (revert ? { ...next, revert } : next) as SessionRecord);
      if (emit) store.emit(['ses_c00']);
    };

    it('0 subagents: nothing is checked, nothing to review (as before)', async () => {
      const { store, summary, check } = await shared(0, () => true);
      stage(store);
      await settle();
      expect(check.calls).toEqual([]);
      expect(view(summary).reviewSubagents).toBeUndefined();
      expect(flagged(store)).toBe(false);
    });

    it('1 subagent: its change of a file the main session changed too is out of it: the row names it `restored`, offers nothing and counts no more; its own file stays; one check per boundary; Undo revert brings it back', async () => {
      const { store, summary, accepted, discarded, check } = await shared(
        1,
        (_one, path) => path === 'a.ts',
      );
      // Not reverted: nothing is checked.
      view(summary);
      await settle();
      expect(check.calls).toEqual([]);
      stage(store);
      await settle();
      // Only a change of a path the root's set lists, once.
      expect(check.calls).toEqual([
        { rootID: 'ses_a', rootKey: 'msg_u1', changes: ['ses_c00:msg_c00:a.ts'] },
      ]);
      expect(row(summary, 'a.ts')?.sources).toEqual([
        {},
        { child: 'ses_c00', name: 'explore', restored: true },
      ]);
      expect(row(summary, 'b0.ts')?.sources).toEqual([{ child: 'ses_c00', name: 'explore' }]);
      expect(view(summary).unresolved).toBe(1);
      expect(view(summary).bySubagents).toBe(2);
      expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts')).toEqual([]);
      expect(flagged(store)).toBe(true);
      await summary.discardAll('ses_a', 'msg_u1');
      expect(discarded.at(-1)?.changes).toEqual([
        { session: 'ses_c00', turn: 'msg_c00', path: 'b0.ts' },
      ]);
      await summary.acceptAll('ses_a', 'msg_u1');
      expect(accepted.at(-1)).toEqual([{ session: 'ses_c00', turn: 'msg_c00', path: 'b0.ts' }]);
      await settle();
      expect(flagged(store)).toBe(false);
      expect(view(summary).unresolved).toBe(0);
      // Not done: Undo revert puts the change back in its file.
      expect(tasks(store).msg_u1?.done).toBeUndefined();
      summary.refreshAll();
      await settle();
      expect(check.calls).toHaveLength(1);
      undo(store);
      await settle();
      expect(flagged(store)).toBe(true);
      expect(row(summary, 'a.ts')?.sources).toEqual([{}, { child: 'ses_c00', name: 'explore' }]);
      expect(row(summary, 'a.ts')?.state).toBe('unreviewed');
      // Staged again from the same snapshot: the same files, the check stands.
      stage(store);
      await settle();
      expect(check.calls).toHaveLength(1);
      expect(flagged(store)).toBe(false);
      // A new snapshot: checked anew.
      undo(store);
      await settle();
      const record = store.session('ses_a');
      store.records.set('ses_a', {
        ...record,
        revert: { messageID: 'msg_u1', snapshot: 'snap_2', files: [] },
      } as SessionRecord);
      store.emit(['ses_a']);
      await settle();
      expect(check.calls).toHaveLength(2);
      expect(flagged(store)).toBe(false);
    });

    it('a session of the tree that works may still write: no check until it is idle', async () => {
      const options: NonNullable<Parameters<typeof setup>[0]> = { busy: true };
      const { store, summary, check } = await shared(1, (_one, path) => path === 'a.ts', options);
      stage(store);
      await settle();
      expect(check.calls).toEqual([]);
      expect(view(summary).unresolved).toBe(2);
      options.busy = false;
      view(summary);
      await settle();
      expect(check.calls).toHaveLength(1);
      expect(view(summary).unresolved).toBe(1);
    });

    it('5 subagents that all changed a.ts: each change of it is checked and out of it; the flag goes once their own files are accepted in their chats', async () => {
      const env = await shared(5, (_one, path) => path === 'a.ts');
      const { store, summary, check } = env;
      stage(store);
      await settle();
      expect(check.calls).toHaveLength(1);
      expect(check.calls[0]?.changes).toEqual(
        Array.from({ length: 5 }, (_, i) => `ses_c${id(i)}:msg_c${id(i)}:a.ts`),
      );
      expect(row(summary, 'a.ts')?.sources?.filter((one) => one.restored === true)).toHaveLength(5);
      expect(view(summary).unresolved).toBe(5);
      for (let i = 0; i < 4; i++) {
        await accept(env, `ses_c${id(i)}`, `msg_c${id(i)}`, [`b${String(i)}.ts`]);
      }
      await settle();
      expect(flagged(store)).toBe(true);
      await accept(env, 'ses_c04', 'msg_c04', ['b4.ts']);
      await settle();
      expect(flagged(store)).toBe(false);
    });

    it("a subagent's change the check finds still in its file (a write after the revert, a user's edit, unsaved changes, or one it cannot tell) stays to review", async () => {
      const { store, summary, check } = await shared(1, () => false);
      stage(store);
      await settle();
      expect(check.calls).toHaveLength(1);
      expect(row(summary, 'a.ts')?.sources).toEqual([{}, { child: 'ses_c00', name: 'explore' }]);
      expect(view(summary).unresolved).toBe(2);
      expect(await summary.rowRefs('ses_a', 'msg_u1', 'a.ts')).toEqual([
        { session: 'ses_c00', turn: 'msg_c00', path: 'a.ts', reverted: true },
      ]);
      expect(flagged(store)).toBe(true);
    });

    it('a check that fails keeps every change to review (over-mark)', async () => {
      const env = setup({ outOfFile: () => Promise.reject(new Error('gone')) });
      const { store, review, summary } = env;
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      subagent(store, 'ses_c00', [indexed('msg_c00', 101, ['a.ts'])]);
      review.set('ses_c00', 'msg_c00', [change('a.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      stage(store);
      await settle();
      expect(view(summary).unresolved).toBe(1);
      expect(flagged(store)).toBe(true);
    });

    it(`${String(MAX_RESTORED_CHECKS + 50)} files the main session and a subagent both changed: ${String(MAX_RESTORED_CHECKS)} are checked, the rest stays to review`, async () => {
      const check = checker(() => true);
      const env = setup({ outOfFile: check.outOfFile });
      const { store, review, summary } = env;
      const all = paths(MAX_RESTORED_CHECKS + 50);
      store.turns.set('ses_a', [indexed('msg_u1', 100, all)]);
      review.set(
        'ses_a',
        'msg_u1',
        all.map((path) => change(path)),
      );
      subagent(store, 'ses_c00', [indexed('msg_c00', 101, all)]);
      review.set(
        'ses_c00',
        'msg_c00',
        all.map((path) => change(path)),
      );
      summary.ended('ses_a', 100);
      await settle();
      stage(store);
      await settle();
      expect(check.calls).toHaveLength(1);
      expect(check.calls[0]?.changes).toHaveLength(MAX_RESTORED_CHECKS);
      view(summary);
      await settle();
      expect(check.calls).toHaveLength(1);
      expect(view(summary).unresolved).toBe(50);
      expect(flagged(store)).toBe(true);
    });

    it('a reload while the revert is staged: the new window checks again', async () => {
      const first = await shared(1, (_one, path) => path === 'a.ts');
      stage(first.store);
      await settle();
      const metadata = first.store.metadata('ses_a');
      const children = [...first.store.records.values()].filter((one) => one.id !== 'ses_a');
      first.summary.dispose();
      const check = checker((_one, path) => path === 'a.ts');
      const env = setup({ metadata, outOfFile: check.outOfFile });
      const { store, review, summary } = env;
      for (const child of children) store.records.set(child.id, child);
      review.set('ses_a', 'msg_u1', [change('a.ts'), change('c.ts')]);
      review.set('ses_c00', 'msg_c00', [change('a.ts'), change('b0.ts')]);
      stage(store);
      await settle();
      expect(check.calls).toHaveLength(1);
      expect(view(summary).unresolved).toBe(1);
      await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
      await settle();
      expect(flagged(store)).toBe(false);
    });

    it('a commit after the check: once the subagent’s own file is accepted the flag goes in this window, but no `done` is written (#339, N3 of review 1 of #338): after a reload its change of a.ts counts again (over-mark, this window’s check)', async () => {
      const env = await shared(1, (_one, path) => path === 'a.ts');
      const { store, review } = env;
      stage(store);
      await settle();
      commit(env);
      await settle();
      expect(tasks(store).msg_u1).toMatchObject({
        dropped: true,
        subagents: [{ session: 'ses_c00', from: 'msg_c00' }],
      });
      expect(flagged(store)).toBe(true);
      await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
      review.emit('ses_c00', 'msg_c00');
      await settle();
      expect(flagged(store)).toBe(false);
      expect(tasks(store).msg_u1).toMatchObject({ dropped: true });
      expect(tasks(store).msg_u1?.done).toBeUndefined();
      // A reload: the check was the window's before it.
      const metadata = store.metadata('ses_a');
      const children = [...store.records.values()].filter((one) => one.id !== 'ses_a');
      env.summary.dispose();
      const next = setup({ metadata, outOfFile: checker(() => true).outOfFile });
      for (const child of children) next.store.records.set(child.id, child);
      next.store.history.set('ses_a', [user('msg_u0', 50)]);
      next.review.set('ses_c00', 'msg_c00', [change('a.ts'), change('b0.ts')]);
      next.review.emit('ses_c00', 'msg_c00');
      await settle();
      expect(flagged(next.store)).toBe(true);
      // Its Accept there resolves it everywhere.
      await accept(next, 'ses_c00', 'msg_c00', ['a.ts']);
      next.review.emit('ses_c00', 'msg_c00');
      await settle();
      expect(flagged(next.store)).toBe(false);
      expect(tasks(next.store).msg_u1).toMatchObject({ done: true, dropped: true });
    });

    it('a commit with every change of the subagent out of its file or accepted: no flag in this window, but the record stays for other windows and a reload (#339, N3 of review 1 of #338); accepted in the subagent’s chat, it is `done`', async () => {
      const env = await shared(1, (_one, path) => path === 'a.ts');
      const { store, review } = env;
      await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
      stage(store);
      await settle();
      commit(env);
      await settle();
      expect(tasks(store).msg_u1).toMatchObject({
        dropped: true,
        subagents: [{ session: 'ses_c00', from: 'msg_c00' }],
      });
      expect(tasks(store).msg_u1?.done).toBeUndefined();
      expect(flagged(store)).toBe(false);
      // Accepted with nothing out of its file (no check): the record goes at once, as before.
      const plain = await shared(1, () => false);
      await accept(plain, 'ses_c00', 'msg_c00', ['a.ts', 'b0.ts']);
      stage(plain.store);
      await settle();
      commit(plain);
      await settle();
      expect(tasks(plain.store)).toEqual({});
      expect(flagged(plain.store)).toBe(false);
      plain.summary.dispose();
      await accept(env, 'ses_c00', 'msg_c00', ['a.ts']);
      review.emit('ses_c00', 'msg_c00');
      await settle();
      expect(tasks(store).msg_u1).toMatchObject({ done: true, dropped: true });
    });

    it('N2 (review 1 of #338): a file the check found the change out of changes on disk while the revert is staged (a save, `filesystem.changed`): checked again, it counts while it is back, also after the commit', async () => {
      for (const how of ['save', 'filesystem'] as const) {
        let back = false;
        const env = await shared(1, (_one, path) => path === 'a.ts' && !back);
        const { store, review, summary, check } = env;
        stage(store);
        await settle();
        expect(row(summary, 'a.ts')?.sources).toEqual([
          {},
          { child: 'ses_c00', name: 'explore', restored: true },
        ]);
        // Another file, and one whose name only ends like it: nothing is checked again.
        summary.fileChanged('/ws/z.ts');
        store.emit([], [], ['/ws/aa.ts']);
        await settle();
        expect(check.calls).toHaveLength(1);
        // The user puts the subagent's lines back (Undo in an editor, `git stash pop`).
        back = true;
        if (how === 'save') summary.fileChanged('/ws/a.ts');
        else store.emit([], [], ['/ws/a.ts']);
        await settle();
        expect(check.calls).toHaveLength(2);
        expect(check.calls[1]?.changes).toEqual(['ses_c00:msg_c00:a.ts']);
        expect(row(summary, 'a.ts')?.sources).toEqual([{}, { child: 'ses_c00', name: 'explore' }]);
        expect(view(summary).unresolved).toBe(2);
        expect(flagged(store)).toBe(true);
        // The commit keeps it to review: the subagent's own file accepted, a.ts is left.
        commit(env);
        await settle();
        await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
        review.emit('ses_c00', 'msg_c00');
        await settle();
        expect(flagged(store)).toBe(true);
        expect(tasks(store).msg_u1).toMatchObject({
          dropped: true,
          subagents: [{ session: 'ses_c00', from: 'msg_c00' }],
        });
        expect(tasks(store).msg_u1?.done).toBeUndefined();
        summary.dispose();
      }
    });

    it('N2: a file that changes while the check reads it is checked again; what that read found does not count', async () => {
      const pending: ((found: boolean[]) => void)[] = [];
      const calls: string[][] = [];
      const env = setup({
        outOfFile: (_rootID, _rootKey, changes) => {
          calls.push(changes.map((one) => one.path));
          return new Promise((resolve) => pending.push(resolve));
        },
      });
      const { store, review, summary } = env;
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      subagent(store, 'ses_c00', [indexed('msg_c00', 101, ['a.ts'])]);
      review.set('ses_c00', 'msg_c00', [change('a.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      stage(store);
      await settle();
      expect(calls).toEqual([['a.ts']]);
      summary.fileChanged('/ws/a.ts');
      pending.shift()?.([true]);
      await settle();
      expect(calls).toEqual([['a.ts'], ['a.ts']]);
      expect(view(summary).unresolved).toBe(1);
      expect(flagged(store)).toBe(true);
      pending.shift()?.([true]);
      await settle();
      expect(view(summary).unresolved).toBe(0);
      expect(flagged(store)).toBe(false);
    });

    it('M1 (review 2 of #338): a revert staged in the subagent’s own chat, or its Undo revert, while the main session’s is staged: its files may hold its lines again, so its changes are checked again and count until then, also after the main session’s commit', async () => {
      for (const how of ['staged', 'undone'] as const) {
        let back = false;
        const env = await shared(1, (_one, path) => path === 'a.ts' && !back);
        const { store, review, summary, check } = env;
        if (how === 'undone') {
          ownRevert(store, { messageID: 'msg_c00' });
          await settle();
        }
        stage(store);
        await settle();
        expect(check.calls).toHaveLength(1);
        expect(row(summary, 'a.ts')?.sources?.[1]?.restored).toBe(true);
        expect(view(summary).unresolved).toBe(1);
        // OpenCode writes the subagent's files back: no file event comes (the file is not open).
        back = true;
        ownRevert(store, how === 'staged' ? { messageID: 'msg_c00' } : undefined);
        await settle();
        expect(check.calls).toHaveLength(2);
        expect(row(summary, 'a.ts')?.sources).toEqual([{}, { child: 'ses_c00', name: 'explore' }]);
        expect(view(summary).unresolved).toBe(2);
        expect(flagged(store)).toBe(true);
        // The same revert seen again checks nothing again.
        store.emit(['ses_c00']);
        await settle();
        expect(check.calls).toHaveLength(2);
        commit(env);
        await settle();
        await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
        review.emit('ses_c00', 'msg_c00');
        await settle();
        expect(flagged(store)).toBe(true);
        expect(tasks(store).msg_u1).toMatchObject({
          dropped: true,
          subagents: [{ session: 'ses_c00', from: 'msg_c00' }],
        });
        summary.dispose();
      }
    });

    it(`${String(MAX_TASK_SUBAGENTS + 1)} subagents that all changed a.ts: the ${String(MAX_TASK_SUBAGENTS)} sources are checked, the one past them is not (a row of "N more subagents", pinned)`, async () => {
      const { store, summary, check } = await shared(
        MAX_TASK_SUBAGENTS + 1,
        (_one, path) => path === 'a.ts',
      );
      stage(store);
      await settle();
      expect(check.calls).toHaveLength(1);
      expect(check.calls[0]?.changes).toHaveLength(MAX_TASK_SUBAGENTS);
      const last = id(MAX_TASK_SUBAGENTS);
      expect(check.calls[0]?.changes).not.toContain(`ses_c${last}:msg_c${last}:a.ts`);
      expect(view(summary).unresolved).toBe(MAX_TASK_SUBAGENTS + 1);
      expect(flagged(store)).toBe(true);
    });

    it(`a subagent with ${String(MAX_VIEW_CHANGES + 6)} changes, one of them out of its file: the rest stays to review, past the rows too (pinned)`, async () => {
      const check = checker((_one, path) => path === 'a.ts');
      const env = setup({ outOfFile: check.outOfFile });
      const { store, review, summary } = env;
      const many = ['a.ts', ...paths(MAX_VIEW_CHANGES + 5)];
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      subagent(store, 'ses_c00', [indexed('msg_c00', 101, many)]);
      review.set(
        'ses_c00',
        'msg_c00',
        many.map((path) => change(path)),
      );
      summary.ended('ses_a', 100);
      await settle();
      stage(store);
      await settle();
      expect(check.calls).toEqual([
        { rootID: 'ses_a', rootKey: 'msg_u1', changes: ['ses_c00:msg_c00:a.ts'] },
      ]);
      const result = view(summary);
      expect(result.unresolved).toBe(MAX_VIEW_CHANGES + 5);
      expect(result.moreChanges ?? 0).toBeGreaterThan(0);
      expect(flagged(store)).toBe(true);
    });

    it.each(['A first', 'B first'] as const)(
      'N3 (review 1 of #338, #339): two windows, B has unsaved changes in a.ts that still hold the subagent’s lines; both commit, %s: the record stays and is not `done`, B waits for it, A does not; after A’s reload it counts there too',
      async (order) => {
        const env = await shared(1, (_one, path) => path === 'a.ts');
        const { store, summary } = env;
        await accept(env, 'ses_c00', 'msg_c00', ['b0.ts']);
        const other = Object.create(store) as FakeStore;
        Object.defineProperty(other, 'listeners', { value: new Set() });
        Object.defineProperty(other, 'flags', { value: new Set() });
        const asked: string[] = [];
        const b = new TaskResults({
          store: other,
          review: env.review,
          states: new ReviewStates(fakeWriter(other)),
          mode: () => 'perTask',
          actions: {
            accept: () => Promise.resolve(),
            discard: () => Promise.resolve(),
            // Its editor of a.ts has unsaved changes: the change is still there.
            outOfFile: (_rootID, _rootKey, changes) => {
              asked.push(...changes.map((one) => one.path));
              return Promise.resolve(changes.map(() => false));
            },
          },
          log: { debug: vi.fn(), warn: vi.fn() },
          t: (message) => message,
          now: () => 1_000_000,
          defer: (run) => queueMicrotask(run),
        });
        try {
          b.refreshAll();
          stage(store);
          other.emit(['ses_a']);
          await settle();
          expect(view(summary).unresolved).toBe(0);
          expect(
            b.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' }).unresolved,
          ).toBe(1);
          expect(asked).toEqual(['a.ts']);
          expect(flagged(store)).toBe(false);
          expect(other.hasFlag('ses_a', 'review')).toBe(true);
          // The commit, heard by both windows one after the other.
          store.records.set('ses_a', unstaged(store));
          store.turns.set('ses_a', []);
          env.review.cached.delete('msg_u1');
          const commits = [{ sessionID: 'ses_a', to: 'msg_u1' }];
          for (const one of order === 'A first' ? [store, other] : [other, store]) {
            one.emit(['ses_a'], commits);
            await settle();
          }
          summary.refreshAll();
          b.refreshAll();
          await settle();
          expect(tasks(store).msg_u1).toMatchObject({
            dropped: true,
            subagents: [{ session: 'ses_c00', from: 'msg_c00' }],
          });
          expect(tasks(store).msg_u1?.done).toBeUndefined();
          expect(flagged(store)).toBe(false);
          expect(other.hasFlag('ses_a', 'review')).toBe(true);
          // B saves: the subagent's lines are on disk. A reload of A counts them.
          const metadata = store.metadata('ses_a');
          const children = [...store.records.values()].filter((one) => one.id !== 'ses_a');
          const next = setup({ metadata, outOfFile: checker(() => true).outOfFile });
          for (const child of children) next.store.records.set(child.id, child);
          next.store.history.set('ses_a', [user('msg_u0', 50)]);
          next.review.set('ses_c00', 'msg_c00', [change('a.ts'), change('b0.ts')]);
          next.review.emit('ses_c00', 'msg_c00');
          await settle();
          expect(flagged(next.store)).toBe(true);
        } finally {
          b.dispose();
          summary.dispose();
        }
      },
    );

    describe('the remaining review findings of the restored-row check (#339)', () => {
      it('Nit 1 of review 2 of #338: a write by another tool to a checked file no editor has open (the watch of the workspace’s files): no checked change starts no watch; one is checked again and counts while it is back; the watch ends with the check (Undo revert, commit)', async () => {
        // 0: no subagent, nothing checked, no watch.
        const none = await shared(0, () => true);
        stage(none.store);
        await settle();
        expect(none.watch.started).toBe(0);
        none.summary.dispose();
        // 1.
        let back = false;
        const env = await shared(1, (_one, path) => path === 'a.ts' && !back);
        const { store, summary, check, watch } = env;
        expect(watch.listeners.size).toBe(0);
        stage(store);
        await settle();
        expect(watch.listeners.size).toBe(1);
        expect(row(summary, 'a.ts')?.sources?.[1]?.restored).toBe(true);
        // Another file: nothing is checked again.
        watch.fire('/ws/z.ts');
        await settle();
        expect(check.calls).toHaveLength(1);
        // `git stash pop` puts the subagent's lines back into a.ts, which no editor has open.
        back = true;
        watch.fire('/ws/a.ts');
        await settle();
        expect(check.calls).toHaveLength(2);
        expect(row(summary, 'a.ts')?.sources).toEqual([{}, { child: 'ses_c00', name: 'explore' }]);
        expect(view(summary).unresolved).toBe(2);
        expect(flagged(store)).toBe(true);
        expect(watch.listeners.size).toBe(1);
        // A delete of it (`git checkout`) is heard too: checked again, out again.
        back = false;
        watch.fire('/ws/a.ts');
        await settle();
        expect(check.calls).toHaveLength(3);
        expect(view(summary).unresolved).toBe(1);
        // Undo revert: no check for the root's revert now, no watch.
        undo(store);
        await settle();
        expect(watch.listeners.size).toBe(0);
        // Staged again from the same snapshot: the check stands, and so does the watch.
        stage(store);
        await settle();
        expect(check.calls).toHaveLength(3);
        expect(watch.listeners.size).toBe(1);
        commit(env);
        await settle();
        expect(watch.listeners.size).toBe(0);
        // After the commit no write is heard for it: what the check found stays.
        watch.fire('/ws/a.ts');
        await settle();
        expect(check.calls).toHaveLength(3);
      });

      it('Nit 1 of review 2 of #338: n (3 subagents’ changes of a.ts) are checked again on one write; very large: 1,000 writes to other files check nothing again', async () => {
        const env = await shared(3, (_one, path) => path === 'a.ts');
        const { store, summary, check, watch } = env;
        stage(store);
        await settle();
        expect(check.calls[0]?.changes).toHaveLength(3);
        for (let i = 0; i < 1_000; i++) watch.fire(`/ws/other${String(i)}.ts`);
        await settle();
        expect(check.calls).toHaveLength(1);
        expect(watch.started).toBe(1);
        expect(view(summary).unresolved).toBe(3);
        watch.fire('/ws/a.ts');
        await settle();
        expect(check.calls).toHaveLength(2);
        expect(check.calls[1]?.changes).toHaveLength(3);
        expect(watch.listeners.size).toBe(1);
        expect(view(summary).unresolved).toBe(3);
      });

      it.each([
        [1, 1, 1],
        [3, 20, 20],
        [50, 20, 20],
        [51, 20, 1],
        [MAX_REVIEW_TASKS, 20, 20],
      ])(
        `N4 of review 1 of #338 (N6 of review 1 of #344): %i task(s) a revert took back, each with a subagent that changed %i file(s) the main session changed too (the last one %i): at most ${String(MAX_REVERT_CHECKS)} changes are checked per revert, a check again counts toward it, the rest stays to review`,
        async (count, files, last) => {
          const total = (count - 1) * files + last;
          const expected = Math.min(MAX_REVERT_CHECKS, total);
          const check = checker(() => true);
          const records = Object.fromEntries(
            Array.from({ length: count }, (_, i) => [
              `msg_u${String(1000 + i)}`,
              {
                at: 100 + i,
                subagents: [{ session: `ses_t${String(i)}`, from: `msg_t${String(i)}` }],
              },
            ]),
          );
          const env = setup({
            metadata: { [REVIEW_KEY]: { turns: {}, tasks: records } },
            outOfFile: check.outOfFile,
          });
          const { store, review, summary } = env;
          for (let i = 0; i < count; i++) {
            const all = paths(i === count - 1 ? last : files, `t${String(i)}_`);
            review.set(
              'ses_a',
              `msg_u${String(1000 + i)}`,
              all.map((path) => change(path)),
            );
            subagent(store, `ses_t${String(i)}`, [indexed(`msg_t${String(i)}`, 100 + i, all)]);
            review.set(
              `ses_t${String(i)}`,
              `msg_t${String(i)}`,
              all.map((path) => change(path)),
            );
          }
          const record = store.session('ses_a');
          store.records.set('ses_a', {
            ...record,
            revert: { messageID: 'msg_u1000' },
          } as SessionRecord);
          store.emit(['ses_a']);
          await settle();
          summary.refreshAll();
          await settle();
          const checked = () => check.calls.reduce((n, call) => n + call.changes.length, 0);
          expect(checked()).toBe(expected);
          // Every look after it reads nothing more.
          summary.refreshAll();
          await settle();
          expect(checked()).toBe(expected);
          expect(flagged(store)).toBe(total > MAX_REVERT_CHECKS);
          // A write to a checked file: checked again, and that read counts toward the cap too (at
          // exactly the cap it cannot be read, so it stays to review).
          const room = expected < MAX_REVERT_CHECKS;
          env.watch.fire('/ws/t0_0.ts');
          await settle();
          summary.refreshAll();
          await settle();
          expect(checked()).toBe(expected + (room ? 1 : 0));
          expect(flagged(store)).toBe(!room);
          const before = checked();
          // A new stage (another snapshot) starts the count again.
          store.records.set('ses_a', {
            ...record,
            revert: { messageID: 'msg_u1000', snapshot: 'snap_2' },
          } as SessionRecord);
          store.emit(['ses_a']);
          await settle();
          summary.refreshAll();
          await settle();
          expect(checked()).toBe(before + expected);
        },
      );

      /** A second window on the same OpenCode (its own listeners and flags; `turns` its index). */
      const secondWindow = (
        env: ReturnType<typeof setup>,
        options: {
          turns?: (id: string) => IndexedTurn[] | undefined;
          outOfFile?: (
            rootID: string,
            rootKey: string,
            changes: readonly { session?: string; turn: string; path: string }[],
          ) => Promise<boolean[]>;
        } = {},
      ) => {
        const other = Object.create(env.store) as FakeStore;
        Object.defineProperty(other, 'listeners', { value: new Set() });
        Object.defineProperty(other, 'flags', { value: new Set() });
        const { turns } = options;
        if (turns) {
          Object.defineProperty(other, 'reviewTurns', {
            value: (id: string) => turns(id) ?? env.store.reviewTurns(id),
          });
        }
        const window = new TaskResults({
          store: other,
          review: env.review,
          states: new ReviewStates(fakeWriter(other)),
          mode: () => 'perTask',
          actions: {
            accept: () => Promise.resolve(),
            discard: () => Promise.resolve(),
            ...(options.outOfFile ? { outOfFile: options.outOfFile } : {}),
          },
          log: { debug: vi.fn(), warn: vi.fn() },
          t: (message) => message,
          now: () => 1_000_000,
          defer: (run) => queueMicrotask(run),
        });
        return { other, window };
      };

      it.each(['A first', 'B first', 'together'] as const)(
        'M1 (review 1 of #344): two windows saw the task end; A keys the subagent’s source again, B cannot (a gap in its index); the root’s commit heard %s: the record keeps A’s range, and B resolves the source on it',
        async (order) => {
          const env = setup();
          const { store, review, summary } = env;
          const range = (from: string, to?: string) =>
            to === undefined ? from : `${from}${RANGE}${to}`;
          store.turns.set('ses_a', [indexed('msg_u1', 100, ['c.ts'])]);
          review.set('ses_a', 'msg_u1', [change('c.ts')]);
          subagent(store, 'ses_c00', [
            indexed('msg_c00', 101, ['a.ts']),
            indexed('msg_c01', 102, ['b.ts']),
            indexed('msg_c02', 103, ['d.ts']),
          ]);
          review.set('ses_c00', range('msg_c00', 'msg_c02'), [
            change('a.ts'),
            change('b.ts'),
            change('d.ts'),
          ]);
          let gap = false;
          const { other, window: b } = secondWindow(env, {
            turns: (id) =>
              gap && id === 'ses_c00'
                ? [
                    indexed('msg_c00', 101, ['a.ts'], { gapAfter: true }),
                    indexed('msg_c01', 102, ['b.ts']),
                  ]
                : undefined,
          });
          try {
            summary.ended('ses_a', 100);
            b.ended('ses_a', 100);
            await settle();
            stage(store);
            other.emit(['ses_a']);
            await settle();
            // The commit in the subagent's own chat: its turns from msg_c02 on are gone.
            store.turns.set('ses_c00', [
              indexed('msg_c00', 101, ['a.ts']),
              indexed('msg_c01', 102, ['b.ts']),
            ]);
            review.set('ses_c00', range('msg_c00', 'msg_c02'), [], 'unavailable');
            gap = true;
            const own = [{ sessionID: 'ses_c00', to: 'msg_c02' }];
            store.emit(['ses_c00'], own);
            other.emit(['ses_c00'], own);
            await settle();
            const keyed = [{ session: 'ses_c00', from: 'msg_c00', to: 'msg_c01' }];
            expect(tasks(store).msg_u1?.subagents).toEqual(keyed);
            // The root's commit, heard by both windows.
            store.records.set('ses_a', unstaged(store));
            store.turns.set('ses_a', []);
            review.cached.delete('msg_u1');
            const commits = [{ sessionID: 'ses_a', to: 'msg_u1' }];
            if (order === 'together') {
              store.emit(['ses_a'], commits);
              other.emit(['ses_a'], commits);
              await settle();
            } else {
              for (const one of order === 'A first' ? [store, other] : [other, store]) {
                one.emit(['ses_a'], commits);
                await settle();
              }
            }
            expect(tasks(store).msg_u1).toMatchObject({ dropped: true, subagents: keyed });
            // Its left turns accepted in its own chat: resolved in both windows.
            review.set('ses_c00', range('msg_c00', 'msg_c01'), [change('a.ts'), change('b.ts')]);
            await accept(env, 'ses_c00', range('msg_c00', 'msg_c01'), ['a.ts', 'b.ts']);
            review.emit('ses_c00', range('msg_c00', 'msg_c01'));
            await settle();
            summary.refreshAll();
            b.refreshAll();
            await settle();
            expect(flagged(store)).toBe(false);
            expect(other.hasFlag('ses_a', 'review')).toBe(false);
            expect(tasks(store).msg_u1?.done).toBe(true);
          } finally {
            b.dispose();
            summary.dispose();
          }
        },
      );

      it.each([1, 3])(
        'N1 (review 1 of #344): %i subagent(s) whose change of a.ts the check found out of its file (another window’s unsaved editor may still hold it): after the commit they are deleted; the record still names them, and a reload counts them',
        async (count) => {
          const env = await shared(count, (_one, path) => path === 'a.ts');
          const { store, summary } = env;
          const ids = Array.from({ length: count }, (_, i) => `ses_c${id(i)}`);
          for (let i = 0; i < count; i++) {
            await accept(env, `ses_c${id(i)}`, `msg_c${id(i)}`, [`b${String(i)}.ts`]);
          }
          stage(store);
          await settle();
          expect(view(summary).unresolved).toBe(0);
          commit(env);
          await settle();
          summary.refreshAll();
          await settle();
          expect(flagged(store)).toBe(false);
          expect(tasks(store).msg_u1?.subagents).toHaveLength(count);
          for (const one of ids) {
            store.records.delete(one);
            store.turns.delete(one);
          }
          store.emit(ids);
          await settle();
          summary.refreshAll();
          await settle();
          expect(tasks(store).msg_u1?.subagents?.map((one) => one.session)).toEqual(ids);
          // A reload (or the window whose editor still holds the lines): they count.
          const next = setup({
            metadata: store.metadata('ses_a'),
            outOfFile: checker(() => false).outOfFile,
          });
          next.store.history.set('ses_a', [user('msg_u0', 50)]);
          next.summary.refreshAll();
          await settle();
          expect(flagged(next.store)).toBe(true);
          next.summary.dispose();
        },
      );

      it('N4 (review 1 of #344): an event of a folder above a checked file (deleted, moved back, checked out) checks it again; a sibling folder or a file of a similar name does not', async () => {
        let back = false;
        const check = checker((_one, path) => path === 'src/a.ts' && !back);
        const env = setup({ outOfFile: check.outOfFile });
        const { store, review, summary, watch } = env;
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['src/a.ts', 'c.ts'])]);
        review.set('ses_a', 'msg_u1', [change('src/a.ts'), change('c.ts')]);
        subagent(store, 'ses_c00', [indexed('msg_c00', 101, ['src/a.ts', 'b0.ts'])]);
        review.set('ses_c00', 'msg_c00', [change('src/a.ts'), change('b0.ts')]);
        summary.ended('ses_a', 100);
        await settle();
        stage(store);
        await settle();
        expect(check.calls).toHaveLength(1);
        expect(view(summary).unresolved).toBe(1);
        back = true;
        for (const file of ['/ws/sr', '/ws/src2', '/ws/lib/src/a.tsx', '/ws/src/a.ts.bak']) {
          watch.fire(file);
        }
        await settle();
        expect(check.calls).toHaveLength(1);
        // `mv src.bak src`: the folder is heard, not its files.
        watch.fire('/ws/src');
        await settle();
        expect(check.calls).toHaveLength(2);
        expect(view(summary).unresolved).toBe(2);
        // A Windows path of the folder.
        back = false;
        watch.fire('C:\\ws\\src');
        await settle();
        expect(check.calls).toHaveLength(3);
        expect(view(summary).unresolved).toBe(1);
      });

      it.each([false, true])(
        'N6 (review 1 of #344): a storm of 1,000 writes to the checked file itself, the lines back after the last one: %s; the result is right once it settles, and the reads stay within the cap',
        async (backAtEnd) => {
          let back = false;
          const env = await shared(1, (_one, path) => path === 'a.ts' && !back);
          const { store, summary, check, watch } = env;
          stage(store);
          await settle();
          expect(view(summary).unresolved).toBe(1);
          for (let i = 0; i < 1_000; i++) {
            back = i === 999 ? backAtEnd : i % 2 === 0;
            watch.fire('/ws/a.ts');
          }
          await settle();
          summary.refreshAll();
          await settle();
          const reads = check.calls.reduce((n, call) => n + call.changes.length, 0);
          expect(reads).toBeGreaterThan(1);
          expect(reads).toBeLessThanOrEqual(MAX_REVERT_CHECKS);
          expect(view(summary).unresolved).toBe(backAtEnd ? 2 : 1);
          expect(watch.listeners.size).toBe(1);
        },
      );

      it('N6 (review 1 of #344): disposed while a check reads: the watch ends, and the read that ends later starts none', async () => {
        let release: (() => void) | undefined;
        const env = setup({
          outOfFile: (_rootID, _rootKey, changes) =>
            new Promise((resolve) => {
              release = () => {
                resolve(changes.map(() => true));
              };
            }),
        });
        const { store, review, summary, watch } = env;
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts', 'c.ts'])]);
        review.set('ses_a', 'msg_u1', [change('a.ts'), change('c.ts')]);
        subagent(store, 'ses_c00', [indexed('msg_c00', 101, ['a.ts', 'b0.ts'])]);
        review.set('ses_c00', 'msg_c00', [change('a.ts'), change('b0.ts')]);
        summary.ended('ses_a', 100);
        await settle();
        stage(store);
        await settle();
        expect(release).toBeDefined();
        expect(watch.started).toBe(1);
        expect(watch.listeners.size).toBe(1);
        summary.dispose();
        expect(watch.listeners.size).toBe(0);
        release?.();
        await settle();
        expect(watch.listeners.size).toBe(0);
        expect(watch.started).toBe(1);
        // A file event after the dispose does nothing either.
        watch.fire('/ws/a.ts');
        await settle();
        expect(watch.started).toBe(1);
      });

      describe('review 2 of #344: re-keys across windows, the root folder, case', () => {
        const range = (from: string, to?: string) =>
          to === undefined ? from : `${from}${RANGE}${to}`;
        const turn = (id: string, at: number, files: string[], gap = false) =>
          indexed(id, at, files, gap ? { gapAfter: true } : {});
        /** The root changed c.ts; `ses_c00` has three user turns (a.ts, b.ts, d.ts); `more` other subagents. */
        const threeTurns = (more = 0) => {
          const env = setup();
          const { store, review } = env;
          store.turns.set('ses_a', [indexed('msg_u1', 100, ['c.ts'])]);
          review.set('ses_a', 'msg_u1', [change('c.ts')]);
          subagent(store, 'ses_c00', [
            turn('msg_c00', 101, ['a.ts']),
            turn('msg_c01', 102, ['b.ts']),
            turn('msg_c02', 103, ['d.ts']),
          ]);
          // Its messages: a range whose last turn is gone stays open while its first ones are left (M3).
          store.history.set('ses_c00', [
            user('msg_c00', 101),
            user('msg_c01', 102),
            user('msg_c02', 103),
          ]);
          review.set('ses_c00', range('msg_c00', 'msg_c02'), [
            change('a.ts'),
            change('b.ts'),
            change('d.ts'),
          ]);
          for (let i = 1; i <= more; i++) {
            const at = id(i);
            subagent(store, `ses_d${at}`, [turn(`msg_d${at}`, 110 + i, [`e${at}.ts`])]);
            review.set(`ses_d${at}`, `msg_d${at}`, [change(`e${at}.ts`)]);
          }
          return env;
        };
        /** The commit of the root's revert, heard by the windows in this order (each settled). */
        const commitIn = async (env: ReturnType<typeof setup>, windows: FakeStore[]) => {
          env.store.records.set('ses_a', unstaged(env.store));
          env.store.turns.set('ses_a', []);
          env.review.cached.delete('msg_u1');
          for (const one of windows) {
            one.emit(['ses_a'], [{ sessionID: 'ses_a', to: 'msg_u1' }]);
            await settle();
          }
        };
        /** A commit in `ses_c00`'s own chat to `to`, heard by these windows. */
        const ownCommit = async (windows: FakeStore[], to: string) => {
          for (const one of windows) {
            // Its messages from `to` on are gone.
            one.history.set(
              'ses_c00',
              one.messages('ses_c00').filter((message) => message.id < to),
            );
            one.emit(['ses_c00'], [{ sessionID: 'ses_c00', to }]);
          }
          await settle();
        };

        it.each(['A first', 'B first'] as const)(
          'R2-N1: two committed reverts in the subagent’s chat, the first keyed again by A (B’s index has a gap), the second only by B (A’s has one by then); the root’s commit heard %s: the record keeps B’s range, and both windows resolve it there',
          async (order) => {
            const env = threeTurns();
            const { store, review, summary } = env;
            let bTurns: IndexedTurn[] | undefined;
            const { other, window: b } = secondWindow(env, {
              turns: (one) => (one === 'ses_c00' ? bTurns : undefined),
            });
            try {
              summary.ended('ses_a', 100);
              b.ended('ses_a', 100);
              await settle();
              stage(store);
              other.emit(['ses_a']);
              await settle();
              // The first commit, to msg_c02: A proves it, B's index has a gap.
              store.turns.set('ses_c00', [
                turn('msg_c00', 101, ['a.ts']),
                turn('msg_c01', 102, []),
              ]);
              bTurns = [turn('msg_c00', 101, ['a.ts'], true), turn('msg_c01', 102, [])];
              review.set('ses_c00', range('msg_c00', 'msg_c02'), [], 'unavailable');
              await ownCommit([store, other], 'msg_c02');
              expect(tasks(store).msg_u1?.subagents).toEqual([
                { session: 'ses_c00', from: 'msg_c00', to: 'msg_c01' },
              ]);
              // The second, to msg_c01: only B proves it.
              store.turns.set('ses_c00', [turn('msg_c00', 101, ['a.ts'], true)]);
              bTurns = [turn('msg_c00', 101, ['a.ts'])];
              review.set('ses_c00', range('msg_c00', 'msg_c01'), [], 'unavailable');
              await ownCommit([store, other], 'msg_c01');
              const keyed = [{ session: 'ses_c00', from: 'msg_c00' }];
              expect(tasks(store).msg_u1?.subagents).toEqual(keyed);
              await commitIn(env, order === 'A first' ? [store, other] : [other, store]);
              expect(tasks(store).msg_u1?.subagents).toEqual(keyed);
              expect(tasks(store).msg_u1?.dropped).toBe(true);
              review.set('ses_c00', 'msg_c00', [change('a.ts')]);
              await accept(env, 'ses_c00', 'msg_c00', ['a.ts']);
              review.emit('ses_c00', 'msg_c00');
              await settle();
              summary.refreshAll();
              b.refreshAll();
              await settle();
              expect(flagged(store)).toBe(false);
              expect(other.hasFlag('ses_a', 'review')).toBe(false);
              expect(tasks(store).msg_u1?.done).toBe(true);
            } finally {
              b.dispose();
              summary.dispose();
            }
          },
        );

        it('R2-N2 a: A’s task-end write failed and another window’s landed, whose index of the subagent ended at msg_c01: no re-key A can see (its index still has msg_c02), so A keeps its range and still counts d.ts after the commit', async () => {
          const env = threeTurns();
          const { store, review, summary, states } = env;
          const real = states.setTasks.bind(states);
          const write = vi
            .spyOn(states, 'setTasks')
            .mockImplementationOnce(async (session, patches) => {
              const narrowed = new Map(
                [...patches].map(([from, patch]) => [
                  from,
                  patch === null
                    ? null
                    : {
                        ...patch,
                        subagents: (patch.subagents ?? []).map((one) =>
                          one.session === 'ses_c00' ? { ...one, to: 'msg_c01' } : one,
                        ),
                      },
                ]),
              );
              await real(session, narrowed);
              throw new Error('offline');
            });
          summary.ended('ses_a', 100);
          await settle();
          expect(write).toHaveBeenCalled();
          expect(tasks(store).msg_u1?.subagents).toEqual([
            { session: 'ses_c00', from: 'msg_c00', to: 'msg_c01' },
          ]);
          stage(store);
          await settle();
          commit(env);
          await settle();
          review.set('ses_c00', range('msg_c00', 'msg_c01'), [change('a.ts'), change('b.ts')]);
          for (const key of [range('msg_c00', 'msg_c01'), range('msg_c00', 'msg_c02')]) {
            await accept(env, 'ses_c00', key, ['a.ts', 'b.ts']);
            review.emit('ses_c00', key);
          }
          await settle();
          summary.refreshAll();
          await settle();
          // d.ts (msg_c02) is still on disk and still counts here.
          expect(flagged(store)).toBe(true);
          await accept(env, 'ses_c00', range('msg_c00', 'msg_c02'), ['d.ts']);
          review.emit('ses_c00', range('msg_c00', 'msg_c02'));
          await settle();
          expect(flagged(store)).toBe(false);
        });

        it('R2-N2 b: B (a gap in its index) handled the root’s commit before A’s re-key reached the record: B takes A’s range over when it reads the record back, and resolves the source there', async () => {
          const env = threeTurns();
          const { store, review, summary } = env;
          let gap = false;
          const { other, window: b } = secondWindow(env, {
            turns: (one) =>
              gap && one === 'ses_c00'
                ? [turn('msg_c00', 101, ['a.ts'], true), turn('msg_c01', 102, ['b.ts'])]
                : undefined,
          });
          try {
            summary.ended('ses_a', 100);
            b.ended('ses_a', 100);
            await settle();
            stage(store);
            other.emit(['ses_a']);
            await settle();
            store.turns.set('ses_c00', [
              turn('msg_c00', 101, ['a.ts']),
              turn('msg_c01', 102, ['b.ts']),
            ]);
            review.set('ses_c00', range('msg_c00', 'msg_c02'), [], 'unavailable');
            gap = true;
            // B hears the subagent's commit (it cannot key it again) and the root's commit first.
            await ownCommit([other], 'msg_c02');
            await commitIn(env, [other]);
            expect(tasks(store).msg_u1?.subagents).toEqual([
              { session: 'ses_c00', from: 'msg_c00', to: 'msg_c02' },
            ]);
            // Then A: the re-key, then the root's commit.
            await ownCommit([store], 'msg_c02');
            await commitIn(env, [store]);
            const keyed = [{ session: 'ses_c00', from: 'msg_c00', to: 'msg_c01' }];
            expect(tasks(store).msg_u1?.subagents).toEqual(keyed);
            expect(tasks(store).msg_u1?.dropped).toBe(true);
            // B reads the record back: it takes A's range over (no reload needed).
            b.refreshAll();
            await settle();
            expect(b.knows('ses_c00', 'msg_c01')).toBe(true);
            expect(b.knows('ses_c00', 'msg_c02')).toBe(false);
            review.set('ses_c00', range('msg_c00', 'msg_c01'), [change('a.ts'), change('b.ts')]);
            await accept(env, 'ses_c00', range('msg_c00', 'msg_c01'), ['a.ts', 'b.ts']);
            review.emit('ses_c00', range('msg_c00', 'msg_c01'));
            await settle();
            summary.refreshAll();
            b.refreshAll();
            await settle();
            expect(other.hasFlag('ses_a', 'review')).toBe(false);
            expect(flagged(store)).toBe(false);
          } finally {
            b.dispose();
            summary.dispose();
          }
        });

        it.each(['A first', 'B first'] as const)(
          'R2-N4 (M1 with n sources): one keyed again by A only, one another window gave `again` marks in the record, one untouched; the root’s commit heard %s: each is written as the record names it',
          async (order) => {
            const env = threeTurns(2);
            const { store, review, summary, states } = env;
            let gap = false;
            const { other, window: b } = secondWindow(env, {
              turns: (one) =>
                gap && one === 'ses_c00'
                  ? [turn('msg_c00', 101, ['a.ts'], true), turn('msg_c01', 102, ['b.ts'])]
                  : undefined,
            });
            try {
              summary.ended('ses_a', 100);
              b.ended('ses_a', 100);
              await settle();
              const at = tasks(store).msg_u1?.at ?? 0;
              // Another window's task end saw a result turn change e01.ts again (the `again` variant).
              await states.setTasks(
                'ses_a',
                new Map([
                  [
                    'msg_u1',
                    {
                      at,
                      mergeAgain: true as const,
                      subagents: [{ session: 'ses_d01', from: 'msg_d01', again: ['e01.ts'] }],
                    },
                  ],
                ]),
              );
              stage(store);
              other.emit(['ses_a']);
              await settle();
              store.turns.set('ses_c00', [
                turn('msg_c00', 101, ['a.ts']),
                turn('msg_c01', 102, ['b.ts']),
              ]);
              review.set('ses_c00', range('msg_c00', 'msg_c02'), [], 'unavailable');
              gap = true;
              await ownCommit([store, other], 'msg_c02');
              await commitIn(env, order === 'A first' ? [store, other] : [other, store]);
              const list = tasks(store).msg_u1?.subagents ?? [];
              expect(list).toHaveLength(3);
              expect(list).toContainEqual({ session: 'ses_c00', from: 'msg_c00', to: 'msg_c01' });
              expect(list).toContainEqual({
                session: 'ses_d01',
                from: 'msg_d01',
                again: ['e01.ts'],
              });
              expect(list).toContainEqual({ session: 'ses_d02', from: 'msg_d02' });
            } finally {
              b.dispose();
              summary.dispose();
            }
          },
        );

        it('R2-N3: an event of the root session’s folder, or one above it, checks every change of the root again; a sibling folder does not', async () => {
          let back = false;
          const env = await shared(2, (_one, path) => path === 'a.ts' && !back);
          const { store, summary, check, watch } = env;
          const record = store.session('ses_a');
          if (!record) throw new Error('no session');
          store.records.set('ses_a', { ...record, directory: '/ws/proj' });
          stage(store);
          await settle();
          expect(check.calls).toHaveLength(1);
          expect(view(summary).unresolved).toBe(2);
          back = true;
          watch.fire('/ws/proj2');
          watch.fire('/ws/pro');
          await settle();
          expect(check.calls).toHaveLength(1);
          // `git checkout` of the whole folder.
          watch.fire('/ws/proj/');
          await settle();
          expect(check.calls).toHaveLength(2);
          expect(check.calls[1]?.changes).toHaveLength(2);
          expect(view(summary).unresolved).toBe(3);
          back = false;
          watch.fire('/ws');
          await settle();
          expect(check.calls).toHaveLength(3);
          expect(view(summary).unresolved).toBe(2);
        });

        it.each([
          ['darwin', true],
          ['win32', true],
          ['linux', false],
        ] as const)(
          'R2-N3: on %s an event that differs from the checked path only in case checks it again: %s',
          async (platform, again) => {
            const env = await shared(1, () => true, { platform });
            const { store, check, watch } = env;
            stage(store);
            await settle();
            expect(check.calls).toHaveLength(1);
            watch.fire('/WS/A.TS');
            await settle();
            expect(check.calls).toHaveLength(again ? 2 : 1);
          },
        );

        it('R2-N4 (N4 nested): a folder two levels up, the one above the file, and a name that only starts like it', async () => {
          let back = false;
          const check = checker((_one, path) => path === 'src/sub/a.ts' && !back);
          const env = setup({ outOfFile: check.outOfFile });
          const { store, review, summary, watch } = env;
          store.turns.set('ses_a', [indexed('msg_u1', 100, ['src/sub/a.ts'])]);
          review.set('ses_a', 'msg_u1', [change('src/sub/a.ts')]);
          subagent(store, 'ses_c00', [indexed('msg_c00', 101, ['src/sub/a.ts', 'b0.ts'])]);
          review.set('ses_c00', 'msg_c00', [change('src/sub/a.ts'), change('b0.ts')]);
          summary.ended('ses_a', 100);
          await settle();
          stage(store);
          await settle();
          expect(check.calls).toHaveLength(1);
          watch.fire('/ws/src/su');
          await settle();
          expect(check.calls).toHaveLength(1);
          back = true;
          watch.fire('/ws/src');
          await settle();
          expect(check.calls).toHaveLength(2);
          expect(view(summary).unresolved).toBe(2);
          back = false;
          watch.fire('/ws/src/sub');
          await settle();
          expect(check.calls).toHaveLength(3);
          expect(view(summary).unresolved).toBe(1);
        });

        it(`R2-N4 (N4 very large): one folder event over ${String(MAX_REVERT_CHECKS)} checked changes of 50 tasks: all are checked again within the cap, so they stay to review`, async () => {
          const count = 50;
          const files = 20;
          const check = checker(() => true);
          const records = Object.fromEntries(
            Array.from({ length: count }, (_, i) => [
              `msg_u${String(1000 + i)}`,
              {
                at: 100 + i,
                subagents: [{ session: `ses_t${String(i)}`, from: `msg_t${String(i)}` }],
              },
            ]),
          );
          const env = setup({
            metadata: { [REVIEW_KEY]: { turns: {}, tasks: records } },
            outOfFile: check.outOfFile,
          });
          const { store, review, summary, watch } = env;
          for (let i = 0; i < count; i++) {
            const all = paths(files, `src/t${String(i)}_`);
            review.set(
              'ses_a',
              `msg_u${String(1000 + i)}`,
              all.map((path) => change(path)),
            );
            subagent(store, `ses_t${String(i)}`, [indexed(`msg_t${String(i)}`, 100 + i, all)]);
            review.set(
              `ses_t${String(i)}`,
              `msg_t${String(i)}`,
              all.map((path) => change(path)),
            );
          }
          const record = store.session('ses_a');
          store.records.set('ses_a', {
            ...record,
            revert: { messageID: 'msg_u1000' },
          } as SessionRecord);
          store.emit(['ses_a']);
          await settle();
          summary.refreshAll();
          await settle();
          const checked = () => check.calls.reduce((n, call) => n + call.changes.length, 0);
          expect(checked()).toBe(MAX_REVERT_CHECKS);
          expect(flagged(store)).toBe(false);
          watch.fire('/ws/src');
          await settle();
          summary.refreshAll();
          await settle();
          expect(checked()).toBe(MAX_REVERT_CHECKS);
          expect(flagged(store)).toBe(true);
        });
      });
    });

    describe('a revert in the subagent’s own chat cuts its source (R2-M4)', () => {
      const key = (from: string, to?: string) => (to === undefined ? from : `${from}${RANGE}${to}`);
      /**
       * When the root's revert comes, around the commit in the subagent's chat: committed before it
       * (`root first`), staged before it and committed after it (`staged`, review 1 of #338, M1;
       * `own staged`: the subagent's revert is staged in its chat first, review 2 of #338, M1),
       * after it (`after`), or never (`never`).
       */
      type Order = 'root first' | 'staged' | 'own staged' | 'after' | 'never';
      /**
       * A task whose subagent's source is three user turns, then a commit in its chat to `to`.
       * `add` adds more before the task end.
       */
      async function cut(
        turns: IndexedTurn[],
        to: string,
        order: Order = 'root first',
        add?: (env: ReturnType<typeof setup>) => void,
      ) {
        const env = setup();
        const { store, review, summary } = env;
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['c.ts'])]);
        review.set('ses_a', 'msg_u1', [change('c.ts')]);
        subagent(store, 'ses_c00', [
          indexed('msg_c00', 101, ['a.ts']),
          indexed('msg_c01', 102, ['b.ts']),
          indexed('msg_c02', 103, ['d.ts']),
        ]);
        review.set('ses_c00', key('msg_c00', 'msg_c02'), [
          change('a.ts'),
          change('b.ts'),
          change('d.ts'),
        ]);
        add?.(env);
        summary.ended('ses_a', 100);
        await settle();
        if (order === 'root first' || order === 'staged' || order === 'own staged') {
          stage(store);
          await settle();
        }
        if (order === 'own staged') {
          ownRevert(store, { messageID: to });
          await settle();
        }
        if (order === 'root first') {
          commit(env);
          await settle();
          // (Past the first 50 sources, this window holds it, the record does not name it.)
          if (add === undefined) {
            expect(tasks(store).msg_u1?.subagents).toContainEqual({
              session: 'ses_c00',
              from: 'msg_c00',
              to: 'msg_c02',
            });
          }
        }
        // The commit in its own chat: its turns from `to` on go from the index, its range is 404.
        store.turns.set('ses_c00', turns);
        review.set('ses_c00', key('msg_c00', 'msg_c02'), [], 'unavailable');
        const listed = vi.spyOn(review, 'listed');
        if (order === 'own staged') ownRevert(store, undefined, false);
        store.emit(['ses_c00'], [{ sessionID: 'ses_c00', to }]);
        await settle();
        if (order === 'after') {
          stage(store);
          await settle();
        }
        if (order === 'staged' || order === 'own staged' || order === 'after') {
          commit(env);
          await settle();
        }
        return { ...env, listed };
      }

      it.each(['staged', 'own staged', 'after', 'never'] as const)(
        'M1 (review 1 of #338): the root’s revert %s: keyed to the turns left all the same, and resolved by its states there',
        async (order) => {
          const env = await cut(
            [indexed('msg_c00', 101, ['a.ts']), indexed('msg_c01', 102, ['b.ts'])],
            'msg_c02',
            order,
          );
          const { store, review, listed } = env;
          expect(tasks(store).msg_u1?.subagents).toEqual([
            { session: 'ses_c00', from: 'msg_c00', to: 'msg_c01' },
          ]);
          expect(tasks(store).msg_u1?.dropped).toBe(order === 'never' ? undefined : true);
          expect(listed).toHaveBeenCalledWith('ses_c00', key('msg_c00', 'msg_c01'));
          expect(flagged(store)).toBe(true);
          review.set('ses_c00', key('msg_c00', 'msg_c01'), [change('a.ts'), change('b.ts')]);
          await accept(env, 'ses_c00', key('msg_c00', 'msg_c01'), ['a.ts', 'b.ts']);
          review.emit('ses_c00', key('msg_c00', 'msg_c01'));
          await settle();
          if (order === 'never') {
            // The main session's own c.ts is still to review.
            expect(flagged(store)).toBe(true);
            await accept(env, 'ses_a', 'msg_u1', ['c.ts']);
            await settle();
          }
          expect(flagged(store)).toBe(false);
          expect(tasks(store).msg_u1?.done).toBe(true);
        },
      );

      it('a source keyed again, then its session deleted (#336 `reviewedGone` on the new key): resolved there, it goes with its delete; unreviewed, it counts', async () => {
        for (const reviewed of [true, false]) {
          const env = await cut(
            [indexed('msg_c00', 101, ['a.ts']), indexed('msg_c01', 102, ['b.ts'])],
            'msg_c02',
            'root first',
            (one) => {
              subagent(one.store, 'ses_c05', [indexed('msg_c05', 104, ['e.ts'])]);
              one.review.set('ses_c05', 'msg_c05', [change('e.ts')]);
            },
          );
          const { store, review } = env;
          review.set('ses_c00', key('msg_c00', 'msg_c01'), [change('a.ts'), change('b.ts')]);
          if (reviewed) {
            await accept(env, 'ses_c00', key('msg_c00', 'msg_c01'), ['a.ts', 'b.ts']);
            review.emit('ses_c00', key('msg_c00', 'msg_c01'));
            await settle();
          }
          expect(flagged(store)).toBe(true);
          store.records.delete('ses_c00');
          store.turns.delete('ses_c00');
          store.emit(['ses_c00']);
          await settle();
          if (reviewed) {
            expect(tasks(store).msg_u1?.subagents).toEqual([
              { session: 'ses_c05', from: 'msg_c05' },
            ]);
          } else {
            expect(tasks(store).msg_u1?.subagents).toContainEqual({
              session: 'ses_c00',
              from: 'msg_c00',
              to: 'msg_c01',
            });
          }
          await accept(env, 'ses_c05', 'msg_c05', ['e.ts']);
          await settle();
          expect(flagged(store)).toBe(!reviewed);
          env.summary.dispose();
        }
      });

      it.each(['root first', 'staged'] as const)(
        `a source past the first ${String(MAX_TASK_SUBAGENTS)} (this window's only until the commit, which names it, #337), the root's revert %s: keyed again`,
        async (order) => {
          const env = await cut(
            [indexed('msg_c00', 101, ['a.ts']), indexed('msg_c01', 102, ['b.ts'])],
            'msg_c02',
            order,
            (one) => {
              // They start with ses_c00 and sort before it: ses_c00 is the one past the cap.
              for (let i = 1; i <= MAX_TASK_SUBAGENTS; i++) {
                const at = String(i).padStart(3, '0');
                subagent(one.store, `ses_b${at}`, [indexed(`msg_b${at}`, 101, [`b${at}.ts`])]);
                one.review.set(`ses_b${at}`, `msg_b${at}`, [change(`b${at}.ts`)]);
              }
            },
          );
          const { store, review, summary } = env;
          // #337 (N6): the `dropped` record names it, on its new key.
          expect(tasks(store).msg_u1?.subagents).toHaveLength(MAX_TASK_SUBAGENTS + 1);
          expect(tasks(store).msg_u1?.subagents).toContainEqual({
            session: 'ses_c00',
            from: 'msg_c00',
            to: 'msg_c01',
          });
          expect(summary.knows('ses_c00', 'msg_c01')).toBe(true);
          review.set('ses_c00', key('msg_c00', 'msg_c01'), [change('a.ts'), change('b.ts')]);
          for (let i = 1; i <= MAX_TASK_SUBAGENTS; i++) {
            const at = String(i).padStart(3, '0');
            await accept(env, `ses_b${at}`, `msg_b${at}`, [`b${at}.ts`]);
          }
          await settle();
          expect(flagged(store)).toBe(true);
          await accept(env, 'ses_c00', key('msg_c00', 'msg_c01'), ['a.ts', 'b.ts']);
          review.emit('ses_c00', key('msg_c00', 'msg_c01'));
          await settle();
          expect(flagged(store)).toBe(false);
        },
      );

      it('1 turn cut (n = 3, to the last one): keyed to the first two, read, and resolved by its states there', async () => {
        const env = await cut(
          [indexed('msg_c00', 101, ['a.ts']), indexed('msg_c01', 102, ['b.ts'])],
          'msg_c02',
        );
        const { store, review, listed } = env;
        expect(tasks(store).msg_u1?.subagents).toEqual([
          { session: 'ses_c00', from: 'msg_c00', to: 'msg_c01' },
        ]);
        expect(listed).toHaveBeenCalledWith('ses_c00', key('msg_c00', 'msg_c01'));
        expect(env.summary.knows('ses_c00', 'msg_c01')).toBe(true);
        expect(flagged(store)).toBe(true);
        review.set('ses_c00', key('msg_c00', 'msg_c01'), [change('a.ts'), change('b.ts')]);
        await accept(env, 'ses_c00', key('msg_c00', 'msg_c01'), ['a.ts']);
        review.emit('ses_c00', key('msg_c00', 'msg_c01'));
        await settle();
        expect(flagged(store)).toBe(true);
        await accept(env, 'ses_c00', key('msg_c00', 'msg_c01'), ['b.ts']);
        review.emit('ses_c00', key('msg_c00', 'msg_c01'));
        await settle();
        expect(flagged(store)).toBe(false);
        expect(tasks(store).msg_u1).toMatchObject({ done: true, dropped: true });
      });

      it('2 turns cut (to the second one): keyed to the first turn alone, and resolved by its states there', async () => {
        const env = await cut([indexed('msg_c00', 101, ['a.ts'])], 'msg_c01');
        const { store, review } = env;
        expect(tasks(store).msg_u1?.subagents).toEqual([{ session: 'ses_c00', from: 'msg_c00' }]);
        review.set('ses_c00', 'msg_c00', [change('a.ts')]);
        await accept(env, 'ses_c00', 'msg_c00', ['a.ts']);
        review.emit('ses_c00', 'msg_c00');
        await settle();
        expect(flagged(store)).toBe(false);
      });

      it('not keyed again where the index cannot prove the turns left: a gap, an unnamed turn, a result turn after the last user turn, `from` not in the index; it stays open (over-mark)', async () => {
        const cases: IndexedTurn[][] = [
          [indexed('msg_c00', 101, ['a.ts'], { gapAfter: true }), indexed('msg_c01', 102)],
          [indexed('msg_c00', 101, ['a.ts']), indexed(UNKNOWN_TURN, 102)],
          [indexed('msg_c00', 101, ['a.ts']), indexed('msg_c01', 102, [], { synthetic: true })],
          [indexed('msg_c01', 102, ['b.ts'])],
        ];
        for (const turns of cases) {
          const env = await cut(turns, 'msg_c02');
          expect(tasks(env.store).msg_u1?.subagents).toEqual([
            { session: 'ses_c00', from: 'msg_c00', to: 'msg_c02' },
          ]);
          expect(flagged(env.store)).toBe(true);
          env.summary.dispose();
        }
      });

      it('a boundary at its first turn takes them all: not keyed again (resolved once its turns are gone, M3)', async () => {
        const env = await cut([], 'msg_c00');
        expect(tasks(env.store).msg_u1?.subagents).toEqual([
          { session: 'ses_c00', from: 'msg_c00', to: 'msg_c02' },
        ]);
        expect(env.listed).not.toHaveBeenCalled();
      });
    });
  });
});

describe('the leftovers of the task result reviews (#334, SPEC-CHG-10)', () => {
  const view = (summary: TaskResults) =>
    summary.view('ses_a', { task: { from: 'msg_u1', at: 1 }, key: 'msg_u1' });
  const childTasks = (store: FakeStore) =>
    (tasks(store).msg_u1 as { subagents?: unknown[] } | undefined)?.subagents;
  const seen = (
    store: FakeStore,
    id: string,
    turns: IndexedTurn[],
    extra: Partial<SessionRecord> = {},
  ) => {
    store.add(id, { parentID: 'ses_a', agent: 'explore', ...extra });
    store.turns.set(id, turns);
    store.emit([id]);
  };
  const gone = (store: FakeStore, ...ids: string[]) => {
    for (const id of ids) {
      store.records.delete(id);
      store.turns.delete(id);
      store.emit([id]);
    }
  };
  const accept = (env: ReturnType<typeof setup>, session: string, turn: string, files: string[]) =>
    env.states.set(session, turn, 1, new Map(files.map((path) => [path, 'accepted' as const])));
  /** The `subagent` call that started `child`: its result keeps `metadata.sessionID` (P6). */
  const call = (child: string, agent = 'general'): ToolPart => ({
    kind: 'tool',
    id: `call_${child}`,
    name: 'subagent',
    status: 'completed',
    state: 'done',
    input: { agent, description: 'look', prompt: 'look' },
    metadata: { sessionID: child },
    time: {},
  });
  /** An assistant message of the root with `parts`. */
  const step = (id: string, at: number, parts: ToolPart[] = []): Message => ({
    kind: 'assistant',
    id,
    parts,
    time: { created: at },
    complete: true,
    incomplete: false,
  });
  /** The end-of-turn marker of the history (`idle`), and a subagent's result (`synthetic`). */
  const idle = (id: string, at: number): Message => ({
    kind: 'other',
    id,
    type: 'idle',
    time: { created: at },
    raw: {},
  });
  const synthetic = (id: string, at: number): Message => ({
    kind: 'other',
    id,
    type: 'synthetic',
    time: { created: at },
    raw: {},
  });
  const user = (id: string, at: number): Message => ({
    kind: 'user',
    id,
    text: id,
    time: { created: at },
  });
  /**
   * The root's task: `msg_u1` changed `a.ts`; its step `msg_v1` holds a call of each of
   * `children`. The index holds only a later step (`msg_w9`) of the turn, as after a reload: a
   * call's step ends as the subagent starts, so the window that saw it is gone (review 1 of #340,
   * B1). `open`: its chat editor is open (the store holds its messages).
   */
  const rootTask = (env: ReturnType<typeof setup>, children: string[], open = true) => {
    env.store.turns.set('ses_a', [
      indexed('msg_u1', 100, ['a.ts'], { steps: new Set(['msg_w9']) }),
    ]);
    if (open) {
      env.store.history.set('ses_a', [
        user('msg_u1', 100),
        step(
          'msg_v1',
          100,
          children.map((child) => call(child)),
        ),
        step('msg_w9', 101),
      ]);
    }
    env.review.set('ses_a', 'msg_u1', [change('a.ts')]);
  };
  const ids = (count: number, prefix = 'ses_d') =>
    Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(4, '0')}`);

  describe('the backstop of a task end for subagents deleted before it (review 1 of #323, N6 and N1)', () => {
    it('0, 1 and 5 calls whose sessions this window never saw (a reload before the task end): deleted sources whose files are not known, one file each, open until Accept all', async () => {
      for (const count of [0, 1, 5]) {
        const env = setup();
        const { store, summary } = env;
        const children = ids(count);
        rootTask(env, children);
        expect(summary.ended('ses_a', 100)).toBe(true);
        await settle();
        expect(childTasks(store) ?? []).toEqual(
          children.map((session) => ({ session, from: 'msg_v1' })),
        );
        const result = view(summary);
        expect(result.subagents ?? []).toEqual(
          children.map((id) => ({ id, name: 'general', files: 0, deleted: true })),
        );
        expect(result.moreChanges ?? 0).toBe(count);
        expect(result.unresolved).toBe(1 + count);
        // The main session's change accepted: still waiting while any of them is open.
        await accept(env, 'ses_a', 'msg_u1', ['a.ts']);
        await settle();
        expect(view(summary).unresolved, String(count)).toBe(count);
        expect(flagged(store), String(count)).toBe(count > 0);
        await summary.acceptAll('ses_a', 'msg_u1');
        await settle();
        expect(view(summary).unresolved).toBe(0);
        expect(flagged(store)).toBe(false);
        results?.dispose();
      }
    });

    it('a reload between the delete and the task end: what the first window kept is lost, the second counts the call', async () => {
      const first = setup();
      seen(first.store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
      gone(first.store, 'ses_c1');
      expect(first.summary.keptDeleted().kept).toBe(1);
      first.summary.dispose();
      const second = setup();
      rootTask(second, ['ses_c1']);
      expect(second.summary.ended('ses_a', 100)).toBe(true);
      await settle();
      expect(view(second.summary).subagents).toEqual([
        { id: 'ses_c1', name: 'general', files: 0, deleted: true },
      ]);
      expect(view(second.summary).unresolved).toBe(2);
    });

    it('calls of subagents this window saw are not counted again: kept after the delete, let go after it (no file), and live ones', async () => {
      const env = setup();
      const { store, review, summary } = env;
      seen(store, 'ses_k1', [indexed('msg_k1', 101, ['k.ts'])]);
      seen(store, 'ses_e1', [indexed('msg_e1', 102)]);
      seen(store, 'ses_l1', [indexed('msg_l1', 103, ['l.ts'])]);
      review.set('ses_l1', 'msg_l1', [change('l.ts')]);
      gone(store, 'ses_k1', 'ses_e1');
      rootTask(env, ['ses_k1', 'ses_e1', 'ses_l1', 'ses_k1']);
      expect(summary.ended('ses_a', 100)).toBe(true);
      await settle();
      expect(childTasks(store)).toEqual([
        { session: 'ses_k1', from: 'msg_k1' },
        { session: 'ses_l1', from: 'msg_l1' },
      ]);
      const result = view(summary);
      expect(result.subagents).toEqual([
        { id: 'ses_k1', name: 'explore', files: 1, deleted: true },
        { id: 'ses_l1', name: 'explore', files: 1 },
      ]);
      expect(result.moreChanges ?? 0).toBe(0);
      expect(result.unresolved).toBe(3);
    });

    it("the limit: the root's chat editor closed (the store holds none of its messages): not counted", async () => {
      const env = setup();
      rootTask(env, ['ses_d1'], false);
      env.summary.ended('ses_a', 100);
      await settle();
      expect(childTasks(env.store)).toBeUndefined();
      expect(view(env.summary).unresolved).toBe(1);
    });

    it('B1 (review 1 of #340): the calls of the task by message ID, from its first user turn up to the next user turn: not of an earlier task, nor of a later one; a message steered into the task’s turn starts none (M1 of review 2)', async () => {
      const env = setup();
      const { store, review, summary } = env;
      store.turns.set('ses_a', [
        indexed('msg_u0', 50),
        indexed('msg_u1', 5000, ['a.ts'], { steps: new Set(['msg_w9']) }),
      ]);
      store.history.set('ses_a', [
        user('msg_u0', 50),
        step('msg_t1', 50, [call('ses_d0')]),
        idle('msg_t9', 60),
        user('msg_u1', 5000),
        step('msg_v1', 5000, [call('ses_d1')]),
        // "Send queue now": a user message steered into the running turn.
        user('msg_u2', 5050),
        step('msg_v2', 5060, [call('ses_d4')]),
        // A subagent's result after the last user turn: still the task's.
        synthetic('msg_w0', 5090),
        step('msg_w1', 5100, [call('ses_d2')]),
        step('msg_w9', 5200),
        idle('msg_w99', 5300),
        // The next task.
        user('msg_x1', 6000),
        step('msg_x2', 6000, [call('ses_d3')]),
        user('msg_x3', 6100),
        step('msg_x4', 6100, [call('ses_d5')]),
      ]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      expect(summary.ended('ses_a', 5000)).toBe(true);
      await settle();
      expect(childTasks(store)).toEqual([
        { session: 'ses_d1', from: 'msg_v1' },
        { session: 'ses_d4', from: 'msg_v2' },
        { session: 'ses_d2', from: 'msg_w1' },
      ]);
    });

    it('B1 (Nit 3 of review 2 of #340): a named task with no message in its range (0): none counted; the calls around it are not the task’s', async () => {
      const env = setup();
      const { store, review, summary } = env;
      store.turns.set('ses_a', [indexed('msg_u1', 5000, ['a.ts'])]);
      store.history.set('ses_a', [
        user('msg_u0', 50),
        step('msg_t1', 50, [call('ses_d0')]),
        idle('msg_t9', 60),
        user('msg_u1', 5000),
        idle('msg_u9', 5100),
        user('msg_x1', 6000),
        step('msg_x2', 6000, [call('ses_d3')]),
      ]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      expect(summary.ended('ses_a', 5000)).toBe(true);
      await settle();
      expect(childTasks(store)).toBeUndefined();
      expect(view(summary).unresolved).toBe(1);
    });

    it('B1 (Nit 3 of review 2 of #340): a history of 10,000 messages, the task in its middle with calls on both sides: only the task’s are counted', async () => {
      const env = setup();
      const { store, review, summary } = env;
      const id = (i: number) => `msg_${String(i).padStart(6, '0')}`;
      const history: Message[] = [];
      const inTask: string[] = [];
      for (let i = 0; i < 10_000; i++) {
        const turn = Math.floor(i / 100);
        if (i % 100 === 0) history.push(user(id(i), i));
        else if (i % 100 === 99) history.push(idle(id(i), i));
        else if (i % 10 === 5) {
          const child = `ses_d${String(i).padStart(6, '0')}`;
          history.push(step(id(i), i, [call(child)]));
          if (turn === 50) inTask.push(child);
        } else history.push(step(id(i), i));
      }
      store.turns.set('ses_a', [indexed(id(5000), 5000, ['a.ts'])]);
      store.history.set('ses_a', history);
      review.set('ses_a', id(5000), [change('a.ts')]);
      expect(summary.ended('ses_a', 5000)).toBe(true);
      await settle();
      const recorded = (
        reviewOf(store.metadata('ses_a')).tasks[id(5000)] as { subagents?: { session: string }[] }
      ).subagents;
      expect(recorded?.map((one) => one.session)).toEqual(inTask);
      expect(inTask).toHaveLength(10);
    });

    it('B1: a task end that waits for the names of its turns (none in the index holds the call): the record, once they have names, counts the call', async () => {
      const env = setup();
      const { store, review, summary } = env;
      store.turns.set('ses_a', [
        indexed(UNKNOWN_TURN, 100, ['a.ts'], { steps: new Set(['msg_w9']) }),
      ]);
      store.history.set('ses_a', [
        user('msg_u1', 100),
        step('msg_v1', 100, [call('ses_d1')]),
        step('msg_w9', 101),
      ]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      expect(summary.ended('ses_a', 100)).toBe(true);
      await settle();
      expect(childTasks(store)).toBeUndefined();
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'], { steps: new Set(['msg_w9']) })]);
      store.emit(['ses_a']);
      await settle();
      expect(childTasks(store)).toEqual([{ session: 'ses_d1', from: 'msg_v1' }]);
      expect(view(summary).unresolved).toBe(2);
    });

    it('Nit 4 (review 1 of #340): the name of the call’s agent is kept raw, as every source’s', async () => {
      const env = setup();
      const name = `ex\u202eplore${'x'.repeat(300)}`;
      rootTask(env, []);
      env.store.history.set('ses_a', [
        user('msg_u1', 100),
        step('msg_v1', 100, [call('ses_d1', name)]),
      ]);
      env.summary.ended('ses_a', 100);
      await settle();
      expect(view(env.summary).subagents).toEqual([
        { id: 'ses_d1', name, files: 0, deleted: true },
      ]);
    });

    it(`1,000 calls: ${String(MAX_TASK_SUBAGENTS)} sources, the rest one file each in "N more subagents", open until Accept all`, async () => {
      const env = setup();
      const { store, summary } = env;
      const children = ids(1000);
      rootTask(env, children);
      expect(summary.ended('ses_a', 100)).toBe(true);
      await settle();
      expect(childTasks(store)).toHaveLength(MAX_TASK_SUBAGENTS);
      const result = view(summary);
      expect(result.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
      expect(result.unresolved).toBe(1 + 1000);
      await summary.acceptAll('ses_a', 'msg_u1');
      await settle();
      expect(view(summary).unresolved).toBe(0);
      expect(flagged(store)).toBe(false);
    });

    it('N1: a kept subagent gone in the change that also brought a step no kept turn holds counts one file more, also of a file a kept turn names (Nit 1 of review 1 of #340); a step of a kept turn, one without files, or of another session, does not', async () => {
      for (const [stepID, files, session, more] of [
        ['msg_cs2', ['unseen.ts'], 'ses_c1', 1],
        ['msg_cs2', ['c.ts'], 'ses_c1', 1],
        ['msg_cs1', ['c.ts', 'd.ts'], 'ses_c1', 0],
        ['msg_cs2', [], 'ses_c1', 0],
        ['msg_cs2', ['unseen.ts'], 'ses_x1', 0],
      ] as const) {
        const env = setup();
        const { store, summary } = env;
        seen(store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'], { steps: new Set(['msg_cs1']) })]);
        store.records.delete('ses_c1');
        store.turns.delete('ses_c1');
        store.emit(['ses_c1'], [], [], [{ sessionID: session, stepID, files: [...files] }]);
        rootTask(env, ['ses_c1']);
        summary.ended('ses_a', 100);
        await settle();
        const result = view(summary);
        const label = `${stepID} ${files.join(',')} ${session}`;
        expect(
          result.unlisted?.map((row) => row.path),
          label,
        ).toEqual(['c.ts']);
        expect(result.moreChanges ?? 0, label).toBe(more);
        expect(result.unresolved, label).toBe(2 + more);
        results?.dispose();
      }
    });
  });

  it('a live subagent whose parent was deleted first, after a reload: still the source the record names (review 1 of #336)', async () => {
    const first = setup();
    seen(first.store, 'ses_c1', [indexed('msg_c1', 105, ['c.ts'])]);
    seen(first.store, 'ses_g1', [indexed('msg_g1', 106, ['g.ts'])], { parentID: 'ses_c1' });
    gone(first.store, 'ses_c1');
    first.store.turns.set('ses_a', [indexed('msg_u1', 100)]);
    first.review.set('ses_a', 'msg_u1', []);
    first.review.set('ses_g1', 'msg_g1', [change('g.ts')]);
    first.summary.ended('ses_a', 100);
    await settle();
    expect(childTasks(first.store)).toEqual([
      { session: 'ses_c1', from: 'msg_c1' },
      { session: 'ses_g1', from: 'msg_g1' },
    ]);
    const metadata = first.store.metadata('ses_a');
    first.summary.dispose();
    const env = setup({ metadata });
    const { store, review, summary, accepted } = env;
    store.add('ses_g1', { parentID: 'ses_c1', agent: 'explore' });
    store.turns.set('ses_g1', [indexed('msg_g1', 106, ['g.ts'])]);
    review.set('ses_a', 'msg_u1', []);
    review.set('ses_g1', 'msg_g1', [change('g.ts')]);
    store.emit(['ses_g1']);
    await settle();
    const result = view(summary);
    expect(result.subagents).toEqual([
      { id: 'ses_c1', files: 0, deleted: true },
      { id: 'ses_g1', name: 'explore', files: 1 },
    ]);
    expect(result.unresolved).toBe(2);
    expect(summary.sourceOf('ses_a', 'msg_u1', 'ses_g1')).toBeDefined();
    expect(flagged(store)).toBe(true);
    await summary.acceptAll('ses_a', 'msg_u1');
    expect(accepted.at(-1)).toEqual([{ session: 'ses_g1', turn: 'msg_g1', path: 'g.ts' }]);
    await settle();
    expect(view(summary).unresolved).toBe(0);
    expect(flagged(store)).toBe(false);
  });

  describe('the backstop reads what it missed (#341: grandchildren, steps past the cap, partly loaded history, a closed chat, past the session list)', () => {
    /** OpenCode's histories by session (#341): pages of `size` messages, the latest first. */
    const histories = (bySession: Record<string, Message[]>, size = 50) => {
      const reads: { session: string; cursor?: string }[] = [];
      const history = (sessionID: string, cursor?: string): Promise<HistoryPage | undefined> => {
        reads.push({ session: sessionID, ...(cursor === undefined ? {} : { cursor }) });
        const all = bySession[sessionID] ?? [];
        const page = cursor === undefined ? 0 : Number(cursor);
        const end = all.length - page * size;
        const messages = all.slice(Math.max(0, end - size), Math.max(0, end));
        return Promise.resolve(
          end - size > 0 ? { messages, older: String(page + 1) } : { messages },
        );
      };
      return { history, reads };
    };
    const settleLong = async () => {
      for (let i = 0; i < 400; i++) await Promise.resolve();
    };
    /** A resync (`reset`): this window may have missed what came and went meanwhile. */
    const resync = (store: FakeStore) => {
      const change = {
        kinds: new Set(['sessions']),
        sessionIDs: new Set<string>(),
        reset: true,
        withdrawn: { permissions: [], forms: [] },
        settled: [],
        settledForms: [],
        filesystem: [],
        committed: [],
        stepped: [],
      } as unknown as StoreChange;
      for (const listener of [...store.listeners]) listener(change);
    };
    const childMessages = (id: string, children: string[]) => [
      user(`msg_${id}a`, 101),
      step(
        `msg_${id}b`,
        102,
        children.map((child) => call(child)),
      ),
    ];

    it('a deleted grandchild (depth 2): 0, 1 and 3 called by a live subagent, read from OpenCode, are deleted sources, one file each, until Accept all', async () => {
      for (const count of [0, 1, 3]) {
        const grandchildren = ids(count, 'ses_g');
        const { history, reads } = histories({ ses_c1: childMessages('c1', grandchildren) });
        const env = setup({ history });
        const { store, summary } = env;
        store.add('ses_c1', { parentID: 'ses_a', agent: 'explore' });
        rootTask(env, ['ses_c1']);
        expect(summary.ended('ses_a', 100)).toBe(true);
        await settleLong();
        // The root's history too: no record before, so from its start (B1 of review 1 of #346).
        expect(reads.map((read) => read.session)).toEqual(['ses_a', 'ses_c1']);
        expect(childTasks(store) ?? [], String(count)).toEqual(
          grandchildren.map((session) => ({ session, from: 'msg_c1b' })),
        );
        expect(view(summary).unresolved, String(count)).toBe(1 + count);
        await summary.acceptAll('ses_a', 'msg_u1');
        await settleLong();
        expect(view(summary).unresolved).toBe(0);
        expect(flagged(store)).toBe(false);
        results?.dispose();
      }
    });

    it(`the depth cap: a call of a subagent at depth ${String(MAX_CALL_DEPTH)} is read; a subagent deeper than that is not, and counts one file`, async () => {
      for (const deeper of [false, true]) {
        const chain = Array.from(
          { length: MAX_CALL_DEPTH + (deeper ? 1 : 0) },
          (_, i) => `ses_l${String(i + 1).padStart(2, '0')}`,
        );
        const last = `ses_l${String(MAX_CALL_DEPTH).padStart(2, '0')}`;
        const { history } = histories({
          [last]: childMessages('l', ['ses_g1']),
          [`ses_l${String(MAX_CALL_DEPTH + 1)}`]: childMessages('m', ['ses_g2']),
        });
        const env = setup({ history });
        const { store, summary } = env;
        chain.forEach((id, i) =>
          store.add(id, { parentID: i === 0 ? 'ses_a' : chain[i - 1], agent: 'explore' }),
        );
        rootTask(env, []);
        summary.ended('ses_a', 100);
        await settleLong();
        expect(childTasks(store), String(deeper)).toEqual([{ session: 'ses_g1', from: 'msg_lb' }]);
        expect(view(summary).moreChanges ?? 0, String(deeper)).toBe(1 + (deeper ? 1 : 0));
        expect(view(summary).unresolved, String(deeper)).toBe(2 + (deeper ? 1 : 0));
        results?.dispose();
      }
    });

    it('a task that started after this window and saw no resync reads nothing: this window saw every subagent come and go', async () => {
      const { history, reads } = histories({ ses_c1: childMessages('c1', ['ses_g1']) });
      const env = setup({ history });
      const { store, summary } = env;
      store.add('ses_c1', { parentID: 'ses_a', agent: 'explore' });
      rootTask(env, ['ses_c1']);
      store.turns.set('ses_a', [
        indexed('msg_u1', 2_000_000, ['a.ts'], { steps: new Set(['msg_w9']) }),
      ]);
      env.tick(1_000_500);
      expect(summary.ended('ses_a', 2_000_000)).toBe(true);
      await settleLong();
      expect(reads).toEqual([]);
      expect(childTasks(store)).toBeUndefined();
      expect(view(summary).unresolved).toBe(1);
    });

    it('a resync during the task, the index holding only its later user turn (as after a reload): the calls from the first user turn after the previous task, not those of the previous task', async () => {
      const env = setup({ history: histories({}).history });
      const { store, review, summary } = env;
      store.turns.set('ses_a', [indexed('msg_100', 2_000_000, ['a.ts'])]);
      review.set('ses_a', 'msg_100', [change('a.ts')]);
      env.tick(1_000_500);
      summary.ended('ses_a', 2_000_000);
      await settleLong();
      store.history.set('ses_a', [
        user('msg_100', 2_000_000),
        step('msg_101', 2_000_001, [call('ses_d0')]),
        idle('msg_102', 2_000_002),
        user('msg_200', 2_010_000),
        step('msg_201', 2_010_001, [call('ses_d1')]),
        idle('msg_202', 2_010_002),
        user('msg_300', 2_020_000),
        step('msg_301', 2_020_001),
      ]);
      store.turns.set('ses_a', [
        indexed('msg_100', 2_000_000, ['a.ts'], { gapAfter: true }),
        indexed('msg_300', 2_020_000, ['b.ts'], { gapAfter: true }),
      ]);
      review.set('ses_a', 'msg_300', [change('b.ts')]);
      // The resync (review 1 of #355, M2: after the previous task's record, which then bounds the read).
      env.tick(15_000);
      resync(store);
      env.tick(15_000);
      summary.ended('ses_a', 2_010_000);
      await settleLong();
      expect((tasks(store).msg_300 as { subagents?: unknown[] } | undefined)?.subagents).toEqual([
        { session: 'ses_d1', from: 'msg_201' },
      ]);
    });

    it('a closed chat, and a history loaded in part: the root’s messages are read from OpenCode, 1 and 3 pages; past the page cap, one file', async () => {
      for (const [count, found] of [
        [40, true],
        [140, true],
        [MAX_CALL_PAGES * 50 + 10, false],
      ] as const) {
        const messages = [
          user('msg_u1', 100),
          step('msg_v0000', 100, [call('ses_d1')]),
          ...Array.from({ length: count }, (_, i) =>
            step(`msg_v${String(i + 1).padStart(4, '0')}`, 101),
          ),
        ];
        const { history, reads } = histories({ ses_a: messages });
        const env = setup({ history });
        const { store, summary } = env;
        rootTask(env, [], count !== 40);
        // Loaded in part: the latest page in the store, an older one not.
        if (count !== 40) {
          store.history.set('ses_a', messages.slice(-50));
          store.older.set('ses_a', '1');
        }
        summary.ended('ses_a', 100);
        await settleLong();
        const label = String(count);
        expect(reads.length, label).toBe(Math.min(MAX_CALL_PAGES, Math.ceil(messages.length / 50)));
        expect(childTasks(store), label).toEqual(
          found ? [{ session: 'ses_d1', from: 'msg_v0000' }] : undefined,
        );
        expect(view(summary).moreChanges ?? 0, label).toBe(1);
        expect(view(summary).unresolved, label).toBe(2);
        results?.dispose();
      }
    });

    it('steps past the cap: a turn at 1,000 steps (more are not indexed) waits, one file, until the record reads by ID; 999 do not', () => {
      for (const [count, waits] of [
        [999, false],
        [1000, true],
      ] as const) {
        const env = setup();
        const stepIDs = Array.from(
          { length: count },
          (_, i) => `msg_s${String(i).padStart(4, '0')}`,
        );
        env.store.turns.set('ses_a', [indexed(UNKNOWN_TURN, 100, [], { steps: new Set(stepIDs) })]);
        env.store.history.set('ses_a', [user('msg_u1', 100)]);
        expect(env.summary.ended('ses_a', 100), String(count)).toBe(waits);
        results?.dispose();
      }
    });

    it(`past the session list (${String(MAX_SESSIONS)} sessions): a child OpenCode still has is no deleted source, but one file of "N more subagents"; a deleted one stays one`, async () => {
      for (const exists of [true, false, undefined]) {
        const looked: string[] = [];
        const env = setup({
          sessionExists: (id) => {
            looked.push(id);
            return Promise.resolve(exists);
          },
        });
        const { store, summary } = env;
        for (let i = 0; i < MAX_SESSIONS; i++) store.add(`ses_z${String(i)}`);
        rootTask(env, ['ses_d1']);
        expect(summary.ended('ses_a', 100)).toBe(true);
        await settleLong();
        const label = String(exists);
        expect(looked, label).toEqual(['ses_d1']);
        const result = view(summary);
        if (exists === true) {
          expect(childTasks(store), label).toBeUndefined();
          expect(result.subagents ?? [], label).toEqual([]);
        } else {
          expect(result.subagents, label).toEqual([
            { id: 'ses_d1', name: 'general', files: 0, deleted: true },
          ]);
        }
        expect(result.moreChanges, label).toBe(1);
        expect(result.unresolved, label).toBe(2);
        results?.dispose();
      }
    });

    it(`1,000 live subagents with a deleted subagent each: ${String(MAX_CALL_SESSIONS)} histories read, the rest one file`, async () => {
      const live = ids(1000, 'ses_c');
      const bySession: Record<string, Message[]> = {};
      for (const id of live) bySession[id] = childMessages(id, [`${id}_g`]);
      const { history, reads } = histories(bySession);
      const env = setup({ history });
      const { store, summary } = env;
      for (const id of live) store.add(id, { parentID: 'ses_a', agent: 'explore' });
      rootTask(env, []);
      summary.ended('ses_a', 100);
      await settleLong();
      expect(reads.filter((read) => read.session !== 'ses_a')).toHaveLength(MAX_CALL_SESSIONS);
      expect(childTasks(store)).toHaveLength(MAX_TASK_SUBAGENTS);
      expect(view(summary).unresolved).toBe(1 + MAX_CALL_SESSIONS + 1);
    });

    it('a subagent there at a resync and deleted since, whose calls are gone: one file; one deleted that was not there then: none', async () => {
      for (const atResync of [true, false]) {
        const env = setup({ history: histories({}).history });
        const { store, summary } = env;
        if (atResync) store.add('ses_c1', { parentID: 'ses_a', agent: 'explore' });
        resync(store);
        if (!atResync) seen(store, 'ses_c1', []);
        gone(store, 'ses_c1');
        rootTask(env, ['ses_c1']);
        summary.ended('ses_a', 100);
        await settleLong();
        expect(view(summary).moreChanges ?? 0, String(atResync)).toBe(atResync ? 1 : 0);
        expect(view(summary).unresolved, String(atResync)).toBe(atResync ? 2 : 1);
        results?.dispose();
      }
    });

    it('B1 (review 1 of #346): an open chat whose history did not load (only live messages, no older cursor) is not taken as whole: the root’s messages are read from OpenCode', async () => {
      const full = [
        user('msg_u1', 100),
        step('msg_v1', 100, [call('ses_d1')]),
        step('msg_w9', 101),
      ];
      const { history, reads } = histories({ ses_a: full });
      const env = setup({ history });
      const { store, summary } = env;
      rootTask(env, []);
      // The load failed (or is still on its way): the store holds only a live message.
      store.history.set('ses_a', [step('msg_w9', 101)]);
      summary.ended('ses_a', 100);
      await settleLong();
      expect(reads.map((read) => read.session)).toEqual(['ses_a']);
      expect(childTasks(store)).toEqual([{ session: 'ses_d1', from: 'msg_v1' }]);
      expect(view(summary).unresolved).toBe(2);
    });

    it('a history read that fails (rejects, or no connection: undefined) counts one file, and the record is written', async () => {
      for (const answer of ['reject', 'undefined'] as const) {
        const env = setup({
          history: () =>
            answer === 'reject' ? Promise.reject(new Error('down')) : Promise.resolve(undefined),
        });
        const { store, summary } = env;
        rootTask(env, [], false);
        summary.ended('ses_a', 100);
        await settleLong();
        expect(tasks(store).msg_u1, answer).toBeDefined();
        expect(view(summary).moreChanges, answer).toBe(1);
        expect(view(summary).unresolved, answer).toBe(2);
        results?.dispose();
      }
    });

    it(`M1 (review 1 of #346): a check that takes longer than ${String(CHECK_TIMEOUT_MS)} ms: the record is written at once with one file for what is not read yet (#348), settled at the time limit with one file for what was not read; a late answer is dropped`, async () => {
      vi.useFakeTimers();
      try {
        let answer: ((page: HistoryPage) => void) | undefined;
        const env = setup({
          history: () =>
            new Promise<HistoryPage>((resolve) => {
              answer = resolve;
            }),
        });
        const { store, summary } = env;
        rootTask(env, [], false);
        expect(summary.ended('ses_a', 100)).toBe(true);
        await settleLong();
        // #348: provisional, with the mark.
        expect(tasks(store).msg_u1).toMatchObject({
          moreSubagents: 1,
          moreFiles: 1,
          checking: 1_000_000,
        });
        expect(flagged(store)).toBe(true);
        vi.advanceTimersByTime(CHECK_TIMEOUT_MS - 1);
        await settleLong();
        expect(tasks(store).msg_u1?.checking).toBe(1_000_000);
        vi.advanceTimersByTime(1);
        await settleLong();
        expect(tasks(store).msg_u1).toMatchObject({ moreSubagents: 1, moreFiles: 1 });
        expect(tasks(store).msg_u1?.checking).toBeUndefined();
        expect(view(summary).moreChanges).toBe(1);
        expect(view(summary).unresolved).toBe(2);
        answer?.({ messages: [user('msg_u1', 100), step('msg_v1', 100, [call('ses_d1')])] });
        await settleLong();
        expect(childTasks(store)).toBeUndefined();
        expect(view(summary).unresolved).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    describe('#348: the backstop of #341, the rest (review 1 of #346; review 3 of #350)', () => {
      /** A step of a session that changed `files` (its snapshot names them). */
      const stepWith = (id: string, at: number, files: string[]): Message => ({
        ...(step(id, at) as Extract<Message, { kind: 'assistant' }>),
        files,
        snapshot: true,
      });

      it('pre-existing: a live subagent that worked while this window was blind (no index turns of its steps) counts one file each: 0, 1 and 3; one whose steps this window saw does not', async () => {
        for (const count of [0, 1, 3]) {
          const children = ids(count, 'ses_c');
          const bySession: Record<string, Message[]> = {
            ses_s1: [user('msg_s1a', 101), stepWith('msg_s1b', 102, [])],
          };
          for (const id of children) {
            bySession[id] = [user(`msg_${id}a`, 101), stepWith(`msg_${id}b`, 102, ['c.ts'])];
          }
          const { history } = histories(bySession);
          const env = setup({ history });
          const { store, summary } = env;
          for (const id of children) store.add(id, { parentID: 'ses_a', agent: 'explore' });
          // Seen: its turn and step are in the index; it changed nothing.
          store.add('ses_s1', { parentID: 'ses_a', agent: 'explore' });
          store.turns.set('ses_s1', [indexed('msg_s1a', 101, [], { steps: new Set(['msg_s1b']) })]);
          rootTask(env, [...children, 'ses_s1']);
          expect(summary.ended('ses_a', 100), String(count)).toBe(true);
          await settleLong();
          const label = String(count);
          expect(childTasks(store), label).toBeUndefined();
          expect(view(summary).moreChanges ?? 0, label).toBe(count);
          expect(view(summary).unresolved, label).toBe(1 + count);
          expect(flagged(store), label).toBe(true);
          results?.dispose();
        }
      });

      it('pre-existing, very large: 1,000 live subagents that worked unseen: at most 4 histories read at a time, 100 read, one file each, the rest one file', async () => {
        const live = ids(1000, 'ses_c');
        let running = 0;
        let most = 0;
        let reads = 0;
        const history = async (sessionID: string): Promise<HistoryPage | undefined> => {
          running++;
          reads++;
          most = Math.max(most, running);
          await Promise.resolve();
          await Promise.resolve();
          running--;
          return sessionID === 'ses_a'
            ? { messages: [] }
            : {
                messages: [
                  user(`msg_${sessionID}a`, 101),
                  stepWith(`msg_${sessionID}b`, 102, ['c.ts']),
                ],
              };
        };
        const env = setup({ history });
        const { store, summary } = env;
        for (const id of live) store.add(id, { parentID: 'ses_a', agent: 'explore' });
        rootTask(env, []);
        summary.ended('ses_a', 100);
        await settleLong();
        await settleLong();
        expect(most).toBeLessThanOrEqual(4);
        expect(most).toBeGreaterThan(1);
        expect(reads - 1).toBe(MAX_CALL_SESSIONS);
        expect(view(summary).unresolved).toBe(1 + MAX_CALL_SESSIONS + 1);
      });

      it('M3: no earlier record: the calls before the turn that ran when the task started count one file together (0, 1, 3 and 1,000), not a "(deleted)" source each; the task’s own call is one', async () => {
        for (const count of [0, 1, 3, 1000]) {
          const earlier = ids(count, 'ses_e');
          const { history } = histories({
            ses_a: [
              // IDs ascend: these come before msg_u1.
              user('msg_a0', 50),
              step(
                'msg_b0',
                50,
                earlier.map((child) => call(child)),
              ),
              idle('msg_c0', 51),
              user('msg_u1', 100),
              step('msg_v1', 100, [call('ses_d1')]),
              step('msg_w9', 101),
            ],
          });
          const env = setup({ history });
          const { store, summary } = env;
          rootTask(env, [], false);
          summary.ended('ses_a', 100);
          await settleLong();
          const label = String(count);
          expect(childTasks(store), label).toEqual([{ session: 'ses_d1', from: 'msg_v1' }]);
          expect(view(summary).moreChanges ?? 0, label).toBe(1 + (count > 0 ? 1 : 0));
          expect(view(summary).unresolved, label).toBe(2 + (count > 0 ? 1 : 0));
          results?.dispose();
        }
      });

      it('M3: no earlier record: a live subagent called before the task’s turn that worked in it is read whole: its call in the task is a source, its earlier call one file', async () => {
        const { history } = histories({
          ses_a: [
            user('msg_u0', 50),
            step('msg_v0', 50, [call('ses_c1')]),
            user('msg_u1', 2_000),
            step('msg_w9', 2_001),
          ],
          ses_c1: [
            user('msg_c1a', 50),
            step('msg_c1b', 60, [call('ses_g0')]),
            user('msg_c1c', 2_100),
            step('msg_c1d', 2_100, [call('ses_g1')]),
          ],
        });
        const env = setup({ history });
        const { store, summary } = env;
        store.add('ses_c1', {
          parentID: 'ses_a',
          agent: 'explore',
          time: { created: 50, updated: 2_100 },
        });
        store.turns.set('ses_a', [
          indexed('msg_u1', 2_000, ['a.ts'], { steps: new Set(['msg_w9']) }),
        ]);
        env.review.set('ses_a', 'msg_u1', [change('a.ts')]);
        // The task started (the server's clock) at 2,000: the turn that ran then is msg_u1.
        summary.ended('ses_a', 2_000);
        await settleLong();
        expect(childTasks(store)).toEqual([{ session: 'ses_g1', from: 'msg_c1d' }]);
        expect(view(summary).moreChanges ?? 0).toBe(2);
      });

      it('N4: a skewed server clock hides no task: blind when this window did not see the task begin (server ahead), not blind when it did (server behind); the bound skips a record written right before the task end', async () => {
        const cases = [
          // [the task's start by the server, seen at (this window), blind]
          [5_000_000, null, true],
          [100, 1_000_500, false],
          [100, 999_000, true],
          [5_000_000, 1_000_500, false],
        ] as const;
        for (const [start, seenAt, blind] of cases) {
          const { history, reads } = histories({
            ses_a: [user('msg_u1', start), step('msg_v1', start, [call('ses_d1')])],
          });
          const env = setup({ history });
          const { store, summary } = env;
          store.turns.set('ses_a', [indexed('msg_u1', start, ['a.ts'])]);
          env.review.set('ses_a', 'msg_u1', [change('a.ts')]);
          env.tick(1_000);
          summary.ended('ses_a', start, seenAt);
          await settleLong();
          const label = `${String(start)} ${String(seenAt)}`;
          expect(reads.length > 0, label).toBe(blind);
          expect(childTasks(store), label).toEqual(
            blind ? [{ session: 'ses_d1', from: 'msg_v1' }] : undefined,
          );
          results?.dispose();
        }
        // Another window's record of this very task, written 500 ms before this window's task end
        // (its `at` this machine's clock), with the server far ahead: no bound, the call is found.
        const { history } = histories({
          ses_a: [user('msg_u1', 5_000_000), step('msg_v1', 5_000_000, [call('ses_d1')])],
        });
        const env = setup({
          history,
          metadata: { [REVIEW_KEY]: { turns: {}, tasks: { msg_u1: { at: 1_000_500 } } } },
        });
        // A resync after its turn: blind by either rule, so the bound alone decides.
        env.store.turns.set('ses_a', [indexed('msg_u1', 5_000_000, ['a.ts'], { gapAfter: true })]);
        env.review.set('ses_a', 'msg_u1', [change('a.ts')]);
        env.tick(1_000);
        env.summary.ended('ses_a', 5_000_000);
        await settleLong();
        expect(childTasks(env.store)).toEqual([{ session: 'ses_d1', from: 'msg_v1' }]);
      });

      it('M1 and N1: the record is written at once with one file for what the check has not read (the mark `checking`), and settled once it is done: 0 found (the file goes; with nothing else, `done` and the flag off), 1 and 3 found', async () => {
        for (const count of [0, 1, 3]) {
          for (const files of [true, false]) {
            let answer: ((page: HistoryPage) => void) | undefined;
            const env = setup({
              history: () =>
                new Promise<HistoryPage>((resolve) => {
                  answer = resolve;
                }),
            });
            const { store, summary } = env;
            store.turns.set('ses_a', [
              indexed('msg_u1', 100, files ? ['a.ts'] : [], { steps: new Set(['msg_w9']) }),
            ]);
            if (files) env.review.set('ses_a', 'msg_u1', [change('a.ts')]);
            const label = `${String(count)} ${String(files)}`;
            // N1: waits while the check runs, also with nothing known yet.
            expect(summary.ended('ses_a', 100), label).toBe(true);
            await settleLong();
            expect(tasks(store).msg_u1, label).toMatchObject({
              moreSubagents: 1,
              moreFiles: 1,
              checking: 1_000_000,
            });
            expect(flagged(store), label).toBe(true);
            answer?.({
              messages: [
                user('msg_u1', 100),
                step(
                  'msg_v1',
                  100,
                  ids(count).map((child) => call(child)),
                ),
                step('msg_w9', 101),
              ],
            });
            await settleLong();
            const record = tasks(store).msg_u1;
            expect(record?.checking, label).toBeUndefined();
            expect(record?.moreSubagents, label).toBeUndefined();
            expect(record?.subagents?.length ?? 0, label).toBe(count);
            expect(record?.done === true, label).toBe(!files && count === 0);
            expect(flagged(store), label).toBe(files || count > 0);
            results?.dispose();
          }
        }
      });

      it('M1: a reload during the check keeps the record with its one file (an over-mark; v0.5.0 keeps the counts as keys it does not read); another window’s write meanwhile that counts as much, or a record that counted already, keeps its counts (never lower)', async () => {
        // A reload: the window goes before the check ends.
        const first = setup({ history: () => new Promise<HistoryPage>(() => undefined) });
        rootTask(first, [], false);
        first.summary.ended('ses_a', 100);
        await settleLong();
        const metadata = first.store.metadata('ses_a');
        first.summary.dispose();
        const second = setup({ metadata });
        rootTask(second, [], false);
        await settleLong();
        expect(reviewOf(second.store.metadata('ses_a')).tasks.msg_u1).toMatchObject({
          moreSubagents: 1,
          moreFiles: 1,
        });
        expect(flagged(second.store)).toBe(true);
        results?.dispose();
        // Another window's task end of the same task during the check (its own `at`).
        for (const kind of ['other window', 'counted before'] as const) {
          let answer: ((page: HistoryPage) => void) | undefined;
          const env = setup({
            history: () =>
              new Promise<HistoryPage>((resolve) => {
                answer = resolve;
              }),
            ...(kind === 'counted before'
              ? {
                  metadata: {
                    [REVIEW_KEY]: {
                      turns: {},
                      tasks: { msg_u1: { at: 5, moreSubagents: 2, moreFiles: 4 } },
                    },
                  },
                }
              : {}),
          });
          const { store, summary } = env;
          rootTask(env, [], false);
          summary.ended('ses_a', 100);
          await settleLong();
          if (kind === 'other window') {
            expect(tasks(store).msg_u1?.checking).toBe(1_000_000);
            store.setMetadata(
              'ses_a',
              withStates(
                store.metadata('ses_a'),
                new Map(),
                1_000_000,
                new Map([
                  [
                    'msg_u1',
                    {
                      at: 1_000_001,
                      mergeAgain: true,
                      taskEnd: true,
                      moreSubagents: 1,
                      moreFiles: 1,
                    },
                  ],
                ]),
              ) ?? {},
            );
          } else {
            // No mark on a record that counted already, and no one more.
            expect(tasks(store).msg_u1, kind).toMatchObject({ moreSubagents: 2, moreFiles: 4 });
            expect(tasks(store).msg_u1?.checking, kind).toBeUndefined();
          }
          answer?.({ messages: [user('msg_u1', 100), step('msg_w9', 101)] });
          await settleLong();
          expect(tasks(store).msg_u1, kind).toMatchObject(
            kind === 'other window'
              ? { moreSubagents: 1, moreFiles: 1 }
              : { moreSubagents: 2, moreFiles: 4 },
          );
          results?.dispose();
        }
      });

      it('review 1 of #355, M1: Accept all on the record written while the check runs, then the check finds 0, 1 and 3 deleted subagents: they end its `done` (as counts do), also after a reload and in another window', async () => {
        for (const count of [0, 1, 3]) {
          let answer: ((page: HistoryPage) => void) | undefined;
          const env = setup({
            history: () =>
              new Promise<HistoryPage>((resolve) => {
                answer = resolve;
              }),
          });
          const { store, summary } = env;
          const turns = [indexed('msg_u1', 100, [], { steps: new Set(['msg_w9']) })];
          store.turns.set('ses_a', turns);
          env.review.set('ses_a', 'msg_u1', []);
          const label = String(count);
          expect(summary.ended('ses_a', 100), label).toBe(true);
          await settleLong();
          expect(tasks(store).msg_u1?.moreSubagents, label).toBe(1);
          // The user takes the one file for what the check has not read yet.
          await summary.acceptAll('ses_a', 'msg_u1');
          await settleLong();
          expect(tasks(store).msg_u1?.done, label).toBe(true);
          answer?.({
            messages: [
              user('msg_u1', 100),
              step(
                'msg_v1',
                100,
                ids(count).map((child) => call(child)),
              ),
              step('msg_w9', 101),
            ],
          });
          await settleLong();
          const record = tasks(store).msg_u1;
          expect(record?.done === true, label).toBe(count === 0);
          expect(record?.subagents?.length ?? 0, label).toBe(count);
          expect(flagged(store), label).toBe(count > 0);
          // A reload (or another window: it reads the same record).
          const metadata = store.metadata('ses_a');
          summary.dispose();
          const next = setup({ metadata });
          next.store.turns.set('ses_a', turns);
          next.review.set('ses_a', 'msg_u1', []);
          next.summary.refreshAll();
          await settleLong();
          expect(flagged(next.store), label).toBe(count > 0);
          expect(next.summary.tasksOf('ses_a')[0]?.done === true, label).toBe(count === 0);
          next.summary.dispose();
          results?.dispose();
        }
      });

      it('review 1 of #355, M2: a reloaded window that saw the task’s first turn unnamed takes no bound from another window’s record of part of it (written after this window could miss sessions): the call in that part is found', async () => {
        const { history } = histories({
          ses_a: [
            user('msg_a1', 100),
            step('msg_a2', 100, [call('ses_d1')]),
            user('msg_b1', 5_000),
            step('msg_b2', 5_001),
          ],
        });
        const env = setup({
          history,
          // Window B split the task: its record of the first part, 2 s after this window started.
          metadata: { [REVIEW_KEY]: { turns: {}, tasks: { msg_a1: { at: 1_002_000 } } } },
        });
        const { store, review, summary } = env;
        store.turns.set('ses_a', [
          indexed(UNKNOWN_TURN, 100, []),
          indexed('msg_b1', 5_000, ['a.ts']),
        ]);
        env.review.set('ses_a', 'msg_a1', [change('a.ts')]);
        review.nameNow.mockImplementation(() => {
          store.turns.set('ses_a', [
            indexed('msg_a1', 100, []),
            indexed('msg_b1', 5_000, ['a.ts']),
          ]);
          return Promise.resolve();
        });
        env.tick(5_000);
        summary.ended('ses_a', 100, null);
        await settleLong();
        expect(tasks(store).msg_a1?.to).toBe('msg_b1');
        expect(tasks(store).msg_a1?.subagents).toEqual([{ session: 'ses_d1', from: 'msg_a2' }]);
      });

      it('review 2 of #355, N7 (M2): a task seen to begin, then a resync during it: a record whose task end is exactly 2 s before the task was seen to begin bounds the read, 1 ms later or before the resync less 2 s it does not (the earlier call then counts one file)', async () => {
        const cases = [
          // [the record's `at`, bounds]
          [1_008_000, true],
          [1_008_001, false],
          [1_015_000, false],
        ] as const;
        for (const [at, bounds] of cases) {
          const { history } = histories({
            ses_a: [
              user('msg_a1', 100),
              step('msg_a2', 100, [call('ses_d1')]),
              user('msg_b1', 5_000),
              step('msg_b2', 5_001),
            ],
          });
          const env = setup({
            history,
            metadata: { [REVIEW_KEY]: { turns: {}, tasks: { msg_a1: { at } } } },
          });
          const { store, summary } = env;
          store.turns.set('ses_a', [indexed('msg_b1', 5_000, ['a.ts'])]);
          env.review.set('ses_a', 'msg_b1', [change('a.ts')]);
          // Seen to begin at 1,010,000; a resync at 1,020,000; the task end at 1,030,000.
          env.tick(20_000);
          resync(store);
          env.tick(10_000);
          summary.ended('ses_a', 5_000, 1_010_000);
          await settleLong();
          const label = String(at);
          const record = tasks(store).msg_b1;
          expect(record?.subagents, label).toBeUndefined();
          expect(record?.moreFiles, label).toBe(bounds ? undefined : 1);
          results?.dispose();
        }
      });

      it('review 1 of #355, M3: another window’s task end between the record written while the check runs and the one that settles it leaves no phantom file: its real count 0 goes, 1 stays', async () => {
        for (const real of [0, 1]) {
          let answer: ((page: HistoryPage) => void) | undefined;
          const env = setup({
            history: () =>
              new Promise<HistoryPage>((resolve) => {
                answer = resolve;
              }),
          });
          const { store, summary } = env;
          rootTask(env, [], false);
          summary.ended('ses_a', 100);
          await settleLong();
          const label = String(real);
          expect(tasks(store).msg_u1, label).toMatchObject({ moreSubagents: 1, moreFiles: 1 });
          store.setMetadata(
            'ses_a',
            withStates(
              store.metadata('ses_a'),
              new Map(),
              1_000_000,
              new Map([
                [
                  'msg_u1',
                  {
                    at: 1_000_500,
                    mergeAgain: true,
                    taskEnd: true,
                    ...(real > 0 ? { moreSubagents: real, moreFiles: real } : {}),
                  },
                ],
              ]),
            ) ?? {},
          );
          answer?.({ messages: [user('msg_u1', 100), step('msg_w9', 101)] });
          await settleLong();
          const record = tasks(store).msg_u1;
          expect(record?.moreSubagents, label).toBe(real > 0 ? real : undefined);
          expect(record?.moreFiles, label).toBe(real > 0 ? real : undefined);
          results?.dispose();
        }
      });

      it('review 1 of #355, N6: a step without a snapshot (no files named, complete) that worked unseen counts nothing, as the main session’s own turns name nothing without one', async () => {
        const { history } = histories({
          ses_c1: [user('msg_c1a', 101), step('msg_c1b', 102)],
        });
        const env = setup({ history });
        const { store, summary } = env;
        store.add('ses_c1', { parentID: 'ses_a', agent: 'explore' });
        rootTask(env, ['ses_c1']);
        summary.ended('ses_a', 100);
        await settleLong();
        expect(childTasks(store)).toBeUndefined();
        expect(view(summary).moreChanges ?? 0).toBe(0);
      });

      it('review 2 of #355, N3: a settle that keeps counts above what this window found (a `done` record with counts, as v0.5.0 leaves it) keeps this window’s task open too, as the record is', async () => {
        let answer: ((page: HistoryPage) => void) | undefined;
        const env = setup({
          history: () =>
            new Promise<HistoryPage>((resolve) => {
              answer = resolve;
            }),
          metadata: {
            [REVIEW_KEY]: {
              turns: {},
              tasks: { msg_u1: { at: 5, done: true, moreSubagents: 1, moreFiles: 5 } },
            },
          },
        });
        const { store, summary } = env;
        store.turns.set('ses_a', [indexed('msg_u1', 100, [], { steps: new Set(['msg_w9']) })]);
        env.review.set('ses_a', 'msg_u1', []);
        summary.ended('ses_a', 100);
        await settleLong();
        expect(tasks(store).msg_u1).toMatchObject({ moreFiles: 5, checking: 1_000_000 });
        answer?.({ messages: [user('msg_u1', 100), step('msg_w9', 101)] });
        await settleLong();
        expect(tasks(store).msg_u1?.moreFiles).toBe(4);
        expect(tasks(store).msg_u1?.done).toBeUndefined();
        expect(flagged(store)).toBe(true);
        expect(summary.tasksOf('ses_a')[0]?.done === true).toBe(false);
      });

      it('N3: the depth comes from the store’s walk, also without `ancestry`: one deeper than the cap counts one file', async () => {
        const chain = Array.from(
          { length: MAX_CALL_DEPTH + 1 },
          (_, i) => `ses_l${String(i + 1).padStart(2, '0')}`,
        );
        const last = `ses_l${String(MAX_CALL_DEPTH).padStart(2, '0')}`;
        const { history } = histories({
          [last]: childMessages('l', ['ses_g1']),
          [`ses_l${String(MAX_CALL_DEPTH + 1)}`]: childMessages('m', ['ses_g2']),
        });
        const env = setup({ history });
        const { store, summary } = env;
        (store as { ancestry?: unknown }).ancestry = undefined;
        chain.forEach((id, i) =>
          store.add(id, { parentID: i === 0 ? 'ses_a' : chain[i - 1], agent: 'explore' }),
        );
        rootTask(env, []);
        summary.ended('ses_a', 100);
        await settleLong();
        expect(childTasks(store)).toEqual([{ session: 'ses_g1', from: 'msg_lb' }]);
        // The deleted grandchild's file, and one for the one past the depth.
        expect(view(summary).moreChanges ?? 0).toBe(2);
      });

      it('N7: a live subagent whose parent was deleted first (the store’s tree does not reach it) is read too: 0, 1 and 3 deleted subagents of it are sources', async () => {
        for (const count of [0, 1, 3]) {
          const grandchildren = ids(count, 'ses_g');
          const { history } = histories({ ses_o1: childMessages('o1', grandchildren) });
          const env = setup({ history });
          const { store, summary } = env;
          seen(store, 'ses_p1', []);
          store.add('ses_o1', { parentID: 'ses_p1', agent: 'explore' });
          store.emit(['ses_o1']);
          gone(store, 'ses_p1');
          rootTask(env, ['ses_p1']);
          summary.ended('ses_a', 100);
          await settleLong();
          const label = String(count);
          expect(
            (childTasks(store) ?? []).filter(
              (one) => (one as { session: string }).session !== 'ses_p1',
            ),
            label,
          ).toEqual(grandchildren.map((session) => ({ session, from: 'msg_o1b' })));
          results?.dispose();
        }
      });

      it('N5: a look past the session list that rejects keeps the child a deleted source (one file)', async () => {
        const env = setup({ sessionExists: () => Promise.reject(new Error('down')) });
        const { store, summary } = env;
        for (let i = 0; i < MAX_SESSIONS; i++) store.add(`ses_z${String(i)}`);
        rootTask(env, ['ses_d1']);
        summary.ended('ses_a', 100);
        await settleLong();
        expect(childTasks(store)).toEqual([{ session: 'ses_d1', from: 'msg_v1' }]);
        expect(view(summary).unresolved).toBe(2);
      });

      it('N5: the record after a turn at the step cap, once it has its name, reads the calls by ID: no file for steps not read', async () => {
        const env = setup();
        const { store, review, summary } = env;
        const stepIDs = Array.from(
          { length: 1000 },
          (_, i) => `msg_s${String(i).padStart(4, '0')}`,
        );
        store.turns.set('ses_a', [
          indexed(UNKNOWN_TURN, 100, ['a.ts'], { steps: new Set(stepIDs) }),
        ]);
        store.history.set('ses_a', [user('msg_u1', 100)]);
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        expect(summary.ended('ses_a', 100)).toBe(true);
        await settle();
        expect(tasks(store).msg_u1).toBeUndefined();
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'], { steps: new Set(stepIDs) })]);
        store.emit(['ses_a']);
        await settleLong();
        expect(tasks(store).msg_u1).toBeDefined();
        expect(tasks(store).msg_u1?.moreFiles).toBeUndefined();
        expect(view(summary).unresolved).toBe(1);
      });

      it('N5: a later task end of the root while the check is held open keeps what the check needs (`blindGone`), and both records take it', async () => {
        const answers: ((page: HistoryPage) => void)[] = [];
        const env = setup({
          history: () =>
            new Promise<HistoryPage>((resolve) => {
              answers.push(resolve);
            }),
        });
        const { store, summary } = env;
        store.add('ses_c1', { parentID: 'ses_a', agent: 'explore' });
        resync(store);
        gone(store, 'ses_c1');
        rootTask(env, [], false);
        summary.ended('ses_a', 100);
        await settleLong();
        store.turns.set('ses_a', [...store.reviewTurns('ses_a'), indexed('msg_u2', 200, ['b.ts'])]);
        env.review.set('ses_a', 'msg_u2', [change('b.ts')]);
        summary.ended('ses_a', 200);
        await settleLong();
        expect(answers).toHaveLength(2);
        for (const answer of answers) {
          answer({
            messages: [user('msg_u1', 100), step('msg_w9', 101), user('msg_u2', 200)],
          });
        }
        await settleLong();
        // The subagent there at the resync and gone since: counted (each check counts it once) in
        // both records, settled.
        for (const from of ['msg_u1', 'msg_u2']) {
          expect(tasks(store)[from]?.moreSubagents, from).toBe(1);
          expect(tasks(store)[from]?.moreFiles, from).toBeGreaterThanOrEqual(1);
          expect(tasks(store)[from]?.checking, from).toBeUndefined();
        }
      });

      it('N5: `historyDeps`: a page oldest first with its older cursor; no client: undefined; a session: true, 404: false, another error: undefined', async () => {
        const raw = (id: string, created: number) => ({
          id,
          type: 'user',
          text: id,
          time: { created },
        });
        const pages: Record<string, { messages: unknown[]; older?: string }> = {
          latest: { messages: [raw('msg_3', 3), raw('msg_2', 2)], older: 'c1' },
          c1: { messages: [raw('msg_1', 1), { type: 'user' }] },
        };
        const cursors: (string | undefined)[] = [];
        let connected = true;
        const deps = historyDeps(() =>
          connected
            ? ({
                messagePage: (_id: string, options: { cursor?: string }) => {
                  cursors.push(options.cursor);
                  return Promise.resolve(pages[options.cursor ?? 'latest']);
                },
                session: (id: string) =>
                  id === 'ses_ok'
                    ? Promise.resolve({ id })
                    : Promise.reject(
                        id === 'ses_gone'
                          ? new OpenCodeError(404, 'NotFound', 'not found', {})
                          : new OpenCodeError(500, 'Internal', 'boom', {}),
                      ),
              } as unknown as Parameters<typeof historyDeps>[0] extends () => infer C ? C : never)
            : undefined,
        );
        const latest = await deps.history('ses_a');
        expect(latest?.messages.map((message) => message.id)).toEqual(['msg_2', 'msg_3']);
        expect(latest?.older).toBe('c1');
        const older = await deps.history('ses_a', 'c1');
        // The one without an ID is left out; no older page.
        expect(older?.messages.map((message) => message.id)).toEqual(['msg_1']);
        expect(older && 'older' in older).toBe(false);
        expect(cursors).toEqual([undefined, 'c1']);
        expect(await deps.sessionExists('ses_ok')).toBe(true);
        expect(await deps.sessionExists('ses_gone')).toBe(false);
        expect(await deps.sessionExists('ses_err')).toBeUndefined();
        connected = false;
        expect(await deps.history('ses_a')).toBeUndefined();
        expect(await deps.sessionExists('ses_ok')).toBeUndefined();
      });
    });
  });

  describe("the Discard of an answer's row of a file a deleted subagent changed too (review 1 of #335, N3)", () => {
    /** A task of `msg_u1` (and a subagent's result `msg_v1`) with `count` deleted subagents on a.ts. */
    async function ended(count: number) {
      const env = setup();
      const { store, review, summary } = env;
      for (let i = 0; i < count; i++) {
        seen(store, `ses_c${String(i)}`, [indexed(`msg_c${String(i)}`, 105 + i, ['a.ts', 'b.ts'])]);
      }
      gone(store, ...Array.from({ length: count }, (_, i) => `ses_c${String(i)}`));
      store.turns.set('ses_a', [
        indexed('msg_u1', 100, ['a.ts']),
        indexed('msg_v1', 120, ['a.ts'], { synthetic: true }),
      ]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      return env;
    }

    it('0, 1 and 3 deleted subagents: the rows of the task’s turns say so, of a path they changed; not of a later task, nor once their part is taken', async () => {
      for (const count of [0, 1, 3]) {
        const env = await ended(count);
        const { store, summary } = env;
        const has = count > 0;
        expect(summary.subagentToo('ses_a', 'msg_u1', 'a.ts'), String(count)).toBe(has);
        // The turn a subagent's result started after the last user turn belongs to the task.
        expect(summary.subagentToo('ses_a', 'msg_v1', 'a.ts')).toBe(has);
        expect(summary.subagentToo('ses_a', 'msg_u1', 'z.ts')).toBe(false);
        // A later user turn, outside the task.
        store.turns.set('ses_a', [...store.reviewTurns('ses_a'), indexed('msg_u2', 200, ['a.ts'])]);
        expect(summary.subagentToo('ses_a', 'msg_u2', 'a.ts')).toBe(false);
        // Before the task, a subagent's own turn: no.
        expect(summary.subagentToo('ses_a', 'msg_u0', 'a.ts')).toBe(false);
        expect(summary.subagentToo('ses_x', 'msg_u1', 'a.ts')).toBe(false);
        if (has) {
          summary.acceptParts('ses_a', 'msg_u1', 'a.ts');
          expect(summary.subagentToo('ses_a', 'msg_u1', 'a.ts')).toBe(false);
        }
        results?.dispose();
      }
    });

    it('not of a task a revert took back (its rows offer no Discard of the main session’s change)', async () => {
      const { store, summary } = await ended(1);
      const record = store.session('ses_a');
      store.records.set('ses_a', { ...record, revert: { messageID: 'msg_u1' } } as SessionRecord);
      store.emit(['ses_a']);
      await settle();
      expect(summary.subagentToo('ses_a', 'msg_u1', 'a.ts')).toBe(false);
    });
  });

  describe('a task a revert took back (review 2 of #322)', () => {
    const stage = (store: FakeStore) => {
      const record = store.session('ses_a');
      store.records.set('ses_a', { ...record, revert: { messageID: 'msg_u1' } } as SessionRecord);
      store.emit(['ses_a']);
    };
    const undo = (store: FakeStore) => {
      const record = { ...store.session('ses_a') } as SessionRecord & { revert?: unknown };
      delete record.revert;
      store.records.set('ses_a', record);
      store.emit(['ses_a']);
    };

    it('N-e: `takenBack` says whether a revert takes the task back now; no such task: undefined', async () => {
      const { store, review, summary } = setup();
      store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
      review.set('ses_a', 'msg_u1', [change('a.ts')]);
      summary.ended('ses_a', 100);
      await settle();
      expect(summary.takenBack('ses_a', 'msg_u1')).toBe(false);
      expect(summary.takenBack('ses_a', 'msg_u9')).toBeUndefined();
      stage(store);
      await settle();
      expect(summary.takenBack('ses_a', 'msg_u1')).toBe(true);
      undo(store);
      await settle();
      expect(summary.takenBack('ses_a', 'msg_u1')).toBe(false);
    });

    it('N-b: the main session’s set cannot be read: the row Accept and Accept all of a deleted subagent’s and of "N more subagents"\' part take nothing and say so; once it reads, they take it', async () => {
      for (const kind of ['deleted', 'N more', 'both'] as const) {
        const env = setup();
        const { store, review, summary, accepted, infos } = env;
        store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        if (kind !== 'N more') seen(store, 'ses_c1', [indexed('msg_c1', 105, ['b.ts'])]);
        if (kind !== 'deleted') {
          seen(store, 'ses_s1', [indexed('msg_s1', 106, ['x.ts'], { synthetic: true })]);
        }
        gone(store, 'ses_c1', 'ses_s1');
        summary.ended('ses_a', 100);
        await settle();
        stage(store);
        await settle();
        const paths =
          kind === 'deleted' ? ['b.ts'] : kind === 'N more' ? ['x.ts'] : ['b.ts', 'x.ts'];
        review.cached.delete('msg_u1');
        const message =
          'The changes of the main session of this task could not be read. Try again.';
        for (const path of paths) {
          expect(await summary.rowRefs('ses_a', 'msg_u1', path), kind).toEqual([]);
        }
        await summary.acceptAll('ses_a', 'msg_u1');
        expect(accepted, kind).toEqual([]);
        expect(infos, kind).toEqual(paths.map(() => message).concat(message));
        review.set('ses_a', 'msg_u1', [change('a.ts')]);
        expect(await summary.rowRefs('ses_a', 'msg_u1', paths[0] ?? '')).toEqual([
          { session: 'ses_a', turn: 'msg_u1', path: paths[0], reverted: true },
        ]);
        await summary.acceptAll('ses_a', 'msg_u1');
        expect([...(accepted.at(-1) ?? [])].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(
          paths.map((path) => ({ turn: 'msg_u1', path })),
        );
        results?.dispose();
      }
    });
  });

  it('R2-N5 (review 2 of #335): Discard all with only files that need Revert names the files discarded already too', async () => {
    const env = setup();
    const { store, review, summary, states, discarded, infos } = env;
    seen(store, 'ses_c1', [indexed('msg_c1', 105, ['a.ts'])]);
    gone(store, 'ses_c1');
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts', 'img.png'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts'), change('img.png', { binary: true })]);
    summary.ended('ses_a', 100);
    await settle();
    await states.set('ses_a', 'msg_u1', 1, new Map([['a.ts', 'discarded' as const]]));
    await settle();
    await summary.discardAll('ses_a', 'msg_u1');
    expect(discarded).toEqual([]);
    expect(infos).toEqual([
      'No file of this task can be discarded on its own. Use Revert to before this message. The main session’s change to 1 file of this task is discarded already, but a subagent’s change to it is still to review: accept it.',
    ]);
  });

  it('R2-N6 (review 2 of #335): the `{more}` of a row of "N more subagents" counts those that changed its path (0, 1 and 2 of 2)', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    seen(store, 'ses_s1', [indexed('msg_s1', 105, ['x.ts', 'y.ts'], { synthetic: true })]);
    seen(store, 'ses_s2', [indexed('msg_s2', 106, ['y.ts', 'y.ts'], { synthetic: true })]);
    gone(store, 'ses_s1', 'ses_s2');
    summary.ended('ses_a', 100);
    await settle();
    const result = view(summary);
    expect(result.files.map((file) => [file.path, file.sources])).toEqual([['a.ts', [{}]]]);
    expect(result.unlisted?.map((row) => [row.path, row.sources])).toEqual([
      ['x.ts', [{ more: 1 }]],
      ['y.ts', [{ more: 2 }]],
    ]);
  });

  it('R2-N6 (Nit 5 of review 1 of #340): on a row the main session lists, `{more}` counts those of "N more subagents" that changed its path', async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts', 'b.ts', 'c.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts'), change('b.ts'), change('c.ts')]);
    seen(store, 'ses_s1', [indexed('msg_s1', 105, ['a.ts', 'b.ts'], { synthetic: true })]);
    seen(store, 'ses_s2', [indexed('msg_s2', 106, ['a.ts'], { synthetic: true })]);
    gone(store, 'ses_s1', 'ses_s2');
    summary.ended('ses_a', 100);
    await settle();
    expect(view(summary).files.map((file) => [file.path, file.sources])).toEqual([
      ['a.ts', [{}, { more: 2 }]],
      ['b.ts', [{}, { more: 1 }]],
      ['c.ts', [{}]],
    ]);
  });

  it(`R2-N6 (Nit 5): very many paths: ${String(MAX_VIEW_CHANGES + 5)} paths of two of "N more subagents" and one of a third: each row counts its own; past the rows, all of them count as files (pinned: one stays open after Accept all)`, async () => {
    const { store, review, summary } = setup();
    store.turns.set('ses_a', [indexed('msg_u1', 100, ['a.ts'])]);
    review.set('ses_a', 'msg_u1', [change('a.ts')]);
    const many = paths(MAX_VIEW_CHANGES + 5);
    seen(store, 'ses_s1', [indexed('msg_s1', 105, many, { synthetic: true })]);
    seen(store, 'ses_s2', [indexed('msg_s2', 106, many, { synthetic: true })]);
    seen(store, 'ses_s3', [indexed('msg_s3', 107, [many[0] ?? ''], { synthetic: true })]);
    gone(store, 'ses_s1', 'ses_s2', 'ses_s3');
    summary.ended('ses_a', 100);
    await settle();
    const result = view(summary);
    const rows = result.unlisted ?? [];
    expect(result.files.length + rows.length).toBeLessThanOrEqual(MAX_VIEW_CHANGES);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ path: many[0], sources: [{ more: 3 }] });
    expect(rows.slice(1).every((row) => row.sources?.[0]?.more === 2)).toBe(true);
    // The paths past the rows stay open until Accept all.
    expect(result.unresolved).toBeGreaterThan(rows.length + 1);
    await summary.acceptAll('ses_a', 'msg_u1');
    await settle();
    // Pinned, the same on main (not this PR's): the one path of "N more subagents" past the
    // 1,000 rows (the main session's row takes a slot) stays open after Accept all (over-mark).
    expect(view(summary).unresolved).toBe(1);
    expect(view(summary).moreChanges).toBe(1);
  });
});
