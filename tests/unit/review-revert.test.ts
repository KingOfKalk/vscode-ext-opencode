// SPEC-CHG-07, FR-CHG-04, -05, -19, -20: the revert planner. The targets of the Quick Pick, `/undo`
// and `/redo` (decision 3 of #16), the pre-checks before a revert and before Undo revert (what the
// agent left against the disk and the editors), the files OpenCode does not restore, and how
// OpenCode's calls end. A fake store, client and file system; 0, 1, n and very large of each list.
import * as nodePath from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DiffQuery } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { Json } from '../../src/api/json';
import { limitsForTextSize } from '../../src/review/patch';
import {
  DIFF_READS,
  FILE_READS,
  fileSides,
  type FileNow,
  fromRoot,
  isClean,
  listed,
  MAX_LISTED_FILES,
  type RevertClient,
  RevertPlanner,
} from '../../src/review/revert';
import { RevertGate } from '../../src/review/revertGate';
import type { Message, SessionRecord, ToolPart } from '../../src/store/model';
import { parseFileDiff, parseRevert } from '../../src/store/model';

const SID = 'ses_r';

/** A message ID: OpenCode's ascend, so zero-padded numbers keep their order. */
const id = (n: number) => `msg_${String(n).padStart(5, '0')}`;

/** A whole-file patch as OpenCode (jsdiff) writes it: every line of `before` out, of `after` in. */
function patch(path: string, before: string[], after: string[]): string {
  const head = `Index: ${path}\n${'='.repeat(67)}\n--- ${path}\n+++ ${path}\n`;
  const lines = [...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)];
  const range = (side: readonly string[]) =>
    `${side.length > 0 ? '1' : '0'},${String(side.length)}`;
  return `${head}@@ -${range(before)} +${range(after)} @@\n${lines.join('\n')}\n`;
}

/** A file diff of a turn: `before` → `after`, one line each. */
const change = (path: string, before = 'old', after = 'new'): Json => ({
  file: path,
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch: patch(path, [before], [after]),
});

const write = (path: string, extra: Partial<ToolPart> = {}): ToolPart => ({
  kind: 'tool',
  id: `call_${path}`,
  name: 'write',
  status: 'completed',
  state: 'done',
  input: { filePath: path, content: 'x' },
  time: {},
  ...extra,
});

interface TurnSpec {
  /** The files its steps changed (`step.ended.files`). */
  files?: string[];
  tools?: ToolPart[];
}

/** A history of turns: a user message, an answer step and the idle marker each. */
function history(turns: readonly TurnSpec[]): Message[] {
  return turns.flatMap((turn, index): Message[] => [
    {
      kind: 'user',
      id: id(index * 3 + 1),
      text: `Question ${String(index + 1)}`,
      time: { created: index },
    },
    {
      kind: 'assistant',
      id: id(index * 3 + 2),
      parts: turn.tools ?? [],
      time: { created: index },
      complete: true,
      incomplete: false,
      ...(turn.files ? { files: turn.files } : {}),
    },
    { kind: 'other', id: id(index * 3 + 3), type: 'idle', time: { created: index }, raw: {} },
  ]);
}

/** The user message of turn `index` (0-based). */
const turn = (index: number) => id(index * 3 + 1);

interface World {
  messages: Message[];
  record: SessionRecord;
  busy: boolean;
  snapshots: boolean | undefined;
  /** The turn diffs by the user message of the turn; a child session's by its ID. */
  diffs: Map<string, Json[] | Error>;
  disk: Map<string, FileNow>;
  root: string | undefined;
  connected: boolean;
  /** The turns of the review index: where turns start in messages without `idle` records. */
  starts: string[];
  /** The Git root lookup fails (a file system error). */
  rootFails?: boolean;
  /** The files the user saved in VS Code while a turn ran (`saves.ts`), by the turn's ID. */
  saved?: Map<string, { saved: string[]; more?: number }>;
  /** The files a resync handed to the session (`resyncSaves`, W7): every pre-check counts them. */
  resyncSaves?: { saved: string[]; more?: number };
  /** `opencode.diff.maxTextSizeKB`; unset: the default. */
  maxTextSizeKB?: number;
}

function worldOf(turns: readonly TurnSpec[] = []): World {
  return {
    messages: history(turns),
    record: {
      id: SID,
      directory: '/work',
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      archived: false,
      metadata: {},
      time: { created: 0, updated: 0 },
    },
    busy: false,
    snapshots: true,
    diffs: new Map(),
    disk: new Map(),
    root: '/work',
    connected: true,
    starts: [],
  };
}

function setup(world: World, gate?: RevertGate) {
  const log = { debug: vi.fn<(m: string) => void>(), warn: vi.fn<(m: string) => void>() };
  const reads = { diffs: 0, files: 0, maxDiffs: 0, maxFiles: 0, diffCalls: [] as string[] };
  const client = {
    sessionDiff: vi.fn(async (sessionID: string, query: DiffQuery) => {
      const key = query.from ?? sessionID;
      reads.diffCalls.push(key);
      reads.diffs++;
      reads.maxDiffs = Math.max(reads.maxDiffs, reads.diffs);
      await Promise.resolve();
      reads.diffs--;
      const found = world.diffs.get(key);
      if (found instanceof Error) throw found;
      return found ?? [];
    }),
    revertStage: vi.fn<RevertClient['revertStage']>(() => Promise.resolve(undefined)),
    revertClear: vi.fn<RevertClient['revertClear']>(() => Promise.resolve()),
    revertCommit: vi.fn<RevertClient['revertCommit']>(() => Promise.resolve()),
  } satisfies RevertClient;
  const planner = new RevertPlanner({
    store: {
      session: (sessionID) => (sessionID === SID ? world.record : undefined),
      messages: (sessionID) => (sessionID === SID ? world.messages : []),
      treeBusy: () => world.busy,
      snapshots: () => world.snapshots,
      reviewTurns: () => [
        ...world.starts.filter((start) => !world.saved?.has(start)).map((start) => ({ id: start })),
        ...[...(world.saved ?? [])].map(([start, { saved, more }]) => ({
          id: start,
          saved: new Set(saved),
          ...(more === undefined ? {} : { savedMore: more }),
        })),
      ],
      looseSaves: () =>
        world.resyncSaves
          ? [
              {
                saved: new Set(world.resyncSaves.saved),
                ...(world.resyncSaves.more === undefined
                  ? {}
                  : { savedMore: world.resyncSaves.more }),
              },
            ]
          : [],
      // As the store does: the answer's revert at once.
      applyStagedRevert: (_sessionID, staged) => {
        const revert = parseRevert(staged);
        if (revert) world.record.revert = revert;
      },
      // As the store does: the 204 of `DELETE …/revert` clears it at once (#354).
      applyClearedRevert: () => {
        delete world.record.revert;
      },
    },
    client: () => (world.connected ? client : undefined),
    files: {
      root: () =>
        world.rootFails ? Promise.reject(new Error('EACCES')) : Promise.resolve(world.root),
      read: async (_root, path) => {
        reads.files++;
        reads.maxFiles = Math.max(reads.maxFiles, reads.files);
        await Promise.resolve();
        reads.files--;
        return world.disk.get(path) ?? { state: 'missing' };
      },
    },
    log,
    maxTextSizeKB: () => world.maxTextSizeKB,
    ...(gate ? { gate } : {}),
  });
  return { planner, client, log, reads };
}

