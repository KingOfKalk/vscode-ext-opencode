// SPEC-CHG-02 per message, FR-CHG-18 (#228): which message ends a turn, what of the review
// manager's list goes under it, and the sizes of binary files, read once each.
import { describe, expect, it, vi } from 'vitest';
import type { Json } from '../../src/api/json';
import {
  ChangeSizes,
  changeCount,
  groupTitle,
  MAX_KEPT_SIZES,
  MAX_SIZE_BATCH,
  MAX_SIZE_READS,
  type PanelAsks,
  type PanelSource,
  panelGroups,
  panelTurns,
  shownChanges,
  type TurnEnd,
  turnEnds,
} from '../../src/chat/changes';
import {
  MAX_GROUP_TITLE,
  MAX_OPEN_GROUPS,
  MAX_PANEL_ROWS,
  MAX_VIEW_CHANGES,
  OPEN_GROUPS,
  SHOWN_CHANGES,
  type ViewChange,
  type ViewTurnChanges,
} from '../../src/chat/protocol';
import { type Message, parseMessage } from '../../src/store/model';

const messages = (...raw: Json[]): Message[] =>
  raw.map((each) => parseMessage(each)).filter((each): each is Message => each !== undefined);
const user = (id: string): Json => ({ id, type: 'user', text: 'go', time: { created: 1 } });
const assistant = (id: string, extra: Json = {}): Json => ({
  id,
  type: 'assistant',
  time: { created: 2, completed: 3 },
  ...extra,
});
const idle = (id: string): Json => ({ id, type: 'idle', time: { created: 4 } });
const withFiles = (...files: string[]): Json => ({ snapshot: { files } });
const withTool: Json = {
  content: [{ type: 'tool', id: 'call_1', name: 'bash', state: { status: 'completed' } }],
};

const row = (path: string, extra: Partial<ViewChange> = {}): ViewChange => ({
  path,
  kind: 'modified',
  added: 1,
  removed: 0,
  state: 'unreviewed',
  ...extra,
});
const turn = (files: ViewChange[], extra: Partial<ViewTurnChanges> = {}): ViewTurnChanges => ({
  turn: 'msg_1',
  state: 'ready',
  files,
  ...extra,
});
const end = (extra: Partial<TurnEnd> = {}): TurnEnd => ({
  turn: 'msg_1',
  files: true,
  tools: true,
  reverted: false,
  ...extra,
});
const none = () => undefined;

