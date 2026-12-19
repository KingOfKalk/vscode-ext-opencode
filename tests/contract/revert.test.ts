// Revert to before a message, Undo revert, `/undo` and `/redo` (SPEC-CHG-07, FR-CHG-04, -05, -19,
// decisions 3, 11 and 12 of #16) through the extension's planner against the released OpenCode
// binaries and the mock LLM: the targets, the pre-checks on real turn diffs (also while a revert
// is staged), stage, clear and commit, a revert another client made, the commit before a send
// (also right after the stage's answer, #347; a send during the stage waits for it, a revert during
// a send is refused, #354) and before a compaction, a change between two turns, a file changed
// and changed back in a turn, a file the user saved while a shell call ran (C1b of #247), and CRLF
// files under `text=auto` (C2).
// OpenCode's snapshots need Git: the tests start OpenCode in a fresh repository.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type FileNow, isClean, RevertPlanner, type RevertFiles } from '../../src/review/revert';
import { SaveRecorder } from '../../src/review/saves';
import { cleanUp, type Sandbox } from './harness';
import { afterTool, both, fromUser, notAfterTool, type ToolCall } from './mock-llm';
import { STAGE_RESTORE, slowGit, type SlowGit } from './slow-git';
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

/** OpenCode's request for a compaction summary, and a summary in its template. */
const SUMMARY_PROMPT = 'You MUST use this format for your response';
const summaryRequest = (request: { text: string }) =>
  request.text.includes(SUMMARY_PROMPT) || fromUser(SUMMARY_PROMPT)(request as never);
const SUMMARY = '## Objective\nAnswer the question.';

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
    gate: setup.revertGate,
    log: { debug: () => {}, warn: (message) => setup.lines.push(`warn ${message}`) },
  });
}

/**
 * A stack whose OpenCode runs a `git` that holds the calls the test names (`slow-git.ts`); `options`
 * as `connect`'s.
 */
async function slowSetup(
  binary: string,
  version: string,
  options: { revertWaitMs?: number } = {},
): Promise<{ setup: Setup; slow: SlowGit }> {
  let slow: SlowGit | undefined;
  const setup = await connect(binary, version, {
    beforeStart: repo,
    env: (sandbox) => (slow = slowGit(sandbox)).env,
    ...options,
  });
  if (!slow) throw new Error('no slow git');
  return { setup, slow };
}

/** What the model's request for the prompt `marker` held, without the system prompt. */
function modelSaw(setup: Setup, marker: string): { users: string[]; lines: string[] } {
  const request = setup.mock.turns().find(fromUser(marker));
  const history = (request?.body.messages ?? []).filter((message) => message.role !== 'system');
  const users = history
    .filter((message) => message.role === 'user')
    .map((message) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    );
  return { users, lines: history.map((message) => JSON.stringify(message)) };
}

const read = (setup: Setup, path: string): string | null => {
  const file = join(setup.sandbox.work, path);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
};