const text = (value: string, dirty = false): FileNow => ({ state: 'text', text: value, dirty });

/** Stages a revert in the world, as `session.revert.staged` would (with its snapshot). */
function stage(world: World, messageID: string, files: Json[] = [], snapshot = true): void {
  world.record.revert = {
    messageID,
    files: files.map(parseFileDiff).filter((file) => file !== undefined),
    ...(snapshot ? { snapshot: 'snap_1' } : {}),
  };
}

describe('revert targets, /undo and /redo (SPEC-CHG-07, decision 3 of #16)', () => {
  it('has no target in an empty session (0)', () => {
    const { planner } = setup(worldOf());
    expect(planner.targets(SID)).toEqual([]);
    expect(planner.undoTarget(SID)).toBeUndefined();
    expect(planner.redoTarget(SID)).toBeUndefined();
    expect(planner.targets('ses_unknown')).toEqual([]);
  });

  it('offers the one user message of a single turn (1)', () => {
    const world = worldOf([{}]);
    const { planner } = setup(world);
    expect(planner.targets(SID)).toEqual([
      { id: turn(0), text: 'Question 1', at: 0, reverted: false },
    ]);
    expect(planner.undoTarget(SID)).toBe(turn(0));
    stage(world, turn(0));
    expect(planner.undoTarget(SID)).toBeUndefined();
    expect(planner.redoTarget(SID)).toEqual({ kind: 'clear' });
  });

  it('steps back with /undo and forward with /redo over three turns (n)', () => {
    const world = worldOf([{}, {}, {}]);
    const { planner } = setup(world);
    const undone: string[] = [];
    for (;;) {
      const next = planner.undoTarget(SID);
      if (next === undefined) break;
      undone.push(next);
      stage(world, next);
    }
    expect(undone).toEqual([turn(2), turn(1), turn(0)]);
    expect(planner.targets(SID).every((target) => target.reverted)).toBe(true);
    const redone: string[] = [];
    for (;;) {
      const next = planner.redoTarget(SID);
      if (next === undefined) break;
      if (next.kind === 'clear') {
        redone.push('clear');
        delete world.record.revert;
      } else {
        redone.push(next.id);
        stage(world, next.id);
      }
    }
    expect(redone).toEqual([turn(1), turn(2), 'clear']);
    expect(planner.redoTarget(SID)).toBeUndefined();
  });

  it('lists 100 turns newest first, those from the boundary on marked reverted (very large)', () => {
    const world = worldOf(Array.from({ length: 100 }, () => ({})));
    const { planner } = setup(world);
    stage(world, turn(50));
    const targets = planner.targets(SID);
    expect(targets).toHaveLength(100);
    expect(targets[0]?.id).toBe(turn(99));
    expect(targets[99]?.id).toBe(turn(0));
    expect(targets.filter((target) => target.reverted)).toHaveLength(50);
    expect(planner.undoTarget(SID)).toBe(turn(49));
    expect(planner.redoTarget(SID)).toEqual({ kind: 'stage', id: turn(51) });
  });

  it('takes only user messages the store lists as a target', () => {
    const { planner } = setup(worldOf([{}]));
    expect(planner.isTarget(SID, turn(0))).toBe(true);
    expect(planner.isTarget(SID, id(2))).toBe(false);
    expect(planner.isTarget(SID, 'msg_forged')).toBe(false);
    expect(planner.isTarget('ses_other', turn(0))).toBe(false);
  });
});

