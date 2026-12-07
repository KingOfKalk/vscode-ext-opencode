// Revert to before a message, Undo revert, `/undo` and `/redo` (SPEC-CHG-07, FR-CHG-04, -05, -19,
// decisions 3, 11 and 12 of #16) through the extension's planner against the released OpenCode
// binaries and the mock LLM: the targets, the pre-checks on real turn diffs (also while a revert
// is staged), stage, clear and commit, a revert another client made, and the commit before a send.
// OpenCode's snapshots need Git: the tests start OpenCode in a fresh repository.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type FileNow, isClean, RevertPlanner, type RevertFiles } from '../../src/review/revert';
import { cleanUp, type Sandbox } from './harness';
import { afterTool, both, fromUser, notAfterTool, type ToolCall } from './mock-llm';
import { closeStacks, connect, idle, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

beforeAll(() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    throw new Error('the revert contract tests need git on PATH: OpenCode snapshots run git');
  }
});

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.name=Contract', '-c', 'user.email=contract@example.invalid', ...args],
    {
      cwd,
      stdio: 'ignore',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    },
  );
}

/** A Git repository in the workspace folder with `a.txt` committed. */
function repo(sandbox: Sandbox): void {
  git(sandbox.work, 'init', '-q', '-b', 'main');
  writeFileSync(join(sandbox.work, 'a.txt'), 'alpha\n');
  git(sandbox.work, 'add', '-A');
  git(sandbox.work, 'commit', '-qm', 'init');
}

function toolTurn(setup: Setup, marker: string, calls: ToolCall[]): void {
  setup.mock.script(
    { kind: 'tools', when: both(fromUser(marker), notAfterTool), calls },
    { kind: 'text', when: both(fromUser(marker), afterTool), text: 'Done.' },
  );
}

const ended = (setup: Setup, id: string, turn: string) => () =>
  setup.store.reviewTurn(id, turn)?.open === false && idle(setup, id)();

async function send(setup: Setup, id: string, text: string): Promise<string> {
  const item = await setup.connection.client?.prompt(id, { text });
  const turn = (item as { id?: unknown } | undefined)?.id;
  if (typeof turn !== 'string') throw new Error('no user message');
  await until('the turn ended', ended(setup, id, turn));
  return turn;
}

/** The workspace folder as the pre-checks read it: the disk, no editors. */
function filesOf(setup: Setup): RevertFiles {
  return {
    root: () => Promise.resolve(setup.sandbox.work),
    read: (root, path): Promise<FileNow> => {
      const file = join(root, ...path.split('/'));
      return Promise.resolve(
        existsSync(file)
          ? { state: 'text', text: readFileSync(file, 'utf8'), dirty: false }
          : { state: 'missing' },
      );
    },
  };
}

function plannerOf(setup: Setup): RevertPlanner {
  return new RevertPlanner({
    store: setup.store,
    client: () => (setup.connection.state === 'connected' ? setup.connection.client : undefined),
    files: filesOf(setup),
    log: { debug: () => {}, warn: (message) => setup.lines.push(`warn ${message}`) },
  });
}

const read = (setup: Setup, path: string): string | null => {
  const file = join(setup.sandbox.work, path);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
};

