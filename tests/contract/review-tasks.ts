// The review side of the extension on one OpenCode for the contract tests of the task result
// (SPEC-CHG-10, #324): the review manager, the task results, Accept and Discard on real files, and
// the helpers the `review-subagents*.test.ts` files share. Nothing here needs VS Code.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ViewChange, type ViewTaskResult, rangeKey } from '../../src/chat/protocol';
import { MetadataWriter } from '../../src/permissions/modes';
import { type DiscardFiles, ReviewActions } from '../../src/review/discard';
import { ReviewManager } from '../../src/review/manager';
import { ReviewStates } from '../../src/review/states';
import { type RowRef, TaskResults } from '../../src/review/summary';
import {
  afterTool,
  both,
  fromUser,
  notAfterTool,
  type Reply,
  subagentCall,
  type ToolCall,
} from './mock-llm';
import { connect, newSession, type Setup, until } from './stack';
import { repo } from './subagents';

/**
 * The file system of Discard on Node (discardHost.ts needs VS Code): the files of `work`, each
 * step only while the file is still what it expects.
 */
export function nodeFiles(work: string): DiscardFiles {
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

const disposers: (() => void)[] = [];

/** Ends every review stack of the test: call it in `afterEach`, before `closeStacks`. */
export function closeReviewStacks(): void {
  for (const dispose of disposers.splice(0).reverse()) dispose();
}

/**
 * The review manager, the task results and Discard on the files of the workspace folder, wired as
 * `extension.ts` wires them: one `ReviewStates` writes the metadata of every session, the manager
 * knows the tasks, the states know when a task is done. The modal of Discard all says yes;
 * `warned` and `infos` collect what the user would see.
 */
export function reviewStack(setup: Setup) {
  const { store, connection, sandbox } = setup;
  const client = () => (connection.state === 'connected' ? connection.client : undefined);
  const states = new ReviewStates(new MetadataWriter(client));
  const log = {
    debug: () => {},
    info: () => {},
    warn: (message: string) => setup.lines.push(`warn ${message}`),
  };
  const manager = new ReviewManager({
    store,
    client,
    log,
    maxTextBytes: () => 512 * 1024,
    states,
  });
  const warned: string[] = [];
  const infos: string[] = [];
  const asked: string[] = [];
  const t = (text: string, ...args: (string | number)[]) =>
    text.replace(/\{(\d+)\}/g, (_all, index: string) => String(args[Number(index)]));
  const actions = new ReviewActions({
    source: manager,
    store,
    client,
    files: nodeFiles(sandbox.work),
    ui: {
      confirm: () => Promise.resolve(false),
      info: (message) => {
        infos.push(message);
        return Promise.resolve(undefined);
      },
      warn: (message) => {
        warned.push(message);
      },
    },
    log,
    t,
  });
  const summary = new TaskResults({
    store,
    review: manager,
    states,
    mode: () => 'perTask',
    actions,
    confirm: (message) => {
      asked.push(message);
      return Promise.resolve(true);
    },
    treeBusy: (sessionID) => store.treeBusy(sessionID),
    info: (message) => infos.push(message),
    log,
    t,
    language: 'en',
  });
  manager.tasks = summary;
  states.finish = (sessionID, metadata) => summary.finish(sessionID, metadata);
  disposers.push(() => {
    summary.dispose();
    manager.dispose();
  });
  return { manager, states, actions, summary, warned, infos, asked };
}

export type ReviewStack = ReturnType<typeof reviewStack>;

/**
 * The task result of `root` as the webview gets it, once its last task has rows: `key` is the
 * rows' key of that task (the first user turn, `from`, or `from` and `to`), `task` its record.
 */
export function taskOf(stack: ReviewStack, root: string) {
  const task = stack.summary.tasksOf(root).at(-1);
  if (!task) return undefined;
  const key = rangeKey(task.from, task.to);
  return { task, key, view: () => stack.summary.view(root, { task, key }) };
}

/** Waits until the task of `root` is recorded and read (`state: 'ready'`, every source read). */
export async function readTask(stack: ReviewStack, root: string, ms = 30_000) {
  await until('the task is recorded', () => taskOf(stack, root) !== undefined, ms);
  const found = taskOf(stack, root);
  if (!found) throw new Error('no task');
  let view: ViewTaskResult | undefined;
  await until(
    'the task is read',
    () => {
      view = found.view();
      return view.state === 'ready';
    },
    ms,
  );
  return { ...found, view: view as ViewTaskResult };
}

/**
 * The refs a task row's action takes, as `ChatEditors.refsOf` makes them: every source of the task
 * that lists the path, the root's own without a session.
 */
export async function rowRefs(
  stack: ReviewStack,
  root: string,
  key: string,
  path: string,
  listedOnly = true,
): Promise<{ session?: string; turn: string; path: string }[]> {
  const found: RowRef[] | undefined = await stack.summary.rowRefs(root, key, path, { listedOnly });
  // None found (#322): the row's own change, as `refsOf` takes it.
  if (found === undefined) return [{ turn: key, path }];
  return found.map(({ session, turn, path: file }) =>
    session === undefined || session === root
      ? { turn, path: file }
      : { session, turn, path: file },
  );
}

/** Each row of a task result with the names of its sources (`names`: session ID to a name). */
export function whoChanged(view: ViewTaskResult, names: Record<string, string>) {
  const who = (row: ViewChange) =>
    (row.sources ?? []).map((source) =>
      source.child === undefined ? 'main' : (names[source.child] ?? source.child),
    );
  return Object.fromEntries(view.files.map((row) => [row.path, who(row)]));
}

/** Every session of the tree is idle and none of its turns runs. */
export const treeEnded = (setup: Setup, root: string) => () =>
  !setup.store.treeBusy(root) &&
  [root, ...setup.store.descendants(root).map((each) => each.id)].every((id) =>
    setup.store.reviewTurns(id).every((turn) => !turn.open),
  );

/** No session of the tree works for `ms`: the results of the subagents are delivered and answered. */
export async function quiet(setup: Setup, root: string, ms = 1200): Promise<void> {
  let since = 0;
  await until(
    'the tree is quiet',
    () => {
      if (!treeEnded(setup, root)()) {
        since = 0;
        return false;
      }
      since ||= Date.now();
      return Date.now() - since >= ms;
    },
    60_000,
  );
}

/** An instance with the review stack, a Git repository of `files` and a root session. */
export async function world(
  binary: string,
  version: string,
  files: Record<string, string>,
  config?: Record<string, unknown>,
) {
  const setup = await connect(binary, version, {
    beforeStart: (sandbox) => repo(sandbox.work, files),
    ...(config ? { config } : {}),
  });
  const stack = reviewStack(setup);
  const root = await newSession(setup);
  setup.store.registerOpenSessions(() => [
    root,
    ...setup.store.descendants(root).map((each) => each.id),
  ]);
  return { setup, stack, root, work: setup.sandbox.work, startedAt: Date.now() };
}

/** Sends a prompt; the user message ID. */
export async function ask(setup: Setup, id: string, text: string): Promise<string> {
  const item = await setup.connection.client?.prompt(id, { text });
  const turn = (item as { id?: unknown } | undefined)?.id;
  if (typeof turn !== 'string') throw new Error('no user message');
  return turn;
}

/** The sessions below `root` by the title they got from the `description` of their call. */
export function children(setup: Setup, root: string): Record<string, string> {
  return Object.fromEntries(
    setup.store
      .descendants(root)
      .map((each) => [setup.store.session(each.id)?.title ?? '', each.id]),
  );
}

/** Waits for `n` descendants of `root`; their IDs by title. */
export async function waitChildren(
  setup: Setup,
  root: string,
  n = 1,
): Promise<Record<string, string>> {
  await until(`${String(n)} subagents`, () => setup.store.descendants(root).length >= n);
  return children(setup, root);
}

/** A subagent call whose child is titled `name` (the title is its `description`). */
export const call = (name: string, extra: Record<string, unknown> = {}) =>
  subagentCall(name, { description: name, ...extra });

/** The root answers "Parent done." after its calls came back. */
export const parentDone: Reply = {
  kind: 'text',
  when: both(fromUser('PARENT'), afterTool),
  text: 'Parent done.',
};

/** A child (its prompt has `marker`) makes `calls`, once `after` settles, and then answers. */
export const childWrites = (marker: string, calls: ToolCall[], after?: Promise<void>) =>
  [
    { kind: 'tools', when: both(fromUser(marker), notAfterTool), calls, after },
    { kind: 'text', when: both(fromUser(marker), afterTool), text: `${marker} done.` },
  ] as Reply[];