describe('the pre-check of a revert (FR-CHG-19)', () => {
  it('finds nothing when the files are as the agent left them', async () => {
    const world = worldOf([{ files: ['a.ts'] }]);
    world.diffs.set(turn(0), [change('a.ts')]);
    world.disk.set('a.ts', text('new\n'));
    const { planner, client } = setup(world);
    const check = await planner.checkRevert(SID, turn(0));
    expect(check).toEqual({ changed: [], unchecked: [], notRestored: [], snapshotsOff: false });
    expect(isClean(check)).toBe(true);
    expect(client.sessionDiff).toHaveBeenCalledWith(SID, { from: turn(0) }, undefined);
  });

  it('reads no diff of a turn before the target', async () => {
    const world = worldOf([{ files: ['a.ts'] }, { files: ['b.ts'] }]);
    world.diffs.set(turn(1), [change('b.ts')]);
    world.disk.set('b.ts', text('new\n'));
    const { planner, reads } = setup(world);
    expect(isClean(await planner.checkRevert(SID, turn(1)))).toBe(true);
    expect(reads.diffCalls).toEqual([turn(1)]);
  });

  it('names a file the user edited, one with unsaved changes, and one deleted', async () => {
    const world = worldOf([{ files: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] }]);
    world.diffs.set(turn(0), [change('d.ts'), change('c.ts'), change('b.ts'), change('a.ts')]);
    world.disk.set('a.ts', text('mine\n'));
    world.disk.set('b.ts', text('new\n', true));
    world.disk.set('d.ts', text('new\n'));
    const { planner } = setup(world);
    const check = await planner.checkRevert(SID, turn(0));
    expect(check.changed).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(isClean(check)).toBe(false);
  });

  it('compares the last turn that changed a file, an added and a deleted file', async () => {
    const world = worldOf([{ files: ['a.ts', 'n.ts'] }, { files: ['a.ts', 'gone.ts'] }]);
    world.diffs.set(turn(0), [
      change('a.ts', 'v0', 'v1'),
      {
        file: 'n.ts',
        status: 'added',
        additions: 1,
        deletions: 0,
        patch: patch('n.ts', [], ['n']),
      },
    ]);
    world.diffs.set(turn(1), [
      change('a.ts', 'v1', 'v2'),
      {
        file: 'gone.ts',
        status: 'deleted',
        additions: 0,
        deletions: 1,
        patch: patch('gone.ts', ['g'], []),
      },
    ]);
    world.disk.set('a.ts', text('v2\n'));
    world.disk.set('n.ts', text('n\n'));
    const { planner } = setup(world);
    expect(isClean(await planner.checkRevert(SID, turn(0)))).toBe(true);
    world.disk.set('gone.ts', text('back\n'));
    expect((await planner.checkRevert(SID, turn(0))).changed).toEqual(['gone.ts']);
  });

  it('cannot compare a binary file, one past the 10 MB cap, a link out and a diff not read', async () => {
    const world = worldOf([{ files: ['bin.png', 'big.txt', 'link'] }, { files: ['lost.ts'] }]);
    world.diffs.set(turn(0), [
      { file: 'bin.png', status: 'modified', additions: 0, deletions: 0, patch: '' },
      {
        file: 'big.txt',
        status: 'modified',
        additions: 900_000,
        deletions: 1,
        patch: 'Index: big.txt\n',
      },
      change('link'),
    ]);
    world.diffs.set(turn(1), new OpenCodeError(500, 'UnknownError', 'boom', undefined));
    world.disk.set('link', { state: 'unreadable' });
    const { planner, log } = setup(world);
    const check = await planner.checkRevert(SID, turn(0));
    expect(check.changed).toEqual([]);
    expect(check.unchecked).toEqual(['big.txt', 'bin.png', 'link', 'lost.ts']);
    expect(isClean(check)).toBe(false);
    // Logs name the session and counts, never a path.
    for (const [message] of log.debug.mock.calls) expect(message).not.toMatch(/lost\.ts|big\.txt/);
  });

  it('compares a symbolic link by its target', async () => {
    const world = worldOf([{ files: ['l'] }]);
    world.diffs.set(turn(0), [change('l', 'old', 'target')]);
    world.disk.set('l', { state: 'link', target: 'target\n' });
    const { planner } = setup(world);
    expect((await planner.checkRevert(SID, turn(0))).changed).toEqual([]);
  });

  it('names 30 changed files in path order (n)', async () => {
    const paths = Array.from(
      { length: 30 },
      (_, index) => `src/f${String(index).padStart(2, '0')}.ts`,
    );
    const world = worldOf([{ files: paths }]);
    world.diffs.set(
      turn(0),
      [...paths].reverse().map((path) => change(path)),
    );
    for (const path of paths) world.disk.set(path, text('mine\n'));
    const { planner } = setup(world);
    expect((await planner.checkRevert(SID, turn(0))).changed).toEqual(paths);
  });

  it('checks 500 files, reading at most FILE_READS at once (very large)', async () => {
    const paths = Array.from({ length: 500 }, (_, index) => `f${String(index).padStart(3, '0')}`);
    const world = worldOf([{ files: paths }]);
    world.diffs.set(
      turn(0),
      paths.map((path) => change(path)),
    );
    paths.forEach((path, index) =>
      world.disk.set(path, text(index % 2 === 0 ? 'mine\n' : 'new\n')),
    );
    const { planner, reads } = setup(world);
    const check = await planner.checkRevert(SID, turn(0));
    expect(check.changed).toHaveLength(250);
    expect(reads.maxFiles).toBeLessThanOrEqual(FILE_READS);
    expect(reads.maxFiles).toBeGreaterThan(1);
  });

  it('reads the diffs of 100 turns at most DIFF_READS at once (very large)', async () => {
    const world = worldOf(Array.from({ length: 100 }, () => ({ files: ['a.ts'] })));
    for (let index = 0; index < 100; index++) {
      world.diffs.set(turn(index), [change('a.ts', `v${String(index)}`, `v${String(index + 1)}`)]);
    }
    world.disk.set('a.ts', text('v100\n'));
    const { planner, reads } = setup(world);
    expect(isClean(await planner.checkRevert(SID, turn(0)))).toBe(true);
    expect(reads.diffCalls).toHaveLength(100);
    expect(reads.maxDiffs).toBeLessThanOrEqual(DIFF_READS);
  });

  it('says no file is restored only when OpenCode says so: snapshots off, a revert without its snapshot', async () => {
    const world = worldOf([{ files: ['a.ts'] }, { files: ['b.ts'] }]);
    world.diffs.set(turn(1), [change('b.ts')]);
    stage(world, turn(1), [change('b.ts')], false);
    world.disk.set('b.ts', text('old\n'));
    const { planner } = setup(world);
    expect((await planner.checkRevert(SID, turn(0))).snapshotsOff).toBe(true);
    delete world.record.revert;
    world.snapshots = false;
    world.diffs.set(turn(0), [change('a.ts')]);
    world.disk.set('a.ts', text('new\n'));
    const check = await planner.checkRevert(SID, turn(0));
    expect(check.snapshotsOff).toBe(true);
    expect(check.notRestored).toEqual([]);
  });

  it('names files OpenCode does not restore: untracked writes and a subagent’s files', async () => {
    const world = worldOf([
      {
        files: ['src/a.ts'],
        tools: [
          write('src/a.ts'),
          write('/outside/x.ts'),
          write('ignored.log'),
          write('failed.ts', { status: 'error' }),
          {
            ...write('child'),
            name: 'subagent',
            input: {},
            metadata: { sessionID: 'ses_child' },
          },
        ],
      },
    ]);
    world.diffs.set(turn(0), [change('src/a.ts')]);
    world.diffs.set('ses_child', [change('src/a.ts'), change('lib/c.ts')]);
    world.disk.set('src/a.ts', text('new\n'));
    const { planner } = setup(world);
    const check = await planner.checkRevert(SID, turn(0));
    expect(check.changed).toEqual([]);
    expect(check.notRestored).toEqual(['/outside/x.ts', 'ignored.log', 'lib/c.ts']);
  });

  it('starts at a staged boundary before the target: a move later restores from it', async () => {
    const world = worldOf([{ files: ['a.ts'] }, { files: ['b.ts'] }, { files: ['c.ts'] }]);
    world.diffs.set(turn(0), [change('a.ts')]);
    world.diffs.set(turn(1), [change('b.ts')]);
    world.diffs.set(turn(2), [change('c.ts')]);
    stage(world, turn(1), [change('b.ts'), change('c.ts')]);
    // Restored by the staged revert: their "before" is what the disk should hold.
    world.disk.set('b.ts', text('old\n'));
    world.disk.set('c.ts', text('mine\n'));
    const { planner, reads } = setup(world);
    const check = await planner.checkRevert(SID, turn(2));
    expect(reads.diffCalls).toEqual([turn(1), turn(2)]);
    expect(check.changed).toEqual(['c.ts']);
  });

  it('tells the turns sent since the history was read apart by the review index', async () => {
    // Messages reduced from events: no `idle` record between the turns; a steered message joins.
    const world = worldOf([{ files: ['a.ts'] }, { files: ['a.ts'] }, { files: ['b.ts'] }]);
    world.messages = world.messages.filter(
      (message) => message.kind !== 'other' || message.type !== 'idle',
    );
    world.starts = [turn(0), turn(2)];
    world.diffs.set(turn(0), [change('a.ts', 'v0', 'v2')]);
    world.diffs.set(turn(2), [change('b.ts')]);
    world.disk.set('a.ts', text('v2\n'));
    world.disk.set('b.ts', text('new\n'));
    const { planner, reads } = setup(world);
    expect(isClean(await planner.checkRevert(SID, turn(0)))).toBe(true);
    expect(reads.diffCalls).toEqual([turn(0), turn(2)]);
    expect(isClean(await planner.checkRevert(SID, turn(2)))).toBe(true);
  });

  it('names a file the user changed between two turns: the revert restores the earliest "before" (P1)', async () => {
    const world = worldOf([{ files: ['a.ts'] }, { files: ['a.ts'] }]);
    world.diffs.set(turn(0), [change('a.ts', 'v0', 'v1')]);
    // The user edited it to "mine" before turn 2; turn 2 started from there.
    world.diffs.set(turn(1), [change('a.ts', 'mine', 'v2')]);
    world.disk.set('a.ts', text('v2\n'));
    const { planner } = setup(world);
    expect(await planner.checkRevert(SID, turn(0))).toEqual({
      changed: ['a.ts'],
      unchecked: [],
      notRestored: [],
      snapshotsOff: false,
    });
    // A revert of turn 2 only restores "mine": nothing is lost.
    expect(isClean(await planner.checkRevert(SID, turn(1)))).toBe(true);
  });

  it('cannot compare a file between two turns whose side is not known (n: 3 turns)', async () => {
    const world = worldOf([{ files: ['a.ts', 'b.ts'] }, { files: ['b.ts'] }, { files: ['a.ts'] }]);
    world.diffs.set(turn(0), [change('a.ts', 'v0', 'v1'), change('b.ts', 'b0', 'b1')]);
    world.diffs.set(turn(1), [
      { file: 'b.ts', status: 'modified', additions: 0, deletions: 0, patch: '' },
    ]);
    world.diffs.set(turn(2), [change('a.ts', 'v1', 'v2')]);
    world.disk.set('a.ts', text('v2\n'));
    const { planner } = setup(world);
    const check = await planner.checkRevert(SID, turn(0));
    expect(check.changed).toEqual([]);
    expect(check.unchecked).toEqual(['b.ts']);
  });

  it('finds one edit between turn 50 and 51 of 100 turns (very large)', async () => {
    const world = worldOf(Array.from({ length: 100 }, () => ({ files: ['a.ts'] })));
    for (let index = 0; index < 100; index++) {
      const before = index === 50 ? 'mine' : `v${String(index)}`;
      world.diffs.set(turn(index), [change('a.ts', before, `v${String(index + 1)}`)]);
    }
    world.disk.set('a.ts', text('v100\n'));
    const { planner } = setup(world);
    expect((await planner.checkRevert(SID, turn(0))).changed).toEqual(['a.ts']);
    expect(isClean(await planner.checkRevert(SID, turn(50)))).toBe(true);
  });

  it('cannot compare a file the steps changed that the turn diff does not list (changed and changed back, P2)', async () => {
    const world = worldOf([{ files: ['a.ts'] }]);
    world.diffs.set(turn(0), []);
    world.disk.set('a.ts', text('mine\n'));
    const { planner } = setup(world);
    const check = await planner.checkRevert(SID, turn(0));
    expect(check.unchecked).toEqual(['a.ts']);
    expect(isClean(check)).toBe(false);
  });

  it('names 30 files the steps changed and the diff does not list (n)', async () => {
    const paths = Array.from({ length: 30 }, (_, index) => `f${String(index).padStart(2, '0')}`);
    const world = worldOf([{ files: [...paths, 'listed.ts'] }]);
    world.diffs.set(turn(0), [change('listed.ts')]);
    world.disk.set('listed.ts', text('new\n'));
    const { planner } = setup(world);
    expect((await planner.checkRevert(SID, turn(0))).unchecked).toEqual(paths);
  });

  it('cannot compare a file a staged revert restored whose turn is on a page not loaded (P3, /redo)', async () => {
    // The boundary is on turn 1, on a page of the history not loaded: turns 2 and 3 are.
    const world = worldOf([{ files: ['old.ts'] }, { files: ['b.ts'] }, { files: ['c.ts'] }]);
    world.messages = world.messages.slice(3);
    world.diffs.set(turn(1), [change('b.ts')]);
    world.diffs.set(turn(2), [change('c.ts')]);
    stage(world, turn(0), [change('old.ts'), change('b.ts'), change('c.ts')]);
    world.disk.set('old.ts', text('mine\n'));
    world.disk.set('b.ts', text('old\n'));
    world.disk.set('c.ts', text('old\n'));
    const { planner } = setup(world);
    expect(planner.redoTarget(SID)).toEqual({ kind: 'stage', id: turn(1) });
    const check = await planner.checkRevert(SID, turn(1));
    expect(check.changed).toEqual([]);
    expect(check.unchecked).toEqual(['old.ts']);
  });

  it('names every file as not compared when no Git root is found; snapshots are not off for that (P4, P5)', async () => {
    const world = worldOf([{ files: ['a.ts', 'b.ts'] }]);
    world.diffs.set(turn(0), [change('a.ts'), change('b.ts')]);
    world.root = undefined;
    const { planner, log } = setup(world);
    const none = { changed: [], unchecked: ['a.ts', 'b.ts'], notRestored: [], snapshotsOff: false };
    expect(await planner.checkRevert(SID, turn(0))).toEqual(none);
    // The files OpenCode does not restore are not looked for then: the log says so.
    expect(log.debug).toHaveBeenCalledWith(
      `No Git root for the pre-check of session ${SID}: no file is compared, and files OpenCode does not restore are not looked for`,
    );
    // P5: a session without a folder; a lookup that fails.
    delete world.record.directory;
    expect(await planner.checkRevert(SID, turn(0))).toEqual(none);
    world.record.directory = '/work';
    world.root = '/work';
    world.rootFails = true;
    expect(await planner.checkRevert(SID, turn(0))).toEqual(none);
    // Undo revert (P4): the files of the revert, not compared.
    stage(world, turn(0), [change('a.ts')]);
    expect(await planner.checkUndo(SID)).toEqual({ ...none, unchecked: ['a.ts'] });
  });

  it('stops once its signal is aborted', async () => {
    const paths = Array.from({ length: 500 }, (_, index) => `f${String(index).padStart(3, '0')}`);
    const world = worldOf([{ files: paths }]);
    world.diffs.set(
      turn(0),
      paths.map((path) => change(path)),
    );
    const { planner, client } = setup(world);
    const controller = new AbortController();
    controller.abort();
    await expect(planner.checkRevert(SID, turn(0), controller.signal)).rejects.toThrow();
    expect(client.sessionDiff).not.toHaveBeenCalled();
  });

  it('compares files of several MB by their digests', async () => {
    const big = 'x'.repeat(4 * 1024 * 1024);
    const world = worldOf([{ files: ['big.txt'] }]);
    world.diffs.set(turn(0), [change('big.txt', 'old', big)]);
    world.disk.set('big.txt', text(`${big}\n`));
    // Within the bounds of the largest opencode.diff.maxTextSizeKB.
    world.maxTextSizeKB = 10_240;
    const { planner } = setup(world);
    expect(isClean(await planner.checkRevert(SID, turn(0)))).toBe(true);
    world.disk.set('big.txt', text(`${big}y\n`));
    expect((await planner.checkRevert(SID, turn(0))).changed).toEqual(['big.txt']);
    // Past the bounds of the default (512 KB): not parsed, so not compared (very large).
    delete world.maxTextSizeKB;
    world.disk.set('big.txt', text(`${big}\n`));
    expect(await planner.checkRevert(SID, turn(0))).toMatchObject({
      changed: [],
      unchecked: ['big.txt'],
    });
  });

  describe('the bounds of opencode.diff.maxTextSizeKB (review of #256)', () => {
    const lines = (n: number, tag: string) =>
      Array.from({ length: n }, (_, index) => `${tag} ${String(index)}`);
    /** A file of `n` lines, every one changed. */
    const rewritten = (path: string, n: number): Json => ({
      file: path,
      status: 'modified',
      additions: n,
      deletions: n,
      patch: patch(path, lines(n, 'old'), lines(n, 'new')),
    });
    const afterOf = (n: number) => text(`${lines(n, 'new').join('\n')}\n`);
    const sidesOf = (raw: Json, kb?: number) => {
      const diff = parseFileDiff(raw);
      if (!diff) throw new Error('no diff');
      return fileSides(diff, limitsForTextSize(kb));
    };

    it('parses a patch within the bounds, and refuses one past them without parsing it', () => {
      // 1 KB: at most 3,072 lines and 69,632 units; 2,000 lines changed are 4,005 patch lines.
      expect(sidesOf(rewritten('one.txt', 1), 1).after).toEqual({ known: true, text: 'new 0\n' });
      expect(sidesOf(rewritten('large.txt', 2_000), 1)).toEqual({
        before: { known: false },
        after: { known: false },
      });
      expect(sidesOf(rewritten('large.txt', 2_000)).after).toMatchObject({ known: true });
      // A patch of more units than the bounds, in few lines: refused before it is split.
      const long = {
        ...rewritten('long.txt', 1),
        patch: patch('long.txt', ['o'], ['x'.repeat(70_000)]),
      };
      expect(sidesOf(long, 1).after).toEqual({ known: false });
      expect(sidesOf(long).after).toMatchObject({ known: true });
    });

    it('names only the files whose patch is past the bounds as not compared (0, 1, n)', async () => {
      const paths = ['a.txt', 'b.txt', 'large.txt'];
      const world = worldOf([{ files: paths }]);
      world.diffs.set(turn(0), [
        rewritten('a.txt', 1),
        rewritten('b.txt', 3),
        rewritten('large.txt', 2_000),
      ]);
      world.disk.set('a.txt', afterOf(1));
      world.disk.set('b.txt', afterOf(3));
      world.disk.set('large.txt', afterOf(2_000));
      const { planner } = setup(world);
      // The default (512 KB): every patch is within the bounds (0 past them).
      expect(isClean(await planner.checkRevert(SID, turn(0)))).toBe(true);
      // 1 KB: one patch is past them (1 of n).
      world.maxTextSizeKB = 1;
      expect(await planner.checkRevert(SID, turn(0))).toMatchObject({
        changed: [],
        unchecked: ['large.txt'],
      });
      // A change the user made to that file is named all the same (as not compared).
      world.disk.set('large.txt', text('mine\n'));
      expect(await planner.checkRevert(SID, turn(0))).toMatchObject({
        changed: [],
        unchecked: ['large.txt'],
      });
    });
  });

  it('returns an empty check for an unknown session', async () => {
    const { planner } = setup(worldOf());
    expect(isClean(await planner.checkRevert('ses_unknown', 'msg_x'))).toBe(true);
  });
});

