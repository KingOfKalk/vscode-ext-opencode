// Helpers of the subagent probes (`probes-subagents*.test.ts`, #297): the scripts, the wrappers of
// the OpenCode API and the readers of the event stream they share.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import {
  createSession,
  eventually,
  eventsOf,
  type EventStream,
  type Instance,
  prepare,
  sleep,
  startOpencode,
} from './harness';
import {
  both,
  fromUser,
  type LoggedRequest,
  type MockLlm,
  notAfterTool,
  type Reply,
  subagentCall,
  type ToolCall,
} from './mock-llm';

/** Fails the file early where `git` is missing: OpenCode snapshots run it. */
export function requireGit(): void {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    throw new Error('the subagent probes need git on PATH: OpenCode snapshots run git');
  }
}

/** The delay of `CONTRACT_STREAM_DELAY_MS`: events reach the test that much later. */
export const LAG = Number(process.env.CONTRACT_STREAM_DELAY_MS) || 0;

/** The first message of every child: OpenCode puts this line before the call's `prompt`. */
export const CHILD_PREFIX = 'You are a subagent spawned by another session.\n';

/** The first step of the root, which calls its subagents. */
export const fromParent = both(fromUser('PARENT'), notAfterTool);

/** A rule of the `permissions` list (user config or session). */
export const rule = (action: string, resource: string, effect: 'allow' | 'ask' | 'deny') => ({
  action,
  resource,
  effect,
});

/**
 * The configuration that lets a subagent start subagents, to a depth of `depth`. OpenCode 2.4.x
 * offers a child the `subagent` tool only with a rule for it (and the `question` tool only with
 * one for that), whatever `experimental.subagent_depth` says.
 */
export const deepConfig = (depth: number, rules: unknown[] = []) => ({
  experimental: { subagent_depth: depth },
  permissions: [rule('subagent', '*', 'allow'), rule('question', '*', 'allow'), ...rules],
});

/** Only the `subagent` rule: a child gets the `subagent` tool, but still no `question` tool. */
export const depthConfig = (depth: number) => ({
  experimental: { subagent_depth: depth },
  permissions: [rule('subagent', '*', 'allow')],
});

/** The `background-result` text OpenCode puts in the parent's inbox. */
export const wrapper = (child: string, state: string, body: string, description = 'Child task') =>
  `<background-result kind="subagent" sessionID="${child}" state="${state}" description="${description}">\n${body}\n</background-result>`;

export const write = (path: string, content: string): ToolCall => ({
  name: 'write',
  args: { path, content },
});

export const lines = (total: number) =>
  Array.from({ length: total }, (_, index) => `line ${String(index)} of the result`).join('\n');

/** The last user message of a model request as text. */
export const lastUser = (request: LoggedRequest): string => {
  const content = request.body.messages
    ?.filter((message) => message.role === 'user')
    .at(-1)?.content;
  return typeof content === 'string' ? content : JSON.stringify(content);
};

export const toolNames = (request: LoggedRequest | undefined) =>
  (request?.body.tools ?? []).map((tool) => tool.function.name);

export const asked = (mock: MockLlm, marker: string) =>
  eventually(`the model got ${marker}`, () =>
    mock.turns().some(fromUser(marker)) ? true : undefined,
  );

/** A promise the test settles by hand: a reply with `after: gate.promise` waits for `open`. */
export function gate() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** The IDs of the sessions `parent` started, in creation order. */
export const childrenOf = (stream: EventStream, parent: string) =>
  stream.events
    .filter((event) => event.type === 'session.created' && event.data.parentID === parent)
    .map((event) => event.data.sessionID as string);

/** Waits for `n` children of `parent`: the stream may reach the test after the mock saw a request. */
export const waitChildren = (stream: EventStream, parent: string, n = 1) =>
  eventually(`${String(n)} children of the session`, () => {
    const children = childrenOf(stream, parent);
    return children.length >= n ? children : undefined;
  });