describe('turnEnds: the message under which a turn shows its changes', () => {
  it('is the last assistant message of each turn, with whether it named files and ran a tool', () => {
    const ends = turnEnds(
      messages(
        user('msg_1'),
        assistant('msg_2', withTool),
        assistant('msg_3', withFiles('a.ts')),
        idle('msg_4'),
        user('msg_5'),
        assistant('msg_6'),
        idle('msg_7'),
      ),
    );
    expect([...ends]).toEqual([
      ['msg_3', { turn: 'msg_1', files: true, tools: true, reverted: false }],
      ['msg_6', { turn: 'msg_5', files: false, tools: false, reverted: false }],
    ]);
  });

  it('none for an empty history, a turn without an answer yet or a synthetic turn (P4)', () => {
    expect(turnEnds([]).size).toBe(0);
    expect(turnEnds(messages(user('msg_1'))).size).toBe(0);
    expect(
      turnEnds(
        messages({ id: 'msg_s', type: 'synthetic', time: { created: 1 } }, assistant('msg_2')),
      ).size,
    ).toBe(0);
  });

  it('two turns sent since the history was read (no idle between them) stay two with the review index', () => {
    const live = messages(
      user('msg_1'),
      assistant('msg_2', withFiles('a.ts')),
      user('msg_3'),
      assistant('msg_4'),
    );
    // Without the index the second user message reads as steered into the first turn.
    expect([...turnEnds(live).keys()]).toEqual(['msg_4']);
    expect([...turnEnds(live, undefined, new Set(['msg_1', 'msg_3']))]).toEqual([
      ['msg_2', { turn: 'msg_1', files: true, tools: false, reverted: false }],
      ['msg_4', { turn: 'msg_3', files: false, tools: false, reverted: false }],
    ]);
    // The dimming agrees with the messages': from the boundary on.
    const reverted = turnEnds(live, 'msg_3', new Set(['msg_1', 'msg_3']));
    expect(reverted.get('msg_2')?.reverted).toBe(false);
    expect(reverted.get('msg_4')?.reverted).toBe(true);
  });

  it('a running turn ends at its newest answer, which moves on with each new one', () => {
    const one = turnEnds(messages(user('msg_1'), assistant('msg_2')));
    const two = turnEnds(messages(user('msg_1'), assistant('msg_2'), assistant('msg_3')));
    expect([...one.keys()]).toEqual(['msg_2']);
    expect([...two.keys()]).toEqual(['msg_3']);
  });

  it('a staged revert (SPEC-CHG-07): the turns whose answer is not before its boundary, 0, 1 or n', () => {
    const history = messages(
      user('msg_1'),
      assistant('msg_2'),
      idle('msg_3'),
      user('msg_4'),
      assistant('msg_5'),
      idle('msg_6'),
      user('msg_7'),
      assistant('msg_8'),
    );
    const reverted = (boundary?: string) =>
      [...turnEnds(history, boundary)].filter(([, end]) => end.reverted).map(([id]) => id);
    // 0: no revert, or a boundary past every answer.
    expect(reverted()).toEqual([]);
    expect(reverted('msg_9')).toEqual([]);
    // 1: the last turn; an assistant message as the boundary takes its turn's answer from there.
    expect(reverted('msg_7')).toEqual(['msg_8']);
    expect(reverted('msg_8')).toEqual(['msg_8']);
    // n: from the first turn on; a boundary off the loaded pages (older) counts too.
    expect(reverted('msg_4')).toEqual(['msg_5', 'msg_8']);
    expect(reverted('msg_0')).toEqual(['msg_2', 'msg_5', 'msg_8']);
  });

  it('names 1,000 turns of a long history in one pass', () => {
    const raw: Json[] = [];
    for (let index = 0; index < 1000; index++) {
      raw.push(
        user(`u${String(index)}`),
        assistant(`a${String(index)}`),
        idle(`i${String(index)}`),
      );
    }
    const ends = turnEnds(messages(...raw));
    expect(ends.size).toBe(1000);
    expect(ends.get('a999')?.turn).toBe('u999');
  });
});

describe('shownChanges: what goes under the answer (SPEC-CHG-02)', () => {
  it('no block for no list, an unavailable turn or a ready turn of 0 files', () => {
    expect(shownChanges(undefined, end(), none)).toBeUndefined();
    expect(shownChanges(turn([], { state: 'unavailable' }), end(), none)).toBeUndefined();
    expect(shownChanges(turn([]), end(), none)).toBeUndefined();
  });

  it('while the first read comes: the block for a turn whose steps named files, else none', () => {
    expect(shownChanges(turn([], { state: 'loading' }), end(), none)).toEqual(
      turn([], { state: 'loading' }),
    );
    expect(
      shownChanges(turn([], { state: 'loading' }), end({ files: false }), none),
    ).toBeUndefined();
  });

  it('no snapshots (F4): the note for a turn that ran a tool, nothing for one that only talked', () => {
    const off = turn([], { state: 'snapshotsOff' });
    expect(shownChanges(off, end(), none)).toEqual(off);
    expect(shownChanges(off, end({ tools: false }), none)).toBeUndefined();
  });

  it('the list as it is, 1, 30 and 1,000 rows with what is past them', () => {
    for (const count of [1, 30, 1000]) {
      const list = turn(
        Array.from({ length: count }, (_, index) => row(`f${String(index)}.ts`)),
        count === 1000 ? { moreChanges: 5 } : {},
      );
      expect(shownChanges(list, end(), none)).toEqual(list);
    }
  });

  it('a reverted turn says so: its list and its note without snapshots', () => {
    const list = turn([row('a.ts')]);
    expect(shownChanges(list, end({ reverted: true }), none)).toEqual({ ...list, reverted: true });
    expect(shownChanges(list, end(), none)).toEqual(list);
    expect(
      shownChanges(turn([], { state: 'snapshotsOff' }), end({ reverted: true }), none),
    ).toEqual(turn([], { state: 'snapshotsOff', reverted: true }));
  });

  it('a binary file that is not deleted gets the size the host read; others keep theirs', () => {
    const asked: string[] = [];
    const size = (path: string) => {
      asked.push(path);
      return path === 'logo.png' ? 2 * 1024 * 1024 : undefined;
    };
    const shown = shownChanges(
      turn([
        row('logo.png', { kind: 'added', binary: true }),
        row('unknown.png', { kind: 'added', binary: true }),
        row('old.png', { kind: 'deleted', binary: true }),
        row('big.ts', { size: 900_000, tooLarge: true }),
        row('a.ts'),
      ]),
      end(),
      size,
    );
    expect(shown?.files.map((file) => file.size)).toEqual([
      2 * 1024 * 1024,
      undefined,
      undefined,
      900_000,
      undefined,
    ]);
    expect(asked).toEqual(['logo.png', 'unknown.png']);
  });

  it.each([0, 1, 50, 51, 1_000])(
    '#249: %i binary rows: a size is asked for the first 50 only, for all after "Show all"',
    (count) => {
      const files = Array.from({ length: count }, (_, index) =>
        row(`f${String(index)}.png`, { kind: 'added', binary: true }),
      );
      for (const all of [false, true]) {
        const asked: string[] = [];
        shownChanges(
          turn(files),
          end(),
          (path) => {
            asked.push(path);
            return undefined;
          },
          all,
        );
        expect(asked).toHaveLength(all ? count : Math.min(count, 50));
      }
    },
  );
});