describe('the files the user saved while a turn ran (FR-CHG-19, C1b of the verification of #247)', () => {
  /** A turn whose diff lists `files`, each on disk as the agent's "after" (the step's snapshot). */
  function saving(turns: number, files: (index: number) => string[]): World {
    const world = worldOf(Array.from({ length: turns }, (_, index) => ({ files: files(index) })));
    for (let index = 0; index < turns; index++) {
      world.diffs.set(
        turn(index),
        files(index).map((path) => change(path)),
      );
      for (const path of files(index)) world.disk.set(path, text('new\n'));
    }
    world.saved = new Map();
    return world;
  }

  it('finds nothing without a save (0)', async () => {
    const world = saving(1, () => ['one.txt', 'notes.txt']);
    world.saved?.set(turn(0), { saved: [] });
    const { planner } = setup(world);
    expect(isClean(await planner.checkRevert(SID, turn(0)))).toBe(true);
  });

  it('names a file saved while a tool call ran, which the step snapshot took in as the agent’s (1)', async () => {
    // C1b: the diff lists notes.txt with the user's text as "after", and the disk has it.
    const world = saving(1, () => ['one.txt', 'notes.txt']);
    world.saved?.set(turn(0), { saved: ['notes.txt'] });
    const { planner } = setup(world);
    const check = await planner.checkRevert(SID, turn(0));
    expect(check).toEqual({
      changed: ['notes.txt'],
      unchecked: [],
      notRestored: [],
      snapshotsOff: false,
    });
    expect(isClean(check)).toBe(false);
  });

  it('names the saves of the reverted turns only, and only files the revert restores (n)', async () => {
    const world = saving(3, (index) =>
      Array.from({ length: 10 }, (_, i) => `t${String(index)}/f${String(i)}.ts`),
    );
    for (let index = 0; index < 3; index++) {
      world.saved?.set(turn(index), {
        saved: [`t${String(index)}/f0.ts`, `t${String(index)}/f1.ts`, 'untouched.txt'],
      });
    }
    const { planner } = setup(world);
    // A revert to turn 1: the saves of turn 0 are not at stake; untouched.txt is not restored.
    const check = await planner.checkRevert(SID, turn(1));
    expect(check.changed).toEqual(['t1/f0.ts', 't1/f1.ts', 't2/f0.ts', 't2/f1.ts']);
    expect(check.unchecked).toEqual([]);
  });

  it('names 1,000 saved files (very large)', async () => {
    const files = Array.from({ length: 1_000 }, (_, i) => `f${String(i).padStart(4, '0')}.ts`);
    const world = saving(1, () => files);
    world.saved?.set(turn(0), { saved: files });
    const { planner } = setup(world);
    expect((await planner.checkRevert(SID, turn(0))).changed).toEqual(files);
  });

  it('cannot compare the other files at stake when a turn had more saves than it kept', async () => {
    const world = saving(2, (index) => [`a${String(index)}.ts`, `b${String(index)}.ts`]);
    world.saved?.set(turn(1), { saved: ['a1.ts'], more: 1 });
    const { planner } = setup(world);
    const check = await planner.checkRevert(SID, turn(0));
    expect(check.changed).toEqual(['a1.ts']);
    expect(check.unchecked).toEqual(['a0.ts', 'b0.ts', 'b1.ts']);
  });

  it('names a save of a turn the extension saw only in the middle (not named yet)', async () => {
    const world = saving(1, () => ['notes.txt']);
    world.saved?.set('', { saved: ['notes.txt'] });
    const { planner } = setup(world);
    expect((await planner.checkRevert(SID, turn(0))).changed).toEqual(['notes.txt']);
  });

  it('does not count a save for Undo revert: it puts back the turn’s "after", the user’s save', async () => {
    const world = saving(1, () => ['notes.txt']);
    world.saved?.set(turn(0), { saved: ['notes.txt'] });
    stage(world, turn(0), [change('notes.txt')]);
    world.disk.set('notes.txt', text('old\n'));
    const { planner } = setup(world);
    expect(isClean(await planner.checkUndo(SID))).toBe(true);
  });

  describe('the saves a resync handed to the session (W7 of verify 3 of #247)', () => {
    it('names none without such saves (0)', async () => {
      const world = saving(2, (index) => [`f${String(index)}.ts`]);
      world.resyncSaves = { saved: [] };
      const { planner } = setup(world);
      expect(isClean(await planner.checkRevert(SID, turn(1)))).toBe(true);
    });

    it('names such a save for a revert to any turn that restores the file (1)', async () => {
      // Kept with no turn: turn 0 had it while the stream was down, turn 1 ran then.
      const world = saving(2, (index) => (index === 0 ? ['a.ts'] : ['notes.txt']));
      world.resyncSaves = { saved: ['notes.txt'] };
      const { planner } = setup(world);
      expect((await planner.checkRevert(SID, turn(1))).changed).toEqual(['notes.txt']);
      expect((await planner.checkRevert(SID, turn(0))).changed).toEqual(['notes.txt']);
    });

    it('names 1,000 of them, only those the revert restores (n, very large)', async () => {
      const files = Array.from({ length: 1_000 }, (_, i) => `f${String(i).padStart(4, '0')}.ts`);
      const world = saving(2, (index) => (index === 0 ? files.slice(0, 500) : files.slice(500)));
      world.resyncSaves = { saved: files };
      const { planner } = setup(world);
      expect((await planner.checkRevert(SID, turn(1))).changed).toEqual(files.slice(500));
      expect((await planner.checkRevert(SID, turn(0))).changed).toEqual(files);
    });

    it('cannot compare the other files at stake past the cap (1,001)', async () => {
      const world = saving(2, (index) => [`a${String(index)}.ts`, `b${String(index)}.ts`]);
      world.resyncSaves = { saved: ['a1.ts'], more: 1 };
      const { planner } = setup(world);
      const check = await planner.checkRevert(SID, turn(1));
      expect(check.changed).toEqual(['a1.ts']);
      expect(check.unchecked).toEqual(['b1.ts']);
    });

    it('does not count them for Undo revert', async () => {
      const world = saving(1, () => ['notes.txt']);
      world.resyncSaves = { saved: ['notes.txt'] };
      stage(world, turn(0), [change('notes.txt')]);
      world.disk.set('notes.txt', text('old\n'));
      const { planner } = setup(world);
      expect(isClean(await planner.checkUndo(SID))).toBe(true);
    });
  });
});

