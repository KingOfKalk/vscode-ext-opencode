// The review manager, the revert state of the store and the review routes of the client
// (SPEC-CHG-01, SPEC-CHG-02 data, SPEC-API-03; FR-CHG-01, FR-CHG-18) against the released OpenCode
// binaries and the mock LLM: the extension's own stack (stack.ts) with a real turn that changes
// files, and Discard (SPEC-CHG-05) with its note in the next request. OpenCode's snapshots run
// `git` and need a Git repository, so these tests need `git` on PATH and start OpenCode in a
// fresh repository; one test starts it without one (no snapshots).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BusyError } from '../../src/api/errors';
import { rangeKey } from '../../src/chat/protocol';
import { MetadataWriter } from '../../src/permissions/modes';
import { type DiscardFiles, ReviewActions } from '../../src/review/discard';
import { ReviewManager } from '../../src/review/manager';
import { REVIEW_KEY, ReviewStates } from '../../src/review/states';
import { isBefore } from '../../src/store/state';
import { cleanUp, type Sandbox } from './harness';
import { afterTool, both, fromUser, notAfterTool, type ToolCall } from './mock-llm';
import { closeStacks, connect, idle, lastAssistant, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

beforeAll(() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    throw new Error('the review contract tests need git on PATH: OpenCode snapshots run git');
  }
});

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

/** Runs git in `cwd` as a fixed author, without the user's or system's config. */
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

/** The model calls `calls` on `marker`, then answers "Done." after the tool results. */
function toolTurn(setup: Setup, marker: string, calls: ToolCall[]): void {
  setup.mock.script(
    { kind: 'tools', when: both(fromUser(marker), notAfterTool), calls },
    { kind: 'text', when: both(fromUser(marker), afterTool), text: 'Done.' },
  );
}

/**
 * Whether the turn of the user message `turn` ended: the index has it, closed, and the session is
 * idle (idle alone may still be the previous turn's).
 */
const ended = (setup: Setup, id: string, turn: string) => () =>
  setup.store.reviewTurn(id, turn)?.open === false && idle(setup, id)();

/** Sends a prompt; the user message ID (the turn). */
async function start(setup: Setup, id: string, text: string): Promise<string> {
  const item = await setup.connection.client?.prompt(id, { text });
  const turn = (item as { id?: unknown } | undefined)?.id;
  if (typeof turn !== 'string') throw new Error('no user message');
  return turn;
}

/** Sends a prompt and waits until its turn ended; the user message ID (the turn). */
async function send(setup: Setup, id: string, text: string): Promise<string> {
  const turn = await start(setup, id, text);
  await until('the turn ended', ended(setup, id, turn));
  return turn;
}

function managerOf(setup: Setup): ReviewManager {
  const client = () =>
    setup.connection.state === 'connected' ? setup.connection.client : undefined;
  const manager = new ReviewManager({
    store: setup.store,
    client,
    log: { debug: () => {}, warn: (message) => setup.lines.push(`warn ${message}`) },
    maxTextBytes: () => 512 * 1024,
    states: new ReviewStates(new MetadataWriter(client)),
  });
  return manager;
}

/**
 * The file system of Discard on Node (discardHost.ts needs VS Code): the files of `work`, each
 * step only while the file is still what it expects.
 */
function nodeFiles(work: string): DiscardFiles {
  const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);
  return {
    root: () => Promise.resolve(work),
    resolver: () =>
      Promise.resolve((path: string) => {
        const file = join(work, path);
        return Promise.resolve(
          file.startsWith(`${work}/`) ? { file, exists: existsSync(file) } : undefined,
        );
      }),
    read(file) {
      const text = read(file);
      return Promise.resolve(
        text === undefined ? { state: 'missing' } : { state: 'text', text, dirty: false },
      );
    },
    write(file, step) {
      const now = read(file);
      if (step.kind === 'create') {
        if (now !== undefined) return Promise.resolve('changed');
        writeFileSync(file, step.text);
      } else if (now !== step.expected) {
        return Promise.resolve('changed');
      } else if (step.kind === 'edit') {
        writeFileSync(file, step.text);
      } else {
        rmSync(file);
      }
      return Promise.resolve('done');
    },
  };
}