describe.each(TARGETS)('OpenCode $version: revert and undo revert', ({ binary, version }) => {
  it('pre-checks, stages, steps with /undo and /redo, undoes and commits (SPEC-CHG-07, FR-CHG-04, -05, -19)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store } = setup;
    const planner = plannerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'T1', [
      { name: 'write', args: { path: 'one.txt', content: 'one\n' } },
      { name: 'edit', args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' } },
    ]);
    const t1 = await send(setup, id, 'T1 two files');
    toolTurn(setup, 'T2', [
      { name: 'write', args: { path: 'two.txt', content: 'two\n' } },
      { name: 'edit', args: { path: 'a.txt', oldString: 'beta', newString: 'gamma' } },
    ]);
    const t2 = await send(setup, id, 'T2 two more');

    // The targets: the user messages, newest first; /undo starts at the last one.
    expect(planner.targets(id).map((target) => target.id)).toEqual([t2, t1]);
    expect(planner.undoTarget(id)).toBe(t2);
    expect(planner.redoTarget(id)).toBeUndefined();

    // As the agent left them: no modal. A file the user changed is named before anything changes.
    expect(await planner.checkRevert(id, t1)).toEqual({
      changed: [],
      unchecked: [],
      notRestored: [],
      snapshotsOff: false,
    });
    writeFileSync(join(setup.sandbox.work, 'one.txt'), 'mine\n');
    expect((await planner.checkRevert(id, t1)).changed).toEqual(['one.txt']);
    expect((await planner.checkRevert(id, t2)).changed).toEqual([]);
    writeFileSync(join(setup.sandbox.work, 'one.txt'), 'one\n');

    // /undo: to before T2. The files of T2 go back; the store has the revert.
    expect(await planner.stage(id, t2)).toEqual({ ok: true });
    await until('the store has the revert', () => planner.boundary(id) === t2);
    expect(read(setup, 'a.txt')).toBe('beta\n');
    expect(read(setup, 'two.txt')).toBeNull();
    expect(planner.targets(id).map((target) => target.reverted)).toEqual([true, false]);
    // The turn diffs can still be read while a revert is staged: Undo revert and a second
    // /undo compare every file.
    expect(isClean(await planner.checkUndo(id))).toBe(true);
    expect(planner.undoTarget(id)).toBe(t1);
    expect(isClean(await planner.checkRevert(id, t1))).toBe(true);

    // /undo again: the boundary moves to before T1, from the same snapshot.
    expect(await planner.stage(id, t1)).toEqual({ ok: true });
    await until('the boundary moved', () => planner.boundary(id) === t1);
    expect(read(setup, 'a.txt')).toBe('alpha\n');
    expect(read(setup, 'one.txt')).toBeNull();
    expect(planner.undoTarget(id)).toBeUndefined();

    // /redo: one message forward, then past the last the whole revert is undone.
    expect(planner.redoTarget(id)).toEqual({ kind: 'stage', id: t2 });
    expect(isClean(await planner.checkRevert(id, t2))).toBe(true);
    expect(await planner.stage(id, t2)).toEqual({ ok: true });
    await until('the boundary moved forward', () => planner.boundary(id) === t2);
    expect(read(setup, 'a.txt')).toBe('beta\n');
    expect(read(setup, 'one.txt')).toBe('one\n');
    expect(planner.redoTarget(id)).toEqual({ kind: 'clear' });

    // Undo revert after the user edited a restored file: the pre-check names it (decision 11);
    // undoing anyway puts the agent's version back over it (P7).
    writeFileSync(join(setup.sandbox.work, 'a.txt'), 'edited after the revert\n');
    expect((await planner.checkUndo(id)).changed).toEqual(['a.txt']);
    expect(await planner.clear(id)).toEqual({ ok: true });
    await until('the revert is cleared', () => planner.boundary(id) === undefined);
    expect(read(setup, 'a.txt')).toBe('gamma\n');
    expect(read(setup, 'two.txt')).toBe('two\n');

    // Commit: the messages from the boundary on are gone, the files stay.
    expect(await planner.stage(id, t2)).toEqual({ ok: true });
    await until('staged again', () => planner.boundary(id) === t2);
    expect(await planner.commit(id)).toEqual({ ok: true });
    await until('committed', () => store.session(id)?.revert === undefined);
    await until('the reverted messages are gone', () => !planner.isTarget(id, t2));
    expect(planner.targets(id).map((target) => target.id)).toEqual([t1]);
    expect(read(setup, 'a.txt')).toBe('beta\n');
  });

  it('shows a revert another client made, also after a restart, and makes it final before a send (decision 12 of #16)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store } = setup;
    const planner = plannerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'T1', [{ name: 'write', args: { path: 'one.txt', content: 'one\n' } }]);
    const t1 = await send(setup, id, 'T1 a file');
    toolTurn(setup, 'T2', [{ name: 'write', args: { path: 'two.txt', content: 'two\n' } }]);
    const t2 = await send(setup, id, 'T2 another');

    // Another client (the TUI) stages a revert: the store, and so the banner, has it.
    await setup.second().revertStage(id, t2);
    await until('the store has the other client’s revert', () => planner.boundary(id) === t2);
    expect(read(setup, 'two.txt')).toBeNull();

    // A restart of OpenCode while it is staged: the store reads it back from `Session.Info.revert`,
    // and the history read again (with its `idle` records) gives the turns of the pre-check.
    await setup.manager.restart();
    await until(
      'connected to the new instance',
      () => setup.connection.state === 'connected',
      30_000,
    );
    await until('the revert is back', () => planner.boundary(id) === t2, 30_000);
    await until('the history is back', () => planner.isTarget(id, t2), 30_000);
    expect(isClean(await planner.checkUndo(id))).toBe(true);

    // A message from the chat editor: the revert is made final first, then the message goes.
    expect(await setup.actions.send(id, 'NEXT after the revert')).toEqual({ ok: true });
    await until('committed', () => store.session(id)?.revert === undefined);
    await until('the reverted turn is gone', () => !planner.isTarget(id, t2));
    expect(planner.isTarget(id, t1)).toBe(true);
    expect(read(setup, 'one.txt')).toBe('one\n');
    expect(read(setup, 'two.txt')).toBeNull();
  });
});