describe('CRLF line ends (C2 of the verification of #247)', () => {
  it('does not name a CRLF file whose snapshot has LF (`.gitattributes` text), nor the other way', async () => {
    const world = worldOf([{ files: ['crlf.txt', 'lf.txt', 'mixed.txt'] }]);
    world.diffs.set(turn(0), [
      {
        file: 'crlf.txt',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: patch('crlf.txt', ['one', 'two'], ['one', 'deux']),
      },
      {
        file: 'lf.txt',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: patch('lf.txt', ['one\r', 'two\r'], ['one\r', 'deux\r']),
      },
      change('mixed.txt'),
    ]);
    world.disk.set('crlf.txt', text('one\r\ndeux\r\n'));
    world.disk.set('lf.txt', text('one\ndeux\n'));
    world.disk.set('mixed.txt', text('new\r\n'));
    const { planner } = setup(world);
    expect(await planner.checkRevert(SID, turn(0))).toEqual({
      changed: [],
      unchecked: [],
      notRestored: [],
      snapshotsOff: false,
    });
  });

  it('still names a real change in a CRLF file, and unsaved changes in one', async () => {
    const world = worldOf([{ files: ['a.txt', 'b.txt'] }]);
    world.diffs.set(turn(0), [
      {
        file: 'a.txt',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: patch('a.txt', ['one', 'two'], ['one', 'deux']),
      },
      change('b.txt'),
    ]);
    world.disk.set('a.txt', text('one\r\nmine\r\n'));
    world.disk.set('b.txt', text('new\r\n', true));
    const { planner } = setup(world);
    expect((await planner.checkRevert(SID, turn(0))).changed).toEqual(['a.txt', 'b.txt']);
  });
});