describe.each(TARGETS)('OpenCode $version: the review manager', ({ binary, version }) => {
  it('lists the files of a turn, gives their diffs and states, and drops the turn with a committed revert (SPEC-CHG-01, SPEC-CHG-02, FR-CHG-01, FR-CHG-18)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store, connection } = setup;
    const manager = managerOf(setup);
    try {
      const id = await newSession(setup);
      setup.store.registerOpenSessions(() => [id]);
      toolTurn(setup, 'EDIT', [
        { name: 'write', args: { path: 'new.txt', content: 'new\n' } },
        { name: 'edit', args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' } },
      ]);
      const turn = await send(setup, id, 'EDIT two files');

      // The store's index: the turn of the user message, ended, with the paths of its steps.
      const indexed = store.reviewTurn(id, turn);
      expect(indexed).toMatchObject({ id: turn, open: false });
      // The paths of the steps are those of the diff: relative to the Git root.
      expect([...(indexed?.paths ?? [])].sort()).toEqual(['a.txt', 'new.txt']);
      expect(store.snapshots(id)).toBe(true);
      expect(lastAssistant(setup, id).snapshot).toBe(true);

      // A root session is read eagerly: compact, then the whole files once the turn ended.
      await until('the turn is final', () => manager.changes(id, turn)?.final === true);
      expect(manager.changes(id, turn)).toMatchObject({
        state: 'ready',
        changes: [
          { path: 'a.txt', kind: 'modified', added: 1, removed: 1, binary: false, size: 5 },
          { path: 'new.txt', kind: 'added', added: 1, removed: 0, binary: false, size: 4 },
        ],
      });
      expect(manager.viewChanges(id, turn)).toEqual({
        turn,
        state: 'ready',
        files: [
          { path: 'a.txt', kind: 'modified', added: 1, removed: 1, size: 5, state: 'unreviewed' },
          { path: 'new.txt', kind: 'added', added: 1, removed: 0, size: 4, state: 'unreviewed' },
        ],
      });
      const compact = await manager.diff(id, turn, 'a.txt', 'compact');
      expect(compact?.patch).toContain('-alpha');
      expect(compact?.patch).toContain('+beta');
      expect((await manager.diff(id, turn, 'new.txt', 'whole'))?.patch).toContain('+new');
      // Only the changes it lists: no path of the webview is read.
      expect(manager.hasChange(id, turn, 'b.txt')).toBe(false);
      expect(await manager.diff(id, turn, '../outside.txt', 'whole')).toBeUndefined();

      // The review state goes to the session's metadata and comes back with its event.
      await manager.setStates(id, turn, new Map([['a.txt', 'accepted']]));
      await until('the state is back', () => manager.stateOf(id, turn, 'a.txt') === 'accepted');
      expect(store.session(id)?.metadata).toMatchObject({
        [REVIEW_KEY]: { turns: { [turn]: { files: { 'a.txt': 'accepted' } } } },
      });
      expect(manager.stateOf(id, turn, 'new.txt')).toBe('unreviewed');

      // Stage: the files go back, the store has the revert; commit drops it, the messages and
      // the turn of the index.
      const client = connection.client;
      if (!client) throw new Error('not connected');
      await client.revertStage(id, turn);
      await until('the store has the revert', () => store.session(id)?.revert !== undefined);
      expect(store.session(id)?.revert?.messageID).toBe(turn);
      expect(readFileSync(join(setup.sandbox.work, 'a.txt'), 'utf8')).toBe('alpha\n');
      expect(existsSync(join(setup.sandbox.work, 'new.txt'))).toBe(false);
      await client.revertCommit(id);
      await until('the revert is committed', () => store.session(id)?.revert === undefined);
      await until('the messages are gone', () => store.messages(id).length === 0);
      expect(store.reviewTurn(id, turn)).toBeUndefined();
    } finally {
      manager.dispose();
    }
  });

  it('a revert while the session works is a BusyError (409 SessionBusyError); afterwards it is taken (SPEC-CHG-07, probes-review P6)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store, connection } = setup;
    const id = await newSession(setup);
    const first = await send(setup, id, 'FIRST');
    const flag = join(setup.sandbox.root, 'go.flag');
    toolTurn(setup, 'BLOCK', [
      {
        name: 'shell',
        args: { command: `echo run > run.txt && while [ ! -f ${flag} ]; do sleep 0.1; done` },
      },
    ]);
    const client = connection.client;
    if (!client) throw new Error('not connected');
    const blocked = await start(setup, id, 'BLOCK');
    // OpenCode's IDs ascend: the order of two IDs is the order of their messages (`isBefore`).
    expect(isBefore(first, blocked)).toBe(true);
    await until('the shell call runs', () => existsSync(join(setup.sandbox.work, 'run.txt')));
    expect(store.reviewTurn(id, blocked)?.open).toBe(true);
    const busy = await client.revertStage(id, first).catch((error: unknown) => error);
    expect(busy).toBeInstanceOf(BusyError);
    expect(busy).toMatchObject({ status: 409, type: 'SessionBusyError' });
    writeFileSync(flag, '');
    await until('the turn ended', ended(setup, id, blocked));
    await client.revertStage(id, first);
    await until('the store has the revert', () => store.session(id)?.revert !== undefined);
    await client.revertClear(id);
    await until('the revert is cleared', () => store.session(id)?.revert === undefined);
  });

  it('Stop after a write lists the files: the stopped step names them, and the manager reads them (B1 of review 1, probes-review P3)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store, connection } = setup;
    const manager = managerOf(setup);
    try {
      const id = await newSession(setup);
      setup.store.registerOpenSessions(() => [id]);
      const flag = join(setup.sandbox.root, 'never.flag');
      toolTurn(setup, 'STOP', [
        {
          name: 'shell',
          args: {
            command: `printf 1 > s1.txt && printf 2 > s2.txt && printf 3 > s3.txt && while [ ! -f ${flag} ]; do sleep 0.1; done`,
          },
        },
      ]);
      const turn = await start(setup, id, 'STOP');
      await until('the shell call wrote', () => existsSync(join(setup.sandbox.work, 's3.txt')));
      const client = connection.client;
      if (!client) throw new Error('not connected');
      await client.interrupt(id);
      await until('the turn ended', ended(setup, id, turn));
      expect([...(store.reviewTurn(id, turn)?.paths ?? [])].sort()).toEqual([
        's1.txt',
        's2.txt',
        's3.txt',
      ]);
      await until('the turn is final', () => manager.changes(id, turn)?.final === true);
      expect(manager.changes(id, turn)?.changes.map((change) => change.path)).toEqual([
        's1.txt',
        's2.txt',
        's3.txt',
      ]);
    } finally {
      manager.dispose();
    }
  });

  it('Discard: the file is back, the next request carries the note once, and the next prompt’s turn still lists its own changes (SPEC-CHG-05 AC-1, FR-CHG-15.2)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store, connection, mock, sandbox } = setup;
    const manager = managerOf(setup);
    const warned: string[] = [];
    const actions = new ReviewActions({
      source: manager,
      store,
      client: () => (connection.state === 'connected' ? connection.client : undefined),
      files: nodeFiles(sandbox.work),
      ui: {
        confirm: () => Promise.resolve(false),
        info: () => Promise.resolve(undefined),
        warn: (message) => {
          warned.push(message);
        },
      },
      log: { info: () => {}, debug: () => {}, warn: (message) => setup.lines.push(message) },
      t: (text, ...args) =>
        text.replace(/\{(\d+)\}/g, (_all, index: string) => String(args[Number(index)])),
    });
    try {
      const id = await newSession(setup);
      setup.store.registerOpenSessions(() => [id]);
      toolTurn(setup, 'EDIT', [
        { name: 'edit', args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' } },
      ]);
      const turn = await send(setup, id, 'EDIT a.txt');
      await until('the turn is final', () => manager.changes(id, turn)?.final === true);
      expect(readFileSync(join(sandbox.work, 'a.txt'), 'utf8')).toBe('beta\n');

      await actions.discard(id, [{ turn, path: 'a.txt' }]);
      expect(warned).toEqual([]);
      expect(readFileSync(join(sandbox.work, 'a.txt'), 'utf8')).toBe('alpha\n');
      await until('the state is back', () => manager.stateOf(id, turn, 'a.txt') === 'discarded');

      // The note waits in the inbox; the next prompt's request carries it once, before the prompt.
      toolTurn(setup, 'NEXT', [{ name: 'write', args: { path: 'c.txt', content: 'c\n' } }]);
      const next = await send(setup, id, 'NEXT write c.txt');
      const request = mock.turns().find(fromUser('NEXT'));
      const note = 'The user discarded your changes to "a.txt"';
      expect(request?.text.split(note).length).toBe(2);
      expect(request?.text.indexOf(note)).toBeLessThan(request?.text.indexOf('NEXT write') ?? -1);
      // The synthetic item takes no steps of the turn: its changes stay under its answer.
      await until('the next turn is final', () => manager.changes(id, next)?.final === true);
      expect(manager.viewChanges(id, next)?.files.map((file) => file.path)).toEqual(['c.txt']);
      expect(manager.viewChanges(id, turn)?.files).toEqual([
        expect.objectContaining({ path: 'a.txt', state: 'discarded' }),
      ]);
    } finally {
      manager.dispose();
    }
  });

  it('without a Git repository there are no snapshots: the turn is snapshotsOff (SPEC-CHG-01, probes-review P5)', async () => {
    const setup = await connect(binary, version);
    const manager = managerOf(setup);
    try {
      const id = await newSession(setup);
      setup.store.registerOpenSessions(() => [id]);
      toolTurn(setup, 'WRITE', [{ name: 'write', args: { path: 'new.txt', content: 'new\n' } }]);
      const turn = await send(setup, id, 'WRITE a file');
      expect(lastAssistant(setup, id).snapshot).toBe(false);
      expect(setup.store.snapshots(id)).toBe(false);
      await until('the turn is read', () => manager.changes(id, turn)?.reading === false);
      await until(
        'the turn is snapshotsOff',
        () => manager.changes(id, turn)?.state === 'snapshotsOff',
      );
      expect(manager.viewChanges(id, turn)).toEqual({ turn, state: 'snapshotsOff', files: [] });
    } finally {
      manager.dispose();
    }
  });

  it('a task of two user turns with a subagent’s result turn between them: one range diff lists the files of all three (SPEC-CHG-10, #235)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store, mock, sandbox } = setup;
    const manager = managerOf(setup);
    try {
      const id = await newSession(setup);
      store.registerOpenSessions(() => [id]);
      let answerChild = () => {};
      const childMayAnswer = new Promise<void>((resolve) => {
        answerChild = resolve;
      });
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('FIRST'), notAfterTool),
          calls: [
            { name: 'write', args: { path: 'one.txt', content: 'one\n' } },
            {
              name: 'subagent',
              args: { agent: 'general', description: 'Child task', prompt: 'CHILD' },
            },
          ],
        },
        { kind: 'text', when: both(fromUser('FIRST'), afterTool), text: 'Started.' },
        // The result of the background subagent starts a root turn that writes a file.
        {
          kind: 'tools',
          when: both(fromUser('background-result'), notAfterTool),
          calls: [{ name: 'write', args: { path: 'mid.txt', content: 'mid\n' } }],
        },
        { kind: 'text', when: both(fromUser('background-result'), afterTool), text: 'Noted.' },
        { kind: 'text', when: fromUser('CHILD'), text: 'Child result.', after: childMayAnswer },
      );
      toolTurn(setup, 'SECOND', [
        { name: 'edit', args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' } },
      ]);
      const first = await send(setup, id, 'FIRST write and a subagent');
      answerChild();
      await until(
        'the result turn ended',
        () =>
          !store.treeBusy(id) &&
          mock.turns().some(both(fromUser('background-result'), afterTool)) &&
          existsSync(join(sandbox.work, 'mid.txt')),
      );
      const second = await send(setup, id, 'SECOND edit');
      const key = rangeKey(first, second);

      // Unrecorded, the range is no turn: nothing is read.
      expect(await manager.listed(id, key)).toBeUndefined();

      manager.tasks = {
        has: (sessionID, from, to) => sessionID === id && from === first && to === second,
        unlisted: () => new Set(),
      };
      const listed = await manager.listed(id, key);
      expect(listed?.map((change) => change.path)).toEqual(['a.txt', 'mid.txt', 'one.txt']);
      expect(manager.hasChange(id, key, 'mid.txt')).toBe(true);
      expect((await manager.diff(id, key, 'mid.txt', 'compact'))?.patch).toContain('+mid');
      // The first turn alone does not list the second turn's edit.
      await until('the first turn is read', () => manager.changes(id, first)?.reading === false);
      expect(manager.changes(id, first)?.changes.map((change) => change.path)).not.toContain(
        'a.txt',
      );

      // A task row's state: set once, read back for the range.
      await manager.setStates(id, key, new Map([['one.txt', 'accepted']]));
      await until('the state is back', () => manager.stateOf(id, key, 'one.txt') === 'accepted');
      expect(manager.stateOf(id, key, 'a.txt')).toBe('unreviewed');
    } finally {
      manager.dispose();
    }
  });
});