/** A position in the stream right after `id` started its execution, once that event arrived. */
export const afterStart = (stream: EventStream, id: string) =>
  eventually('the session started', () => {
    const started = eventsOf(stream, id).find(
      (event) => event.type === 'session.execution.started',
    );
    return started ? stream.events.indexOf(started) + 1 : undefined;
  });

/**
 * Waits until the start of the running execution of each of `ids` reached the stream:
 * `session.execution.started`, then `session.inbox.delivered`. OpenCode publishes both about when
 * the model request goes out, in a later chunk than `session.created` and `session.inbox.enqueued`,
 * so a request the mock got does not mean they are in the stream yet (#349).
 */
export async function waitStarted(stream: EventStream, ids: string[]): Promise<void> {
  const types = (id: string) => eventsOf(stream, id).map((event) => event.type);
  const notStarted = (id: string) => {
    const seen = types(id);
    const started = seen.lastIndexOf('session.execution.started');
    return started < 0 || seen.indexOf('session.inbox.delivered', started) < 0;
  };
  try {
    await eventually('the start of every session in the stream', () =>
      ids.some(notStarted) ? undefined : true,
    );
  } catch {
    const missing = ids.filter(notStarted);
    throw new Error(
      `no session.execution.started, then session.inbox.delivered in the stream for ${missing.join(', ')}; seen: ${missing.map((id) => `${id}: [${types(id).join(', ')}]`).join('; ')}`,
    );
  }
}

/** The descendants of `root`, parents before their children. */
export function descendantsOf(stream: EventStream, root: string): string[] {
  const found: string[] = [];
  const walk = (id: string) => {
    for (const child of childrenOf(stream, id)) {
      found.push(child);
      walk(child);
    }
  };
  walk(root);
  return found;
}

/** The results of children that reached the inbox of `session`, from stream index `from` on. */
export const resultsOf = (stream: EventStream, session: string, from = 0) =>
  stream.events
    .slice(from)
    .filter(
      (event) =>
        event.type === 'session.inbox.enqueued' &&
        event.data.sessionID === session &&
        event.data.item.type === 'synthetic',
    );

export const count = (types: string[], type: string) => types.filter((t) => t === type).length;

export const record = async (instance: Instance, id: string) =>
  (await instance.api('GET', `/api/session/${id}`)).body.data;

/** The session's messages, oldest first. */
export async function messages(instance: Instance, id: string): Promise<any[]> {
  const result = await instance.api('GET', `/api/session/${id}/message?limit=200`);
  expect(result.status).toBe(200);
  return (result.body.data as any[]).toReversed();
}

export const userIds = async (instance: Instance, id: string) =>
  (await messages(instance, id)).filter((m) => m.type === 'user').map((m) => m.id as string);

/** The status of sessions as `GET /api/session/active` has it (`idle`: not listed). */
export async function activity(instance: Instance, ids: Record<string, string>) {
  const active = (await instance.api('GET', '/api/session/active')).body.data;
  return Object.fromEntries(
    Object.entries(ids).map(([name, id]) => [name, (active[id]?.type as string) ?? 'idle']),
  );
}

/** No session works for `ms`, and the events of the end reached the test. */
export async function settle(instance: Instance, ms = 1000) {
  let since = 0;
  await eventually(
    'no session works',
    async () => {
      const active = (await instance.api('GET', '/api/session/active')).body.data;
      if (Object.keys(active).length > 0) {
        since = 0;
        return undefined;
      }
      since ||= Date.now();
      return Date.now() - since >= ms ? true : undefined;
    },
    90_000,
  );
  await sleep(LAG + 200);
}