describe.each(TARGETS)('OpenCode $version: revert and undo revert', ({ binary, version }) => {
  // SPEC-CHG-07 AC-1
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

    // /undo: to before T2. The files of T2 go back; the store has the revert at once, from the
    // answer of the stage (a second /undo right after starts from it).
    expect(await planner.stage(id, t2)).toEqual({ ok: true });
    expect(planner.boundary(id)).toBe(t2);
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

    // A message from the chat editor: the revert is made final first, then the message goes,
    // queued (the commit may wake the session, U1); a queued prompt to an idle session runs (P7).
    expect(await setup.actions.send(id, 'NEXT after the revert')).toEqual({
      ok: true,
      queued: true,
    });
    await until('committed', () => store.session(id)?.revert === undefined);
    await until('the queued message ran', () =>
      planner.targets(id).some((target) => target.text.includes('NEXT after the revert')),
    );
    await until('the reverted turn is gone', () => !planner.isTarget(id, t2));
    expect(planner.isTarget(id, t1)).toBe(true);
    expect(read(setup, 'one.txt')).toBe('one\n');
    expect(read(setup, 'two.txt')).toBeNull();
  });

  it('a message sent right after /undo answers does not reach the model with the reverted turn (SPEC-CHG-07, #347)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store } = setup;
    const planner = plannerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'T1', [{ name: 'write', args: { path: 'one.txt', content: 'one\n' } }]);
    const t1 = await send(setup, id, 'T1 a file');
    toolTurn(setup, 'T2', [{ name: 'write', args: { path: 'two.txt', content: 'two\n' } }]);
    const t2 = await send(setup, id, 'T2 another');

    // The store has the revert from the stage's answer (possibly before `session.revert.staged`
    // arrives), so the send makes it final (`revert/commit`) first: `queued: true` shows it did.
    expect(await planner.stage(id, t2)).toEqual({ ok: true });
    expect(store.session(id)?.revert?.messageID).toBe(t2);
    expect(await setup.actions.send(id, 'T3 right after')).toEqual({ ok: true, queued: true });
    await until('the model got the message', () =>
      setup.mock.turns().some(fromUser('T3 right after')),
    );
    await until('committed', () => store.session(id)?.revert === undefined);
    await until('the reverted turn is gone', () => !planner.isTarget(id, t2));
    const { users, lines } = modelSaw(setup, 'T3 right after');
    expect(users).toEqual(['T1 a file', 'T3 right after']);
    // Nothing of the reverted turn either: its prompt, its write call or the tool result.
    expect(
      lines.some((line) => /T2 another|two\.txt/.test(line)),
      lines.join('\n'),
    ).toBe(false);
    expect(planner.isTarget(id, t1)).toBe(true);
    expect(planner.isTarget(id, t2)).toBe(false);
    expect(read(setup, 'two.txt')).toBeNull();
  });

  // #354: OpenCode takes a prompt while a stage still restores the files with Git and starts its
  // turn on the history before the revert (probe P7 "while the stage request still runs"). The
  // extension holds the send until the stage has answered. A `git` that holds the stage's own Git
  // call (`STAGE_RESTORE`) keeps the stage running until the test releases it, so the send meets a
  // stage that is still running, whatever the speed of the machine.
  it('a message sent while /undo is still running waits for it, then commits the revert and goes (SPEC-CHG-07, #354)', async () => {
    const { setup, slow } = await slowSetup(binary, version);
    const { store } = setup;
    const planner = plannerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'T1', [{ name: 'write', args: { path: 'one.txt', content: 'one\n' } }]);
    const t1 = await send(setup, id, 'T1 a file');
    toolTurn(setup, 'T2', [{ name: 'write', args: { path: 'two.txt', content: 'two\n' } }]);
    const t2 = await send(setup, id, 'T2 another');

    const order: string[] = [];
    slow.hold(STAGE_RESTORE);
    try {
      const staging = planner.stage(id, t2).then((outcome) => {
        order.push('stage answered');
        return outcome;
      });
      await until('the stage runs Git', () => slow.held().length > 0);
      expect(setup.revertGate.busy(id)).toBe(true);
      const sending = setup.actions.send(id, 'T3 during the stage').then((outcome) => {
        order.push('send answered');
        return outcome;
      });
      // The stage is held in Git: the send has the slot and waits, a second one is refused, and so
      // is a second revert call.
      expect(await setup.actions.send(id, 'T4 too')).toEqual({
        ok: false,
        error: 'A message to this session is already on its way.',
      });
      expect(await planner.stage(id, t1)).toEqual({ ok: false, reason: 'pending' });
      expect(order).toEqual([]);
      slow.release();

      expect(await staging).toEqual({ ok: true });
      // The send found the revert in the store and made it final first: queued, after the commit.
      expect(await sending).toEqual({ ok: true, queued: true });
      expect(order).toEqual(['stage answered', 'send answered']);
      await until('the model got the message', () =>
        setup.mock.turns().some(fromUser('T3 during the stage')),
      );
      await until('committed', () => store.session(id)?.revert === undefined);
      await until('the reverted turn is gone', () => !planner.isTarget(id, t2));
      const { users, lines } = modelSaw(setup, 'T3 during the stage');
      expect(users).toEqual(['T1 a file', 'T3 during the stage']);
      expect(
        lines.some((line) => /T2 another|two\.txt/.test(line)),
        lines.join('\n'),
      ).toBe(false);
      expect(planner.isTarget(id, t1)).toBe(true);
      expect(setup.mock.turns().some(fromUser('T4 too'))).toBe(false);
      expect(read(setup, 'two.txt')).toBeNull();
      expect(slow.held()).toHaveLength(1);
    } finally {
      slow.release();
    }
  });

  it('a message that waited longer than the limit is not sent and says why; the next one goes (SPEC-CHG-07, #354)', async () => {
    const { setup, slow } = await slowSetup(binary, version, { revertWaitMs: 300 });
    const { store } = setup;
    const planner = plannerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'T1', [{ name: 'write', args: { path: 'one.txt', content: 'one\n' } }]);
    await send(setup, id, 'T1 a file');
    toolTurn(setup, 'T2', [{ name: 'write', args: { path: 'two.txt', content: 'two\n' } }]);
    const t2 = await send(setup, id, 'T2 another');

    slow.hold(STAGE_RESTORE);
    try {
      const staging = planner.stage(id, t2);
      await until('the stage runs Git', () => slow.held().length > 0);
      expect(await setup.actions.send(id, 'T3 too late')).toEqual({
        ok: false,
        error: 'A revert of this session is still running. Try again once it has finished.',
      });
      expect(setup.mock.turns().some(fromUser('T3 too late'))).toBe(false);
      expect(
        setup.lines.some((line) => line.includes(`A revert of session ${id} still runs`)),
      ).toBe(true);
      slow.release();
      expect(await staging).toEqual({ ok: true });
      expect(setup.revertGate.busy(id)).toBe(false);
      expect(await setup.actions.send(id, 'T3 later')).toEqual({ ok: true, queued: true });
      await until('the model got the message', () => setup.mock.turns().some(fromUser('T3 later')));
      expect(modelSaw(setup, 'T3 later').users).toEqual(['T1 a file', 'T3 later']);
    } finally {
      slow.release();
    }
  });

  // #354, the other order: a send whose context items are still checked has not reached OpenCode,
  // whose busy check would let a stage through. The planner refuses the stage until the send has
  // been answered; the check of the chips is held by the test, so the window is a state.
  it('a revert while a message is still on its way is refused and changes nothing; the message goes on the whole history (SPEC-CHG-07, #354)', async () => {
    let checked: (() => void) | undefined;
    const asked: string[] = [];
    const setup = await connect(binary, version, {
      beforeStart: repo,
      context: (text) => {
        asked.push(text);
        return new Promise((resolve) => {
          checked = () => {
            resolve({ ok: true, text, files: [], agents: [] });
          };
        });
      },
    });
    const { store } = setup;
    const planner = plannerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'T1', [{ name: 'write', args: { path: 'one.txt', content: 'one\n' } }]);
    await send(setup, id, 'T1 a file');
    toolTurn(setup, 'T2', [{ name: 'write', args: { path: 'two.txt', content: 'two\n' } }]);
    const t2 = await send(setup, id, 'T2 another');

    const sending = setup.actions.send(id, 'T3 with a chip', [
      { kind: 'file', uri: `file://${join(setup.sandbox.work, 'one.txt')}`, label: 'one.txt' },
    ]);
    await until('the chips are checked', () => checked !== undefined);
    expect(setup.revertGate.sending(id)).toBe(true);
    expect(await planner.stage(id, t2)).toEqual({ ok: false, reason: 'sending' });
    expect(await planner.clear(id)).toEqual({ ok: false, reason: 'sending' });
    expect(store.session(id)?.revert).toBeUndefined();
    expect(read(setup, 'two.txt')).toBe('two\n');
    checked?.();
    expect(await sending).toEqual({ ok: true });
    // The mark stays until the store shows the turn; then it ends.
    await until('the send mark ended', () => !setup.revertGate.sending(id));
    await until('the model got the message', () =>
      setup.mock.turns().some(fromUser('T3 with a chip')),
    );
    expect(modelSaw(setup, 'T3 with a chip').users).toEqual([
      'T1 a file',
      'T2 another',
      'T3 with a chip',
    ]);
    const session = await setup.connection.client?.session(id);
    expect((session as { revert?: unknown } | undefined)?.revert).toBeUndefined();
    expect(read(setup, 'two.txt')).toBe('two\n');
    expect(asked).toEqual(['T3 with a chip']);
  });

  it('names a change between two turns, and a file changed and changed back in a turn (FR-CHG-19, P1, P2)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store } = setup;
    const planner = plannerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'T1', [
      { name: 'edit', args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' } },
    ]);
    const t1 = await send(setup, id, 'T1 one edit');
    // The user edits the file between the turns; the next turn starts from the user's text.
    writeFileSync(join(setup.sandbox.work, 'a.txt'), 'mine\n');
    toolTurn(setup, 'T2', [
      { name: 'edit', args: { path: 'a.txt', oldString: 'mine', newString: 'gamma' } },
    ]);
    const t2 = await send(setup, id, 'T2 on the user text');
    // A revert to before T1 restores "alpha": the user's "mine" is lost too.
    expect(await planner.checkRevert(id, t1)).toEqual({
      changed: ['a.txt'],
      unchecked: [],
      notRestored: [],
      snapshotsOff: false,
    });
    expect(isClean(await planner.checkRevert(id, t2))).toBe(true);

    // T3 changes the file and changes it back, in two steps: its diff has no change of it.
    setup.mock.script(
      {
        kind: 'tools',
        when: both(fromUser('T3'), notAfterTool),
        calls: [{ name: 'edit', args: { path: 'a.txt', oldString: 'gamma', newString: 'delta' } }],
      },
      {
        kind: 'tools',
        when: both(fromUser('T3'), afterTool),
        calls: [{ name: 'edit', args: { path: 'a.txt', oldString: 'delta', newString: 'gamma' } }],
      },
      { kind: 'text', when: both(fromUser('T3'), afterTool), text: 'Done.' },
    );
    const t3 = await send(setup, id, 'T3 there and back');
    expect(read(setup, 'a.txt')).toBe('gamma\n');
    writeFileSync(join(setup.sandbox.work, 'a.txt'), 'mine again\n');
    const check = await planner.checkRevert(id, t3);
    expect(check.unchecked).toEqual(['a.txt']);
    // The revert restores it all the same (P6): the user's text is gone.
    expect(await planner.stage(id, t3)).toEqual({ ok: true });
    await until('staged', () => planner.boundary(id) === t3);
    expect(read(setup, 'a.txt')).toBe('gamma\n');
  });

  it('a compaction makes a staged revert final: OpenCode’s own, and Compact commits it first (decision 12 of #16)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store } = setup;
    const planner = plannerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'T1', [{ name: 'write', args: { path: 'one.txt', content: 'one\n' } }]);
    await send(setup, id, 'T1 a file');
    toolTurn(setup, 'T2', [{ name: 'write', args: { path: 'two.txt', content: 'two\n' } }]);
    const t2 = await send(setup, id, 'T2 another');

    // Probe: OpenCode's own compaction while a revert is staged (another client) makes the revert
    // final first, as a prompt does (P7): the reverted turn is gone, its files stay reverted.
    expect(await planner.stage(id, t2)).toEqual({ ok: true });
    setup.mock.script({ kind: 'text', when: summaryRequest, text: SUMMARY });
    await setup.second().compact(id);
    await until(
      'the compaction ended',
      () => store.compactionOf(id) !== undefined && idle(setup, id)(),
    );
    await until('the revert is final', () => store.session(id)?.revert === undefined);
    const raw = (await setup.connection.client?.messages(id)) ?? [];
    expect(raw.some((message) => message.id === t2)).toBe(false);
    expect(raw.some((message) => message.type === 'compaction')).toBe(true);
    expect(read(setup, 'two.txt')).toBeNull();

    // The extension's Compact: the revert is final first.
    const id2 = await newSession(setup);
    store.registerOpenSessions(() => [id, id2]);
    toolTurn(setup, 'U1', [{ name: 'write', args: { path: 'u1.txt', content: 'u1\n' } }]);
    await send(setup, id2, 'U1 a file');
    toolTurn(setup, 'U2', [{ name: 'write', args: { path: 'u2.txt', content: 'u2\n' } }]);
    const u2 = await send(setup, id2, 'U2 another');
    expect(await planner.stage(id2, u2)).toEqual({ ok: true });
    setup.mock.script({ kind: 'text', when: summaryRequest, text: SUMMARY });
    expect(await setup.actions.compact(id2)).toEqual({ ok: true });
    expect(store.session(id2)?.revert).toBeUndefined();
    await until('the reverted turn is gone', () => !planner.isTarget(id2, u2));
    expect(read(setup, 'u2.txt')).toBeNull();
  });

  it('names a file the user saved while a shell call ran, which the step snapshot took in (C1b of #247)', async () => {
    const setup = await connect(binary, version, {
      beforeStart: (sandbox) => {
        repo(sandbox);
        writeFileSync(join(sandbox.work, 'notes.txt'), 'notes\n');
      },
    });
    const { store } = setup;
    const planner = plannerOf(setup);
    // The host's record of the saves in VS Code (`onDidSaveTextDocument`), fed by hand here.
    const saves = new SaveRecorder({
      store,
      root: (directory) => filesOf(setup).root(directory),
      inWorkspace: () => true,
      log: { debug: () => {} },
    });
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'S1', [
      { name: 'write', args: { path: 'one.txt', content: 'one\n' } },
      { name: 'shell', args: { command: 'touch started.flag && sleep 4' } },
    ]);
    const item = await setup.connection.client?.prompt(id, { text: 'S1 a file and a slow shell' });
    const t1 = (item as { id?: unknown } | undefined)?.id;
    if (typeof t1 !== 'string') throw new Error('no user message');
    await until('the shell call runs', () => existsSync(join(setup.sandbox.work, 'started.flag')));
    writeFileSync(join(setup.sandbox.work, 'notes.txt'), 'my notes during the shell call\n');
    await saves.saved(join(setup.sandbox.work, 'notes.txt'));
    await until('the turn ended', ended(setup, id, t1), 30_000);
    // The step snapshot took the save in as the agent's "after": the disk matches it.
    const diff = (await setup.connection.client?.sessionDiff(id, { from: t1 })) ?? [];
    expect(diff.map((entry) => (entry as { file?: unknown }).file)).toContain('notes.txt');
    const check = await planner.checkRevert(id, t1);
    expect(check.changed).toEqual(['notes.txt']);
    expect(isClean(check)).toBe(false);
    // A save after the turn ended is not the turn's.
    await saves.saved(join(setup.sandbox.work, 'one.txt'));
    expect([...(store.reviewTurn(id, t1)?.saved ?? [])]).toEqual(['notes.txt']);
  });

  it('a CRLF file under `* text=auto` (snapshots in LF) is not named; a real change in it is (C2 of #247)', async () => {
    const setup = await connect(binary, version, {
      beforeStart: (sandbox) => {
        git(sandbox.work, 'init', '-q', '-b', 'main');
        writeFileSync(join(sandbox.work, '.gitattributes'), '* text=auto\n');
        writeFileSync(join(sandbox.work, 'crlf.txt'), 'one\r\ntwo\r\n');
        git(sandbox.work, 'add', '-A');
        git(sandbox.work, 'commit', '-qm', 'init');
      },
    });
    const { store } = setup;
    const planner = plannerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    toolTurn(setup, 'C1', [
      { name: 'edit', args: { path: 'crlf.txt', oldString: 'two', newString: 'deux' } },
    ]);
    const t1 = await send(setup, id, 'C1 edit');
    expect(read(setup, 'crlf.txt')).toBe('one\r\ndeux\r\n');
    expect(await planner.checkRevert(id, t1)).toEqual({
      changed: [],
      unchecked: [],
      notRestored: [],
      snapshotsOff: false,
    });
    writeFileSync(join(setup.sandbox.work, 'crlf.txt'), 'one\r\nmine\r\n');
    expect((await planner.checkRevert(id, t1)).changed).toEqual(['crlf.txt']);
  });
});