describe.each(TARGETS)('OpenCode $version: the watches of open editors', ({ binary, version }) => {
  it('watchFile makes OpenCode report the agent’s write with the step that names it; unwatchFile ends it (SPEC-CHG-08, probes-review P10)', async () => {
    const setup = await connect(binary, version, { beforeStart: repo });
    const { store, connection, sandbox } = setup;
    const changed: string[] = [];
    const stepped: string[][] = [];
    const subscription = store.onDidChange((change) => {
      for (const { file, event } of change.filesystem) changed.push(`${event} ${file}`);
      for (const { files } of change.stepped) stepped.push([...files]);
    });
    try {
      const id = await newSession(setup);
      const client = connection.client;
      if (!client) throw new Error('not connected');
      await client.watchFile(sandbox.work, 'a.txt');
      // Watching again resets the expiry: no error.
      await client.watchFile(sandbox.work, 'a.txt');
      toolTurn(setup, 'WATCHED', [
        { name: 'write', args: { path: 'a.txt', content: 'watched\n' } },
      ]);
      await send(setup, id, 'WATCHED write');
      const file = join(sandbox.work, 'a.txt');
      await until('OpenCode reported the write', () => changed.includes(`change ${file}`));
      expect(stepped).toContainEqual(['a.txt']);

      await client.unwatchFile(sandbox.work, 'a.txt');
      const before = changed.length;
      toolTurn(setup, 'UNWATCHED', [
        { name: 'write', args: { path: 'a.txt', content: 'unwatched\n' } },
      ]);
      await send(setup, id, 'UNWATCHED write');
      // The watcher reports in its own time (P10): a bounded wait, then nothing new.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(changed.slice(before)).toEqual([]);
      expect(readFileSync(file, 'utf8')).toBe('unwatched\n');
    } finally {
      subscription.dispose();
    }
  });
});
