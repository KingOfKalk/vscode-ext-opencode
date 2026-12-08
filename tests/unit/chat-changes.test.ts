// SPEC-CHG-02 per message, FR-CHG-18 (#228): which message ends a turn, what of the review
// manager's list goes under it, and the sizes of binary files, read once each.
import { describe, expect, it, vi } from 'vitest';
import type { Json } from '../../src/api/json';
import {
  ChangeSizes,
  MAX_KEPT_SIZES,
  MAX_SIZE_BATCH,
  MAX_SIZE_READS,
  shownChanges,
  type TurnEnd,
  turnEnds,
} from '../../src/chat/changes';
import type { ViewChange, ViewTurnChanges } from '../../src/chat/protocol';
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