describe('ChangeSizes: the sizes of binary files (FR-CHG-18)', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** A stat of a batch from a stat of one path. */
  const each =
    (one: (path: string) => Promise<number | undefined>) =>
    (_sessionID: string, paths: readonly string[]) =>
      Promise.all(paths.map((path) => one(path).catch(() => undefined)));

  it('reads each path of a turn once, then knows it and tells the turn', async () => {
    const stat = vi.fn(each(() => Promise.resolve(2048)));
    const changed = vi.fn();
    const sizes = new ChangeSizes(stat, changed);
    expect(sizes.get('ses_a', 'msg_1', 'a.png')).toBeUndefined();
    expect(sizes.get('ses_a', 'msg_1', 'a.png')).toBeUndefined();
    await settle();
    expect(sizes.get('ses_a', 'msg_1', 'a.png')).toBe(2048);
    expect(stat.mock.calls).toEqual([['ses_a', ['a.png']]]);
    expect(changed.mock.calls).toEqual([['ses_a', 'msg_1']]);
  });

  it('a file it cannot read (outside a folder, a failed stat, no number) stays without a size; a batch that fails too', async () => {
    const one = (path: string) =>
      path === 'fail.png'
        ? Promise.reject(new Error('EACCES'))
        : Promise.resolve(path === 'nan.png' ? Number.NaN : undefined);
    const stat = vi.fn(each(one));
    const changed = vi.fn();
    const sizes = new ChangeSizes(stat, changed);
    for (const path of ['out.png', 'fail.png', 'nan.png']) sizes.get('ses_a', 'msg_1', path);
    await settle();
    for (const path of ['out.png', 'fail.png', 'nan.png']) {
      expect(sizes.get('ses_a', 'msg_1', path)).toBeUndefined();
    }
    expect(stat).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    const failing = new ChangeSizes(() => Promise.reject(new Error('down')), changed);
    failing.get('ses_a', 'msg_1', 'a.png');
    await settle();
    expect(failing.get('ses_a', 'msg_1', 'a.png')).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
  });

  it.each([0, 1, MAX_SIZE_BATCH, 1_000])(
    `#249: %i files asked at once are read in batches of at most ${String(MAX_SIZE_BATCH)}, at most ${String(MAX_SIZE_READS)} at once, and each turn is told once per batch`,
    async (count) => {
      let running = 0;
      let most = 0;
      const stat = vi.fn(async (_sessionID: string, paths: readonly string[]) => {
        running++;
        most = Math.max(most, running);
        await settle();
        running--;
        return paths.map(() => 1);
      });
      const changed = vi.fn();
      const sizes = new ChangeSizes(stat, changed);
      for (let index = 0; index < count; index++) sizes.get('ses_a', 'msg_1', `f${String(index)}`);
      for (let index = 0; index < 100; index++) await settle();
      const batches = Math.ceil(count / MAX_SIZE_BATCH);
      expect(stat).toHaveBeenCalledTimes(batches);
      expect(stat.mock.calls.every((call) => call[1].length <= MAX_SIZE_BATCH)).toBe(true);
      expect(stat.mock.calls.flatMap((call) => call[1])).toHaveLength(count);
      expect(most).toBeLessThanOrEqual(MAX_SIZE_READS);
      expect(changed).toHaveBeenCalledTimes(batches);
    },
  );

  it('#249: a batch holds the files of one session; another session gets its own', async () => {
    const stat = vi.fn(each(() => Promise.resolve(3)));
    const sizes = new ChangeSizes(stat, () => undefined);
    sizes.get('ses_a', 'msg_1', 'a.png');
    sizes.get('ses_b', 'msg_1', 'b.png');
    sizes.get('ses_a', 'msg_2', 'c.png');
    await settle();
    expect(stat.mock.calls).toEqual([
      ['ses_a', ['a.png', 'c.png']],
      ['ses_b', ['b.png']],
    ]);
  });

  it(`keeps at most ${String(MAX_KEPT_SIZES)} sizes, the oldest go first`, async () => {
    const stat = vi.fn(each(() => Promise.resolve(1)));
    const again = new ChangeSizes(stat, () => undefined);
    for (let index = 0; index <= MAX_KEPT_SIZES; index++) {
      again.get('ses_a', 'msg_1', `f${String(index)}`);
    }
    // The first was pushed out while asked: asked again, it is read again.
    again.get('ses_a', 'msg_1', 'f0');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(stat.mock.calls.flatMap((call) => call[1]).length).toBe(MAX_KEPT_SIZES + 2);
    again.dispose();
  });

  it('forgets a session (its chat editor closed), and reads nothing after dispose', async () => {
    const stat = vi.fn(each(() => Promise.resolve(5)));
    const changed = vi.fn();
    const sizes = new ChangeSizes(stat, changed);
    sizes.get('ses_a', 'msg_1', 'a.png');
    sizes.get('ses_b', 'msg_1', 'a.png');
    sizes.forget('ses_a');
    await settle();
    // The forgotten session's file waited: not read, kept nowhere, told nobody (review 1).
    expect(changed.mock.calls).toEqual([['ses_b', 'msg_1']]);
    expect(sizes.get('ses_b', 'msg_1', 'a.png')).toBe(5);
    sizes.dispose();
    expect(sizes.get('ses_a', 'msg_1', 'b.png')).toBeUndefined();
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1, 1_000])(
    'review 1: forget with %i files of the session waiting: none is read, the other session still is',
    async (count) => {
      const stat = vi.fn(each(() => Promise.resolve(5)));
      const changed = vi.fn();
      const sizes = new ChangeSizes(stat, changed);
      for (let index = 0; index < count; index++) sizes.get('ses_a', 'msg_1', `f${String(index)}`);
      sizes.get('ses_b', 'msg_1', 'b.png');
      sizes.forget('ses_a');
      for (let index = 0; index < 20; index++) await settle();
      expect(stat.mock.calls).toEqual([['ses_b', ['b.png']]]);
      expect(changed.mock.calls).toEqual([['ses_b', 'msg_1']]);
      // A file of the forgotten session asked again afterwards is read: it is a new ask.
      expect(sizes.get('ses_a', 'msg_1', 'f0')).toBeUndefined();
      await settle();
      expect(stat).toHaveBeenCalledTimes(2);
    },
  );

  it('review 1: 10,000 files of two sessions asked at once are read in batches in bounded time', async () => {
    const stat = vi.fn(each(() => Promise.resolve(1)));
    const sizes = new ChangeSizes(stat, () => undefined);
    const started = performance.now();
    for (let index = 0; index < 10_000; index++) {
      sizes.get(index % 2 === 0 ? 'ses_a' : 'ses_b', 'msg_1', `f${String(index)}`);
    }
    for (let index = 0; index < 1_000 && stat.mock.calls.length < 200; index++) await settle();
    expect(stat).toHaveBeenCalledTimes(200);
    expect(stat.mock.calls.every((call) => call[1].length === MAX_SIZE_BATCH)).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("the session's changes panel (SPEC-CHG-02 per session, #254)", () => {
  /** A history of `answers` turns (user, answer, idle); file `i` goes into turn `i % answers`. */
  const spread = (files: number, answers: number): Message[] => {
    const named = Array.from({ length: answers }, () => [] as string[]);
    for (let i = 0; i < files; i++) named[i % answers]?.push(`src/f${String(i)}.ts`);
    return messages(
      ...named.flatMap((paths, index) => [
        {
          id: `msg_u${String(index)}`,
          type: 'user',
          text: `Ask ${String(index)}`,
          time: { created: 10 + index },
        },
        assistant(`msg_a${String(index)}`, paths.length > 0 ? withFiles(...paths) : {}),
        idle(`msg_i${String(index)}`),
      ]),
    );
  };
  const notCached = { cachedPaths: () => undefined };
  const listed = (history: Message[], source: Pick<PanelSource, 'cachedPaths'> = notCached) =>
    panelTurns('ses_a', history, turnEnds(history), new Set(), source);
  /**
   * A review manager that lists each turn's paths, sliced into pages like `viewChanges`, with a
   * cache: a turn read is known to `peekChanges` until `evict` lets it go.
   */
  const fakeSource = (
    reviewed: ReadonlySet<string> = new Set(),
    running: ReadonlySet<string> = new Set(),
    paths: (turn: string) => readonly string[] = () => [],
    extra: Partial<ViewChange> = {},
  ) => {
    const cached = new Set<string>();
    const pageOf = (id: string, page: number) => {
      const all = paths(id);
      const from = page * MAX_VIEW_CHANGES;
      const more = all.length - from - MAX_VIEW_CHANGES;
      return turn(
        all.slice(from, from + MAX_VIEW_CHANGES).map((path) => row(path, extra)),
        more > 0 ? { turn: id, moreChanges: more } : { turn: id },
      );
    };
    const viewChanges = vi.fn((_session: string, id: string, page?: number) => {
      cached.add(id);
      return pageOf(id, page ?? 0);
    });
    const peekChanges = vi.fn((_session: string, id: string, page?: number) =>
      cached.has(id) ? pageOf(id, page ?? 0) : undefined,
    );
    const source: PanelSource = {
      cachedPaths: () => undefined,
      reviewedOf: (_session, _turn, list) => [...list].filter((path) => reviewed.has(path)).length,
      running: (_session, id) => running.has(id),
      viewChanges,
      peekChanges,
    };
    return { source, viewChanges, evict: (id: string) => cached.delete(id) };
  };
  const pathsOfTurns =
    (turns: readonly { turn: string; paths: readonly string[] }[]) => (id: string) =>
      turns.filter((each) => each.turn === id).flatMap((each) => each.paths);
  const noSizes = { get: none, peek: none };
  const fresh = (): PanelAsks => ({ read: new Set(), sized: new Map() });

  it('counts 0, 1, 30 and 1,000 files, in 1 and in 500 answers: no turn, no button', () => {
    for (const files of [0, 1, 30, 1000]) {
      for (const answers of [1, 500]) {
        const history = spread(files, answers);
        const turns = listed(history);
        expect(changeCount(turns), `${String(files)} in ${String(answers)}`).toBe(files);
        // Only turns that changed files, newest first.
        expect(turns).toHaveLength(Math.min(files, answers));
        if (turns.length > 1) expect(turns[0]?.turn).toBe(`msg_u${String(turns.length - 1)}`);
      }
    }
    expect(listed(spread(0, 500))).toEqual([]);
  });

  it('counts a file edited in 5 turns once', () => {
    const history = messages(
      ...Array.from({ length: 5 }, (_, index) => [
        user(`msg_u${String(index)}`),
        assistant(`msg_a${String(index)}`, withFiles('src/a.ts', `src/only${String(index)}.ts`)),
        idle(`msg_i${String(index)}`),
      ]).flat(),
    );
    const turns = listed(history);
    expect(turns).toHaveLength(5);
    expect(changeCount(turns)).toBe(6);
  });

  it("names a turn by its list where the cache holds it, else by its steps' files", () => {
    const history = spread(2, 1);
    expect(listed(history)[0]?.paths).toEqual(['src/f0.ts', 'src/f1.ts']);
    const cached = listed(history, {
      cachedPaths: () => ['src/f0.ts', 'src/f1.ts', 'src/read.ts'],
    });
    expect(cached[0]).toMatchObject({
      turn: 'msg_u0',
      messageID: 'msg_a0',
      title: 'Ask 0',
      at: 10,
      paths: ['src/f0.ts', 'src/f1.ts', 'src/read.ts'],
    });
    expect(changeCount(cached)).toBe(3);
    // The cache lists none: the turn is not in the panel.
    expect(listed(history, { cachedPaths: () => [] })).toEqual([]);
  });

  it('titles a group by the first line of its message, cut to 200 characters', () => {
    expect(groupTitle('')).toBe('');
    expect(groupTitle('  Fix it  \nand more')).toBe('Fix it');
    expect(groupTitle('\r\n')).toBe('');
    const long = groupTitle('x'.repeat(10_000));
    expect(long).toHaveLength(MAX_GROUP_TITLE);
    expect(long.endsWith('…')).toBe(true);
    expect(groupTitle('y'.repeat(MAX_GROUP_TITLE))).toBe('y'.repeat(MAX_GROUP_TITLE));
  });

  it('opens the first 20 groups: 21 groups read 20 turns, the 21st stays closed', () => {
    const turns = listed(spread(21, 21));
    const { source, viewChanges } = fakeSource(new Set(), new Set(), pathsOfTurns(turns));
    const groups = panelGroups('ses_a', turns, [], source, noSizes, fresh());
    expect(groups).toHaveLength(21);
    expect(groups.slice(0, OPEN_GROUPS).every((group) => group.rows !== undefined)).toBe(true);
    expect(groups[20]?.rows).toBeUndefined();
    expect(groups[20]?.unloaded).toBeUndefined();
    expect(groups[20]).toMatchObject({ turn: 'msg_u0', files: 1, reviewed: 0 });
    expect(viewChanges).toHaveBeenCalledTimes(20);
    // Opened, the 21st is read once; the first, closed, is not read.
    viewChanges.mockClear();
    const query = [
      { turn: 'msg_u0', open: true, page: 0 },
      { turn: 'msg_u20', open: false, page: 0 },
    ];
    const asks = fresh();
    const opened = panelGroups('ses_a', turns, query, source, noSizes, asks);
    expect(opened[20]?.rows?.changes.files.map((file) => file.path)).toEqual(['src/f0.ts']);
    expect(opened[0]?.rows).toBeUndefined();
    expect(viewChanges.mock.calls.map(([, id]) => id)).toEqual(['msg_u0']);
    // Sent again for the same query: nothing is read.
    panelGroups('ses_a', turns, query, source, noSizes, asks);
    expect(viewChanges).toHaveBeenCalledTimes(1);
    // A turn the history does not list is ignored.
    expect(
      panelGroups(
        'ses_a',
        turns,
        [{ turn: 'msg_x', open: true, page: 0 }],
        source,
        noSizes,
        fresh(),
      ),
    ).toHaveLength(21);
  });

  it('reads an open group once per query: one the cache let go says so, until the next query reads it again', () => {
    const turns = listed(spread(3, 3));
    const { source, viewChanges, evict } = fakeSource(new Set(), new Set(), pathsOfTurns(turns));
    const asks = fresh();
    panelGroups('ses_a', turns, [], source, noSizes, asks);
    expect(viewChanges).toHaveBeenCalledTimes(3);
    evict('msg_u1');
    for (let again = 0; again < 10; again++) {
      const groups = panelGroups('ses_a', turns, [], source, noSizes, asks);
      expect(groups[1]?.unloaded).toBe('evicted');
      expect(groups[1]?.rows).toBeUndefined();
      expect(groups[0]?.rows).toBeDefined();
    }
    expect(viewChanges).toHaveBeenCalledTimes(3);
    const next = panelGroups('ses_a', turns, [], source, noSizes, fresh());
    expect(next[1]?.unloaded).toBeUndefined();
    expect(next[1]?.rows?.changes.files).toHaveLength(1);
    expect(viewChanges).toHaveBeenCalledTimes(4);
  });

  it(`gives rows to at most ${String(MAX_OPEN_GROUPS)} open groups, those the query opened first; the others say so`, () => {
    const turns = listed(spread(60, 60));
    const { source, viewChanges } = fakeSource(new Set(), new Set(), pathsOfTurns(turns));
    // Every group opened, the oldest last: it is the newest choice and gets its rows first.
    const query = turns.map((each) => ({ turn: each.turn, open: true, page: 0 }));
    const groups = panelGroups('ses_a', turns, query, source, noSizes, fresh());
    expect(groups.filter((group) => group.rows !== undefined)).toHaveLength(MAX_OPEN_GROUPS);
    expect(groups.filter((group) => group.unloaded === 'tooMany')).toHaveLength(10);
    expect(groups.at(-1)?.rows).toBeDefined();
    expect(groups[0]?.unloaded).toBe('tooMany');
    expect(viewChanges).toHaveBeenCalledTimes(MAX_OPEN_GROUPS);
  });

  it.each([0, 1, 50, 51, 1000])(
    'shows 50 rows of a page of %i files, then the whole page once the group shows all; 20 groups',
    (files) => {
      const turns = listed(spread(files * 20, 20));
      const { source } = fakeSource(new Set(), new Set(), pathsOfTurns(turns));
      const groups = panelGroups('ses_a', turns, [], source, noSizes, fresh());
      expect(groups).toHaveLength(files === 0 ? 0 : 20);
      for (const group of groups) {
        expect(group.rows?.changes.files).toHaveLength(Math.min(files, SHOWN_CHANGES));
        expect(group.rows?.cut).toBe(files > SHOWN_CHANGES ? files - SHOWN_CHANGES : undefined);
        expect(group.files).toBe(files);
      }
      // Each group shown whole: as many as fit in `MAX_PANEL_ROWS`, the others say so.
      const query = turns.map((each) => ({ turn: each.turn, open: true, page: 0, all: true }));
      const whole = panelGroups('ses_a', turns, query, source, noSizes, fresh());
      const shown = whole.filter((group) => group.rows !== undefined);
      const fit = files === 0 ? 0 : Math.min(20, Math.floor(MAX_PANEL_ROWS / files));
      expect(shown).toHaveLength(fit);
      for (const group of shown) expect(group.rows?.changes.files).toHaveLength(files);
      expect(whole.filter((group) => group.unloaded === 'tooMany')).toHaveLength(
        files === 0 ? 0 : 20 - fit,
      );
      const rows = whole.reduce((sum, group) => sum + (group.rows?.changes.files.length ?? 0), 0);
      expect(rows).toBeLessThanOrEqual(MAX_PANEL_ROWS);
    },
  );

  it('shows a turn of 1,001 files in 2 pages; a page past the end is the last one', () => {
    const turns = listed(spread(1001, 1));
    const paths = turns[0]?.paths ?? [];
    const { source } = fakeSource(new Set(['src/f0.ts', 'src/f1000.ts']), new Set(), () => paths);
    const first = panelGroups(
      'ses_a',
      turns,
      [{ turn: 'msg_u0', open: true, page: 0, all: true }],
      source,
      noSizes,
      fresh(),
    )[0];
    expect(first).toMatchObject({ files: 1001, reviewed: 2 });
    expect(first?.rows?.page).toBe(0);
    expect(first?.rows?.changes.files).toHaveLength(MAX_VIEW_CHANGES);
    expect(first?.rows?.changes.moreChanges).toBe(1);
    for (const page of [1, 2, 9999]) {
      const group = panelGroups(
        'ses_a',
        turns,
        [{ turn: 'msg_u0', open: true, page }],
        source,
        noSizes,
        fresh(),
      )[0];
      expect(group?.rows?.page, String(page)).toBe(1);
      expect(group?.rows?.changes.files.map((file) => file.path)).toEqual(['src/f1000.ts']);
      expect(group?.files).toBe(1001);
    }
  });

  it('asks the sizes of the rows once per query, and only looks them up when sent again', () => {
    const turns = listed(spread(3, 1));
    const { source } = fakeSource(new Set(), new Set(), pathsOfTurns(turns), {
      kind: 'added',
      added: 0,
      removed: 0,
      binary: true,
    });
    const get = vi.fn<(turn: string, path: string) => number | undefined>(() => undefined);
    const peek = vi.fn((_turn: string, path: string) => (path === 'src/f0.ts' ? 7 : undefined));
    const asks = fresh();
    panelGroups('ses_a', turns, [], source, { get, peek }, asks);
    expect(get).toHaveBeenCalledTimes(3);
    const again = panelGroups('ses_a', turns, [], source, { get, peek }, asks);
    expect(get).toHaveBeenCalledTimes(3);
    expect(again[0]?.rows?.changes.files.map((file) => file.size)).toEqual([
      7,
      undefined,
      undefined,
    ]);
    panelGroups('ses_a', turns, [], source, { get, peek }, fresh());
    expect(get).toHaveBeenCalledTimes(6);
  });

  it('marks a reverted and a running turn, and counts what is reviewed', () => {
    const turns = listed(spread(3, 3)).map((each, index) =>
      index === 1 ? { ...each, end: { ...each.end, reverted: true } } : each,
    );
    const { source } = fakeSource(new Set(['src/f2.ts']), new Set(['msg_u2']), pathsOfTurns(turns));
    const groups = panelGroups('ses_a', turns, [], source, noSizes, fresh());
    expect(
      groups.map((group) => [group.turn, group.reviewed, group.reverted, group.running]),
    ).toEqual([
      ['msg_u2', 1, undefined, true],
      ['msg_u1', 0, true, undefined],
      ['msg_u0', 0, undefined, undefined],
    ]);
  });
});

describe("the changes panel's binary sizes (#254, review 1)", () => {
  it('asks each size once while 6 open groups show 1,000 binary files each, more than the sizes kept', async () => {
    const history = messages(
      ...Array.from({ length: 6 }, (_, turnIndex) => [
        user(`msg_u${String(turnIndex)}`),
        assistant(`msg_a${String(turnIndex)}`, withFiles(`bin/t${String(turnIndex)}/f0.png`)),
        idle(`msg_i${String(turnIndex)}`),
      ]).flat(),
    );
    const pathsOf = (turn: string) =>
      Array.from({ length: 1000 }, (_, index) => `bin/${turn}/f${String(index)}.png`);
    const view = (turn: string): ViewTurnChanges => ({
      turn,
      state: 'ready',
      files: pathsOf(turn).map((path) =>
        row(path, { kind: 'added', added: 0, removed: 0, binary: true }),
      ),
    });
    const source: PanelSource = {
      cachedPaths: (_session, turn) => pathsOf(turn),
      reviewedOf: () => 0,
      running: () => false,
      viewChanges: (_session, turn) => view(turn),
      peekChanges: (_session, turn) => view(turn),
    };
    const turns = panelTurns('ses_a', history, turnEnds(history), new Set(), source);
    // Every group open and shown whole: 6,000 rows asked for, past `MAX_KEPT_SIZES`.
    const query = turns.map((each) => ({ turn: each.turn, open: true, page: 0, all: true }));
    let statted = 0;
    let posts = 0;
    const asks: PanelAsks = { read: new Set(), sized: new Map() };
    const post = () => {
      posts++;
      panelGroups(
        'ses_a',
        turns,
        query,
        source,
        {
          get: (turn, path) => sizes.get('ses_a', turn, path),
          peek: (turn, path) => sizes.peek('ses_a', turn, path),
        },
        asks,
      );
    };
    // The host sends the panel again whenever sizes came (`changed`), as its flush does.
    const sizes = new ChangeSizes(
      (_session, paths) => {
        statted += paths.length;
        return Promise.resolve(paths.map(() => 1));
      },
      () => {
        if (posts < 100) post();
      },
    );
    post();
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statted).toBeLessThanOrEqual(MAX_PANEL_ROWS);
    expect(posts).toBeLessThan(100);
    sizes.dispose();
  });
});