describe('the pre-check of Undo revert (decision 11 of #16)', () => {
  it('finds nothing without a staged revert (0)', async () => {
    const { planner, client } = setup(worldOf([{ files: ['a.ts'] }]));
    expect(isClean(await planner.checkUndo(SID))).toBe(true);
    expect(client.sessionDiff).not.toHaveBeenCalled();
  });

  it('names a file the user changed since the revert, and one the diffs do not list', async () => {
    const world = worldOf([{ files: ['a.ts'] }, { files: ['b.ts'] }]);
    world.diffs.set(turn(1), [change('b.ts')]);
    stage(world, turn(1), [change('b.ts'), change('other.ts')]);
    world.disk.set('b.ts', text('old\n'));
    const { planner } = setup(world);
    let check = await planner.checkUndo(SID);
    expect(check).toEqual({
      changed: [],
      unchecked: ['other.ts'],
      notRestored: [],
      snapshotsOff: false,
    });
    world.disk.set('b.ts', text('edited after the revert\n'));
    check = await planner.checkUndo(SID);
    expect(check.changed).toEqual(['b.ts']);
  });

  it('compares only the files of the revert: a revert of messages only asks nothing', async () => {
    const world = worldOf([{ files: ['a.ts', 'b.ts'] }]);
    world.diffs.set(turn(0), [change('a.ts'), change('b.ts')]);
    world.disk.set('a.ts', text('mine\n'));
    world.disk.set('b.ts', text('mine\n'));
    stage(world, turn(0), []);
    const { planner, client } = setup(world);
    expect(isClean(await planner.checkUndo(SID))).toBe(true);
    expect(client.sessionDiff).not.toHaveBeenCalled();
    stage(world, turn(0), [change('a.ts')]);
    expect(await planner.checkUndo(SID)).toEqual({
      changed: ['a.ts'],
      unchecked: [],
      notRestored: [],
      snapshotsOff: false,
    });
  });

  it('never says snapshots are off for Undo revert', async () => {
    const world = worldOf([{ files: ['a.ts'] }]);
    stage(world, turn(0));
    world.root = undefined;
    const { planner } = setup(world);
    expect((await planner.checkUndo(SID)).snapshotsOff).toBe(false);
  });
});