/** Exactly the sessions `ids` work, for `ms`: the others have ended their turns, results included. */
export async function onlyWorking(instance: Instance, ids: string[], ms = 1500) {
  let since = 0;
  await eventually(
    `only ${ids.join(', ')} work`,
    async () => {
      const active = Object.keys((await instance.api('GET', '/api/session/active')).body.data);
      if (active.toSorted().join() !== ids.toSorted().join()) {
        since = 0;
        return undefined;
      }
      since ||= Date.now();
      return Date.now() - since >= ms ? true : undefined;
    },
    60_000,
  );
}

/** Runs git in `cwd` as a fixed author, without the user's or system's config. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Contract', '-c', 'user.email=contract@example.invalid', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    },
  );
}

/** A Git repository in `dir` with `files` committed. */
export function repo(dir: string, files: Record<string, string>): void {
  git(dir, 'init', '-q', '-b', 'main');
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
}

export const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

/** `file:status:+added-removed:changed lines` of each entry of a turn diff, or the error. */
export async function diffOf(instance: Instance, id: string, query = '') {
  const result = await instance.api('GET', `/api/session/${id}/diff${query}`);
  if (result.status !== 200) return { status: result.status, body: result.body };
  return (result.body.data as any[]).map((entry) => {
    const changed = ((entry.patch as string).match(/\n[-+][^-+][^\n]*/g) ?? []).map((line) =>
      line.slice(1),
    );
    return `${entry.file as string}:${entry.status as string}:+${String(entry.additions)}-${String(entry.deletions)}:${changed.join('|')}`;
  });
}

/** The `files` of every `session.step.ended` of a session, in order. */
export const stepFiles = (stream: EventStream, id: string, from = 0) =>
  eventsOf(stream, id, from)
    .filter((event) => event.type === 'session.step.ended')
    .map((event) => event.data.files as string[] | undefined);

/**
 * The call ended: its success or its failure. With `prompt` it is the call that has that prompt
 * (found by its `called` event and its ID), so a delayed stream cannot hand back an earlier call.
 */
export const callEnded = (stream: EventStream, session: string, from = 0, prompt?: string) =>
  eventually('the call ended', () => {
    const events = eventsOf(stream, session, from);
    const id =
      prompt === undefined
        ? undefined
        : events.find(
            (event) => event.type === 'session.tool.called' && event.data.input?.prompt === prompt,
          )?.data.id;
    if (prompt !== undefined && id === undefined) return undefined;
    return events.find(
      (event) =>
        (event.type === 'session.tool.success' || event.type === 'session.tool.failed') &&
        (id === undefined || event.data.id === id),
    );
  });

/** An instance of `binary` with the mock LLM and a root session `parent`. */
export async function startWorld(binary: string, config: Record<string, unknown> = {}) {
  const { mock, sandbox } = await prepare({ config });
  const instance = await startOpencode({ binary, sandbox });
  const stream = await instance.events();
  const parent = (await createSession(instance, sandbox.work)).id as string;
  return { mock, sandbox, instance, stream, parent };
}

/** The model requests of children: their first user message has the prefix. */
export const childRequests = (mock: MockLlm) =>
  mock
    .turns()
    .filter((request) =>
      request.body.messages?.some(
        (message) => message.role === 'user' && String(message.content).startsWith(CHILD_PREFIX),
      ),
    );

/** The root calls LVL1X, which calls LVL2X (and so on to `levels`); `leaf` answers the last. */
export function chain(mock: MockLlm, leaf: Reply[], levels = 2) {
  const replies: Reply[] = [{ kind: 'tools', when: fromParent, calls: [subagentCall('LVL1X')] }];
  for (let level = 1; level < levels; level += 1) {
    replies.push({
      kind: 'tools',
      when: both(fromUser(`LVL${String(level)}X`), notAfterTool),
      calls: [subagentCall(`LVL${String(level + 1)}X`)],
    });
  }
  mock.script(...replies, ...leaf);
}

export const question: ToolCall = {
  name: 'question',
  args: {
    questions: [
      {
        question: 'Which one?',
        header: 'Pick',
        options: ['A', 'B'].map((label) => ({ label, description: label })),
      },
    ],
  },
};