describe('OpenCode’s calls (FR-CHG-20)', () => {
  it('hands the answer of the stage to the store: a second /undo right after starts from it', async () => {
    const world = worldOf([{}, {}, {}]);
    const { planner, client } = setup(world);
    client.revertStage.mockResolvedValueOnce({ messageID: turn(2), snapshot: 'snap_1', files: [] });
    expect(await planner.stage(SID, turn(2))).toEqual({ ok: true });
    expect(planner.boundary(SID)).toBe(turn(2));
    expect(planner.undoTarget(SID)).toBe(turn(1));
    // An answer without a boundary changes nothing.
    client.revertStage.mockResolvedValueOnce({ files: [] });
    expect(await planner.stage(SID, turn(1))).toEqual({ ok: true });
    expect(planner.boundary(SID)).toBe(turn(2));
  });

  it('is connected only with a client', () => {
    const world = worldOf([{}]);
    const { planner } = setup(world);
    expect(planner.connected()).toBe(true);
    world.connected = false;
    expect(planner.connected()).toBe(false);
  });

  it('stages, clears and commits', async () => {
    const { planner, client } = setup(worldOf([{}]));
    expect(await planner.stage(SID, turn(0))).toEqual({ ok: true });
    expect(client.revertStage).toHaveBeenCalledWith(SID, turn(0), true);
    expect(await planner.clear(SID)).toEqual({ ok: true });
    expect(client.revertClear).toHaveBeenCalledWith(SID);
    expect(await planner.commit(SID)).toEqual({ ok: true });
    expect(client.revertCommit).toHaveBeenCalledWith(SID);
  });

  it('refuses while the session or a subagent works, without a call', async () => {
    const world = worldOf([{}]);
    world.busy = true;
    const { planner, client } = setup(world);
    expect(planner.blocked(SID)).toBe(true);
    expect(await planner.stage(SID, turn(0))).toEqual({ ok: false, reason: 'busy' });
    expect(await planner.clear(SID)).toEqual({ ok: false, reason: 'busy' });
    expect(client.revertStage).not.toHaveBeenCalled();
    expect(client.revertClear).not.toHaveBeenCalled();
  });

  it('marks the gate from the call to its answer, for stage, clear and commit (#354)', async () => {
    const gate = new RevertGate();
    const { planner, client } = setup(worldOf([{}]), gate);
    const open: (() => void)[] = [];
    const hold = () =>
      new Promise<undefined>((resolve) => {
        open.push(() => resolve(undefined));
      });
    client.revertStage.mockImplementationOnce(hold);
    client.revertClear.mockImplementationOnce(hold);
    client.revertCommit.mockImplementationOnce(hold);
    for (const call of [
      () => planner.stage(SID, turn(0)),
      () => planner.clear(SID),
      () => planner.commit(SID),
    ]) {
      expect(gate.busy(SID)).toBe(false);
      const running = call();
      expect(gate.busy(SID)).toBe(true);
      expect(gate.busy('ses_other')).toBe(false);
      open.shift()?.();
      expect(await running).toEqual({ ok: true });
      expect(gate.busy(SID)).toBe(false);
    }
  });

  it('frees the gate when the call fails, and never marks a call it refuses (#354)', async () => {
    const world = worldOf([{}]);
    const gate = new RevertGate();
    const { planner, client } = setup(world, gate);
    client.revertStage.mockRejectedValueOnce(new OpenCodeError(400, 'BadRequest', 'No', undefined));
    expect(await planner.stage(SID, turn(0))).toMatchObject({ ok: false, reason: 'rejected' });
    expect(gate.busy(SID)).toBe(false);
    world.busy = true;
    expect(await planner.stage(SID, turn(0))).toEqual({ ok: false, reason: 'busy' });
    expect(gate.busy(SID)).toBe(false);
    world.busy = false;
    world.connected = false;
    expect(await planner.stage(SID, turn(0))).toEqual({ ok: false, reason: 'disconnected' });
    expect(gate.busy(SID)).toBe(false);
  });

  it('refuses a call while a message to the session is on its way, without calling OpenCode (#354)', async () => {
    const gate = new RevertGate();
    const { planner, client } = setup(worldOf([{}]), gate);
    const release = await gate.acquire(SID);
    expect(planner.gated(SID)).toBe('sending');
    expect(planner.gated('ses_other')).toBeUndefined();
    expect(await planner.stage(SID, turn(0))).toEqual({ ok: false, reason: 'sending' });
    expect(await planner.clear(SID)).toEqual({ ok: false, reason: 'sending' });
    expect(await planner.commit(SID)).toEqual({ ok: false, reason: 'sending' });
    expect(client.revertStage).not.toHaveBeenCalled();
    expect(client.revertClear).not.toHaveBeenCalled();
    expect(client.revertCommit).not.toHaveBeenCalled();
    expect(gate.busy(SID)).toBe(false);
    release?.();
    expect(planner.gated(SID)).toBeUndefined();
    expect(await planner.stage(SID, turn(0))).toEqual({ ok: true });
  });

  it('a stage that times out says its outcome is not known, and holds the session: a second call is refused as held (#354, review 2)', async () => {
    for (const error of [
      new OpenCodeError(0, 'TimeoutError', 'No answer within 30 s.', undefined),
      new OpenCodeError(0, 'NetworkError', 'fetch failed', undefined),
    ]) {
      const world = worldOf([{}]);
      const gate = new RevertGate({
        store: { session: () => world.record, onDidChange: () => ({ dispose: () => undefined }) },
      });
      const { planner, client, log } = setup(world, gate);
      client.revertStage.mockRejectedValueOnce(error);
      expect(await planner.stage(SID, turn(0))).toEqual({ ok: false, reason: 'unknown' });
      expect(gate.held(SID)).toBe(true);
      expect(gate.calling(SID)).toBe(false);
      expect(planner.gated(SID)).toBe('held');
      expect(await planner.stage(SID, turn(0))).toEqual({ ok: false, reason: 'held' });
      expect(await planner.clear(SID)).toEqual({ ok: false, reason: 'held' });
      expect(log.debug).toHaveBeenCalledWith(`Revert stage of session ${SID} refused: held`);
      expect(client.revertStage).toHaveBeenCalledTimes(1);
      expect(client.revertClear).not.toHaveBeenCalled();
      gate.dispose();
      expect(planner.gated(SID)).toBeUndefined();
    }
  });

  it('a call on its way is pending, and one that OpenCode refused or the extension cancelled is rejected, not unknown (#354)', async () => {
    const world = worldOf([{}]);
    const gate = new RevertGate();
    const { planner, client } = setup(world, gate);
    let answer: () => void = () => undefined;
    client.revertStage.mockImplementationOnce(
      () =>
        new Promise<Json | undefined>((resolve) => {
          answer = () => {
            resolve(undefined);
          };
        }),
    );
    const staging = planner.stage(SID, turn(0));
    expect(planner.gated(SID)).toBe('pending');
    expect(await planner.clear(SID)).toEqual({ ok: false, reason: 'pending' });
    answer();
    expect(await staging).toEqual({ ok: true });
    for (const error of [
      new OpenCodeError(0, 'AbortError', 'Cancelled.', undefined),
      new OpenCodeError(400, 'BadRequest', 'No', undefined),
    ]) {
      client.revertStage.mockRejectedValueOnce(error);
      expect(await planner.stage(SID, turn(0))).toMatchObject({ ok: false, reason: 'rejected' });
      expect(gate.busy(SID)).toBe(false);
    }
  });

  it('without a gate a timeout is rejected as before', async () => {
    const { planner, client } = setup(worldOf([{}]));
    client.revertStage.mockRejectedValueOnce(
      new OpenCodeError(0, 'TimeoutError', 'No answer within 30 s.', undefined),
    );
    expect(await planner.stage(SID, turn(0))).toEqual({
      ok: false,
      reason: 'rejected',
      message: 'No answer within 30 s.',
    });
  });

  it('Undo revert clears the store’s revert with its 204, inside the marked call (review 1 of #354, N8)', async () => {
    const world = worldOf([{}]);
    world.record.revert = { messageID: turn(0), files: [] };
    const gate = new RevertGate();
    const { planner, client } = setup(world, gate);
    let answer: () => void = () => undefined;
    client.revertClear.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          answer = resolve;
        }),
    );
    const clearing = planner.clear(SID);
    expect(world.record.revert).toBeDefined();
    answer();
    // The store has no revert by the time the gate frees: a send that waited commits nothing.
    const freed = gate.acquire(SID).then((release) => {
      expect(world.record.revert).toBeUndefined();
      return release;
    });
    expect(await clearing).toEqual({ ok: true });
    expect(await freed).toBeTypeOf('function');
    expect(world.record.revert).toBeUndefined();
  });

  it('is disconnected without a client', async () => {
    const world = worldOf([{}]);
    world.connected = false;
    const { planner } = setup(world);
    expect(await planner.stage(SID, turn(0))).toEqual({ ok: false, reason: 'disconnected' });
  });

  it('maps 409 to busy and other errors to OpenCode’s message', async () => {
    const { planner, client, log } = setup(worldOf([{}]));
    client.revertStage.mockRejectedValueOnce(
      new OpenCodeError(409, 'SessionBusyError', 'busy', undefined),
    );
    expect(await planner.stage(SID, turn(0))).toEqual({ ok: false, reason: 'busy' });
    client.revertClear.mockRejectedValueOnce(
      new OpenCodeError(400, 'BadRequest', 'No snapshot', undefined),
    );
    expect(await planner.clear(SID)).toEqual({
      ok: false,
      reason: 'rejected',
      message: 'No snapshot',
    });
    expect(log.warn).toHaveBeenCalledWith(`Revert clear of session ${SID} failed: BadRequest`);
  });
});

describe('the helpers', () => {
  it('lists at most MAX_LISTED_FILES names: 0, 1, 20, 21 and 500', () => {
    const names = (n: number) => Array.from({ length: n }, (_, index) => `f${String(index)}`);
    expect(listed([])).toEqual({ shown: [], more: 0 });
    expect(listed(['a'])).toEqual({ shown: ['a'], more: 0 });
    expect(listed(names(MAX_LISTED_FILES)).more).toBe(0);
    expect(listed(names(21))).toEqual({ shown: names(20), more: 1 });
    const many = listed(names(500));
    expect(many.shown).toHaveLength(MAX_LISTED_FILES);
    expect(many.more).toBe(480);
  });

  it('rebuilds the sides of a file from its whole-file patch', () => {
    const of = (raw: Json) => {
      const diff = parseFileDiff(raw);
      if (!diff) throw new Error('no diff');
      return fileSides(diff);
    };
    expect(of(change('a.ts'))).toEqual({
      before: { known: true, text: 'old\n' },
      after: { known: true, text: 'new\n' },
    });
    const unknown = { before: { known: false }, after: { known: false } };
    expect(of({ file: 'b', status: 'modified', additions: 0, deletions: 0, patch: '' })).toEqual(
      unknown,
    );
    expect(
      of({ file: 'c', status: 'modified', additions: 5, deletions: 0, patch: 'Index: c\n' }),
    ).toEqual(unknown);
    expect(
      of({ file: 'e', status: 'added', additions: 0, deletions: 0, patch: 'Index: e\n' }),
    ).toEqual({
      before: { known: true, text: null },
      after: { known: true, text: '' },
    });
    expect(of(change('d', 'old', 'bad\uFFFD'))).toEqual({
      before: { known: true, text: 'old\n' },
      after: { known: false },
    });
  });

  it('makes a tool’s path relative to the Git root', () => {
    expect(fromRoot('/repo', '/repo/pkg', 'src/a.ts')).toBe('pkg/src/a.ts');
    expect(fromRoot('/repo', '/repo/pkg', '/repo/b.ts')).toBe('b.ts');
    expect(fromRoot('/repo', '/repo', '../x.ts')).toBe('/x.ts');
    expect(fromRoot('C:\\repo', 'C:\\repo\\pkg', 'src\\a.ts', nodePath.win32)).toBe('pkg/src/a.ts');
    expect(fromRoot('C:\\repo', 'C:\\repo', 'D:\\x.ts', nodePath.win32)).toBe('D:\\x.ts');
  });
});
