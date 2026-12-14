// Probes for v0.8.0 (#389, part of #19): what OpenCode does with instruction files and with the todo
// tool, before #391 builds the instance configuration (SPEC-CFG-01, SPEC-CFG-04) and #392 the todo
// list (SPEC-CHAT-13). Each pins one finding of the plan (P1 to P6) and fails when a version
// changes it; docs/specs/client-instructions-config.md and chat-editor.md ("Probe results") cite
// the test names by their start.
//
// A change of an instruction file is seen by OpenCode's file watcher a moment after the write
// (about 100 to 150 ms on 2.4.1): a message sent before that still has the old text. The probes
// therefore send turns until the change shows (`untilRequest`), never after a fixed pause.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanUp,
  createSession,
  type EventStream,
  eventsOf,
  type Instance,
  MODEL,
  type OpenCodeEvent,
  prepare,
  PROVIDER,
  runTurn,
  type Sandbox,
  startOpencode,
} from './harness';
import {
  both,
  containing,
  fromUser,
  type LoggedRequest,
  type MockLlm,
  notAfterTool,
  subagentCall,
} from './mock-llm';
import {
  asked,
  CHILD_PREFIX,
  childRequests,
  git,
  requireGit,
  settle,
  toolNames,
} from './subagents';
import { TARGETS } from './versions';

afterEach(cleanUp);

/** `OPENCODE_CONFIG_CONTENT` with `value` as JSON, the way #391 passes the extension's layer. */
const configContent = (value: unknown) => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify(value) });

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : JSON.stringify(content ?? '');

/** The system prompt of a model request. */
const systemOf = (request: LoggedRequest | undefined): string => {
  const first = request?.body.messages?.[0];
  return first?.role === 'system' ? textOf(first.content) : '';
};

/** The `<system-update>` user messages of a model request, as text, in order. */
const updatesIn = (request: LoggedRequest | undefined): string[] =>
  (request?.body.messages ?? [])
    .filter((message) => message.role === 'user')
    .map((message) => textOf(message.content))
    .filter((text) => text.startsWith('<system-update>'));

/** How OpenCode shows one file in the system prompt and in an update. */
const section = (path: string, content: string) => `Instructions from: ${path}\n${content}`;
/** The text of `session.instructions.updated` for files that changed. */
const changedText = (...sections: string[]) =>
  `The instructions changed:\n${sections.join('\n\n')}`;
/** The user message OpenCode puts before the prompt for an update. */
const wrapped = (text: string) => `<system-update>\n${text}\n</system-update>`;

/** The `session.instructions.updated` events of a session, from stream index `from` on. */
const instructionEvents = (stream: EventStream, id: string, from = 0): OpenCodeEvent[] =>
  eventsOf(stream, id, from).filter((event) => event.type === 'session.instructions.updated');

/** The session's messages, oldest first. */
async function history(instance: Instance, id: string): Promise<any[]> {
  const result = await instance.api('GET', `/api/session/${id}/message?limit=200`);
  expect(result.status).toBe(200);
  return (result.body.data as any[]).toReversed();
}

let polls = 0;

/**
 * Sends turns in session `id` until the model request matches `check`: OpenCode's file watcher has
 * seen the change. At most `max` turns, 100 ms apart (the watcher needs about 100 to 150 ms on
 * 2.4.1). Resolves the matching request and the stream index before its turn.
 */
async function untilRequest(
  world: { instance: Instance; stream: EventStream; mock: MockLlm },
  id: string,
  what: string,
  check: (request: LoggedRequest) => boolean,
  max = 50,
): Promise<{ request: LoggedRequest; from: number; turns: number }> {
  for (let turn = 1; turn <= max; turn += 1) {
    const from = world.stream.mark();
    const before = world.mock.turns().length;
    polls += 1;
    await runTurn(world.instance, world.stream, id, `POLL-${String(polls)}`);
    const request = world.mock.turns()[before];
    if (request && check(request)) return { request, from, turns: turn };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no model request within ${String(max)} turns: ${what}`);
}

const carrying = (marker: string) => (request: LoggedRequest) => request.text.includes(marker);

/**
 * Sends turns in session `id` for `ms`, 100 ms apart, and resolves their model requests: for a
 * check that something does not come within ten times the watcher's delay. Such a check can pass
 * wrongly, never fail wrongly.
 */
async function turnsFor(
  world: { instance: Instance; stream: EventStream; mock: MockLlm },
  id: string,
  ms: number,
): Promise<LoggedRequest[]> {
  const found: LoggedRequest[] = [];
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const before = world.mock.turns().length;
    polls += 1;
    await runTurn(world.instance, world.stream, id, `QUIET-${String(polls)}`);
    const request = world.mock.turns()[before];
    if (request) found.push(request);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return found;
}

/** Sets the mock model's context to 100 M tokens: a file of 10 MB fits, no compaction starts. */
function bigContext(sandbox: Sandbox): void {
  const path = join(sandbox.config, 'opencode', 'opencode.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  config.providers[PROVIDER].models[MODEL].limit.context = 100_000_000;
  writeFileSync(path, JSON.stringify(config, null, 2));
}

/** An instance with the extension's layer `content`, a session and its first turn. */
async function startWith(
  binary: string,
  setup: (sandbox: Sandbox) => Record<string, unknown> | undefined,
  options: { env?: Record<string, string | undefined>; big?: boolean } = {},
) {
  const { mock, sandbox } = await prepare();
  if (options.big) bigContext(sandbox);
  const content = setup(sandbox);
  const instance = await startOpencode({
    binary,
    sandbox,
    env: { ...(content === undefined ? {} : configContent(content)), ...options.env },
  });
  const stream = await instance.events();
  const id = (await createSession(instance, sandbox.work)).id as string;
  const first = await runTurn(instance, stream, id, 'FIRST');
  return { mock, sandbox, instance, stream, id, first, world: { instance, stream, mock } };
}

/** An atomic write: a temporary file in the same folder, renamed over the target. */
function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  // -----------------------------------------------------------------------------------------------
  // P1: the sources and their order
  // -----------------------------------------------------------------------------------------------

  it('P1 (SPEC-CFG-01 AC-1, FR-CFG-09): a global AGENTS.md, a project AGENTS.md, the user config `instructions`, the project `opencode.json` `instructions` and ours in OPENCODE_CONFIG_CONTENT all reach the system prompt, in this order, each as "Instructions from: <path>\\n<text>"; nothing goes into the user message; the user config file is byte-identical afterwards', async () => {
    const { mock, sandbox } = await prepare();
    const userConfig = join(sandbox.config, 'opencode', 'opencode.json');
    const userFile = join(sandbox.root, 'user-instructions.md');
    const config = JSON.parse(readFileSync(userConfig, 'utf8'));
    writeFileSync(userConfig, JSON.stringify({ ...config, instructions: [userFile] }, null, 2));
    const userBytes = readFileSync(userConfig);
    const files = {
      globalAgents: [join(sandbox.config, 'opencode', 'AGENTS.md'), 'MARK-GLOBAL-AGENTS\n'],
      projectAgents: [join(sandbox.work, 'AGENTS.md'), 'MARK-PROJECT-AGENTS\n'],
      user: [userFile, 'MARK-USER\n'],
      project: [join(sandbox.work, 'project-instructions.md'), 'MARK-PROJECT\n'],
      ours: [join(sandbox.root, 'storage', 'combined.md'), 'MARK-OURS\n'],
    } as const;
    mkdirSync(join(sandbox.root, 'storage'));
    for (const [path, text] of Object.values(files)) writeFileSync(path, text);
    writeFileSync(
      join(sandbox.work, 'opencode.json'),
      JSON.stringify({ instructions: ['project-instructions.md'] }),
    );
    const instance = await startOpencode({
      binary,
      sandbox,
      env: configContent({ instructions: [files.ours[0]] }),
    });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    await runTurn(instance, stream, id, 'HELLO');

    const request = mock.turns()[0];
    const system = systemOf(request);
    // One block, in this order: AGENTS.md first (global, then project), then the `instructions`
    // of the config layers from the lowest to the highest (user, project, OPENCODE_CONFIG_CONTENT).
    expect(system).toContain(
      Object.values(files)
        .map(([path, text]) => section(path, text))
        .join('\n\n'),
    );
    expect(request?.body.messages?.map((message) => message.role)).toEqual(['system', 'user']);
    expect(textOf(request?.body.messages?.[1]?.content)).toBe('HELLO');
    expect(readFileSync(userConfig).equals(userBytes)).toBe(true);

    // The first turn of a session announces every section with its hash and no text, and adds no
    // message to the history.
    const [initial, ...later] = instructionEvents(stream, id);
    expect(later).toEqual([]);
    expect(initial?.data.text).toBeUndefined();
    expect(Object.keys(initial?.data.delta ?? {})).toContain('core/instructions');
    expect(initial?.data.delta['core/instructions']).toMatch(/^[0-9a-f]{64}$/);
    expect((await history(instance, id)).filter((message) => message.type === 'system')).toEqual(
      [],
    );
  });

  it("P1 (SPEC-CFG-01, the [VERIFY] file list): `GET /api/config` lists, lowest priority first, the global opencode.json and opencode.jsonc, the global directory, the opencode.json of each folder above, the folder's opencode.json, opencode.jsonc, .opencode/opencode.json and .opencode/opencode.jsonc, and OPENCODE_CONFIG_CONTENT last without a path; config.json and ~/.opencode are not read; OPENCODE_CONFIG comes after the global files; OPENCODE_CONFIG_DIR replaces the global directory", async () => {
    for (const variant of ['default', 'env'] as const) {
      const { mock, sandbox } = await prepare();
      const userConfig = join(sandbox.config, 'opencode', 'opencode.json');
      const user = JSON.parse(readFileSync(userConfig, 'utf8'));
      const files: Record<string, string> = {
        globalJson: userConfig,
        globalJsonc: join(sandbox.config, 'opencode', 'opencode.jsonc'),
        globalConfigJson: join(sandbox.config, 'opencode', 'config.json'),
        homeDot: join(sandbox.home, '.opencode', 'opencode.json'),
        envConfig: join(sandbox.root, 'custom.jsonc'),
        envDir: join(sandbox.root, 'config-dir', 'opencode.json'),
        parent: join(sandbox.root, 'opencode.json'),
        json: join(sandbox.work, 'opencode.json'),
        jsonc: join(sandbox.work, 'opencode.jsonc'),
        dotJson: join(sandbox.work, '.opencode', 'opencode.json'),
        dotJsonc: join(sandbox.work, '.opencode', 'opencode.jsonc'),
      };
      for (const [name, path] of Object.entries(files)) {
        mkdirSync(join(path, '..'), { recursive: true });
        const marker = join(sandbox.root, `${name}.md`);
        writeFileSync(marker, `MARK-${name}\n`);
        if (name === 'globalJson') {
          writeFileSync(path, JSON.stringify({ ...user, instructions: [marker] }, null, 2));
        } else {
          // JSONC: a comment and a trailing comma.
          writeFileSync(
            path,
            `{\n  // ${name}\n  "instructions": [${JSON.stringify(marker)}],\n}\n`,
          );
        }
      }
      // The mock provider in the highest layer too: OPENCODE_CONFIG_DIR hides the user config, and
      // no model may be asked but the mock.
      const env: Record<string, string> = configContent({
        providers: user.providers,
        model: user.model,
      });
      if (variant === 'env') {
        env.OPENCODE_CONFIG = files.envConfig!;
        env.OPENCODE_CONFIG_DIR = join(sandbox.root, 'config-dir');
      }
      const instance = await startOpencode({ binary, sandbox, env });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      await runTurn(instance, stream, id, 'HELLO');

      const config = await instance.api(
        'GET',
        `/api/config?location[directory]=${encodeURIComponent(sandbox.work)}`,
      );
      expect(config.status).toBe(200);
      const listed = (config.body as any[]).map((entry) =>
        entry.path === undefined
          ? `${entry.type as string} (no path)`
          : `${entry.type as string} ${(entry.path as string).replace(sandbox.root, '<root>')}`,
      );
      const project = [
        'document <root>/opencode.json',
        'document <root>/work/opencode.json',
        'document <root>/work/opencode.jsonc',
        'document <root>/work/.opencode/opencode.json',
        'document <root>/work/.opencode/opencode.jsonc',
        'directory <root>/work/.opencode',
        'document (no path)',
      ];
      expect(listed).toEqual(
        variant === 'default'
          ? [
              'document <root>/home/.config/opencode/opencode.json',
              'document <root>/home/.config/opencode/opencode.jsonc',
              'directory <root>/home/.config/opencode',
              ...project,
            ]
          : [
              'document <root>/config-dir/opencode.json',
              'directory <root>/config-dir',
              'document <root>/custom.jsonc',
              ...project,
            ],
      );
      // The `instructions` of these documents reach the model in the same order.
      const system = systemOf(mock.turns()[0]);
      const order = Object.keys(files)
        .map((name) => [name, system.indexOf(`MARK-${name}\n`)] as const)
        .filter(([, at]) => at >= 0)
        .toSorted((a, b) => a[1] - b[1])
        .map(([name]) => name);
      const local = ['parent', 'json', 'jsonc', 'dotJson', 'dotJsonc'];
      expect(order).toEqual(
        variant === 'default'
          ? ['globalJson', 'globalJsonc', ...local]
          : ['envDir', 'envConfig', ...local],
      );
      await cleanUp();
    }
  });

  // -----------------------------------------------------------------------------------------------
  // P2: a changed file
  // -----------------------------------------------------------------------------------------------

  it('P2 (SPEC-CFG-04 AC-2, FR-CFG-14): a changed file reaches the model without a restart as a `<system-update>` user message before the prompt, once the watcher saw it (the system prompt keeps the first text); `session.instructions.updated` has `delta: {"core/instructions": <hash>}` and the text; the history has a `system` message "Instructions updated: core/instructions"; the same text again, an emptied file, one line and an atomic rename', async () => {
    let ours = '';
    let other = '';
    const { mock, instance, stream, id, world } = await startWith(binary, (sandbox) => {
      ours = join(sandbox.root, 'storage', 'combined.md');
      other = join(sandbox.root, 'other.md');
      mkdirSync(join(sandbox.root, 'storage'));
      writeFileSync(ours, 'V1-MARK\n');
      writeFileSync(other, 'OTHER1-MARK\n');
      return { instructions: [ours, other] };
    });
    const firstSystem = systemOf(mock.turns()[0]);
    expect(firstSystem).toContain(
      `${section(ours, 'V1-MARK\n')}\n\n${section(other, 'OTHER1-MARK\n')}`,
    );

    /** Changes a file, waits until the model sees it and checks the update everywhere. */
    const change = async (write: () => void, marker: string, text: string) => {
      write();
      const { request, from } = await untilRequest(world, id, marker, carrying(marker));
      // The system prompt stays as it was (prompt caching survives); the update is one user
      // message right before the prompt.
      expect(systemOf(request)).toBe(firstSystem);
      const messages = request.body.messages ?? [];
      expect(textOf(messages.at(-2)?.content)).toBe(wrapped(text));
      expect(updatesIn(request).at(-1)).toBe(wrapped(text));
      const events = instructionEvents(stream, id, from);
      expect(events.map((event) => event.data)).toEqual([
        {
          sessionID: id,
          delta: { 'core/instructions': expect.stringMatching(/^[0-9a-f]{64}$/) },
          text,
        },
      ]);
      return events[0]!;
    };

    // n: a new text.
    const v2 = await change(
      () => writeFileSync(ours, 'V2-MARK\n'),
      'V2-MARK',
      changedText(section(ours, 'V2-MARK\n')),
    );
    // The same text again changes nothing: the next change (of the other file) is the only update,
    // and names only that file.
    writeFileSync(ours, 'V2-MARK\n');
    await change(
      () => writeFileSync(other, 'OTHER2-MARK\n'),
      'OTHER2-MARK',
      changedText(section(other, 'OTHER2-MARK\n')),
    );
    // An atomic write (temporary file, rename) is seen like any write, also again.
    await change(
      () => writeAtomic(ours, 'V3-MARK\n'),
      'V3-MARK',
      changedText(section(ours, 'V3-MARK\n')),
    );
    await change(
      () => writeAtomic(ours, 'V4-MARK\n'),
      'V4-MARK',
      changedText(section(ours, 'V4-MARK\n')),
    );
    // 1: one line without a line break.
    await change(
      () => writeFileSync(ours, 'V5-LINE'),
      'V5-LINE',
      changedText(section(ours, 'V5-LINE')),
    );
    // 0: emptied. The file stays a source: its header with no text.
    const emptied = changedText(section(ours, ''));
    writeFileSync(ours, '');
    const { request } = await untilRequest(world, id, 'the emptied file', (r) =>
      updatesIn(r).includes(wrapped(emptied)),
    );
    expect(systemOf(request)).toBe(firstSystem);
    // A changed hash for every change.
    expect(v2.data.delta['core/instructions']).not.toBe(
      instructionEvents(stream, id).at(-1)?.data.delta['core/instructions'],
    );

    // Every update with a text is a `system` message of the history, in order; the first turn's
    // is not.
    const updates = instructionEvents(stream, id)
      .map((event) => event.data.text as string | undefined)
      .filter((text) => text !== undefined);
    expect(updates).toHaveLength(6);
    const system = (await history(instance, id)).filter((message) => message.type === 'system');
    expect(system.map((message) => message.text)).toEqual(updates);
    for (const message of system) {
      expect(message).toMatchObject({
        type: 'system',
        description: 'Instructions updated: core/instructions',
        time: { created: expect.any(Number) },
      });
      expect(message.id).toMatch(/^msg_/);
    }
  });

  it('P2 (SPEC-CFG-04): a removed file "no longer applies"; the last ones removed are `delta: {"core/instructions": "removed"}`; a file created again at the same path is not seen by itself, only with the next change of another instruction file', async () => {
    let ours = '';
    let other = '';
    const { mock, stream, id, world } = await startWith(binary, (box) => {
      ours = join(box.root, 'combined.md');
      other = join(box.root, 'other.md');
      writeFileSync(ours, 'V1-MARK\n');
      writeFileSync(other, 'OTHER1-MARK\n');
      return { instructions: [ours, other] };
    });
    const firstSystem = systemOf(mock.turns()[0]);

    rmSync(ours);
    const removed = `The instructions from ${ours} no longer apply.`;
    let found = await untilRequest(world, id, 'the removal', (r) =>
      updatesIn(r).includes(wrapped(removed)),
    );
    expect(systemOf(found.request)).toBe(firstSystem);
    expect(instructionEvents(stream, id, found.from).map((event) => event.data)).toEqual([
      {
        sessionID: id,
        delta: { 'core/instructions': expect.stringMatching(/^[0-9a-f]{64}$/) },
        text: removed,
      },
    ]);

    // Created again: not seen by itself, for ten times the watcher's delay.
    writeFileSync(ours, 'AGAIN-MARK\n');
    for (const request of await turnsFor(world, id, 1500)) {
      expect(request.text).not.toContain('AGAIN-MARK');
    }
    // The next change of the other file brings it back with that change.
    writeFileSync(other, 'OTHER2-MARK\n');
    found = await untilRequest(world, id, 'the other change', carrying('OTHER2-MARK'));
    const update = instructionEvents(stream, id, found.from)[0]?.data.text as string;
    // A file that comes back is "New instructions apply from:", before the files that changed.
    expect(update).toBe(
      `New instructions apply from:\n${section(ours, 'AGAIN-MARK\n')}\n\n${changedText(section(other, 'OTHER2-MARK\n'))}`,
    );
    expect(updatesIn(found.request).at(-1)).toBe(wrapped(update));

    // The last files removed: the whole section goes.
    rmSync(ours);
    rmSync(other);
    const gone = 'Previously loaded instructions no longer apply.';
    found = await untilRequest(world, id, 'the last removal', (r) =>
      updatesIn(r).includes(wrapped(gone)),
    );
    expect(instructionEvents(stream, id, found.from).map((event) => event.data)).toEqual([
      { sessionID: id, delta: { 'core/instructions': 'removed' }, text: gone },
    ]);
  });

  it('P2, P3 (FR-CFG-14): 1 MB written while the instance runs reaches the next requests whole, as an update of 1 MB', async () => {
    let ours = '';
    const { id, world, stream } = await startWith(
      binary,
      (sandbox) => {
        ours = join(sandbox.root, 'combined.md');
        writeFileSync(ours, 'V1-MARK\n');
        return { instructions: [ours] };
      },
      { big: true },
    );
    const big = `BIG-START ${'z'.repeat(1024 * 1024)} BIG-END\n`;
    writeFileSync(ours, big);
    const { request, from } = await untilRequest(world, id, 'the 1 MB update', carrying('BIG-END'));
    expect(updatesIn(request).at(-1)).toBe(wrapped(changedText(section(ours, big))));
    expect(instructionEvents(stream, id, from)[0]?.data.text).toHaveLength(
      changedText(section(ours, big)).length,
    );
  });

  it('P2 (SPEC-CFG-04, FR-CFG-14): in a running turn, a change the watcher saw reaches the next step of the same turn as a `<system-update>` after the tool result', async () => {
    let ours = '';
    const { mock, instance, stream, sandbox, world } = await startWith(binary, (box) => {
      ours = join(box.root, 'combined.md');
      writeFileSync(ours, 'V1-MARK\n');
      return { instructions: [ours] };
    });
    const busy = (await createSession(instance, sandbox.work)).id as string;
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('RUNNING'), notAfterTool),
        calls: [{ name: 'read', args: { path: 'missing.txt' } }],
        after: gate,
      },
      { kind: 'text', when: containing('RUNNING'), text: 'done' },
    );
    const before = mock.turns().length;
    const turn = runTurn(instance, stream, busy, 'RUNNING');
    // The first step's request has been built (with the old text) before the file changes.
    await asked(mock, 'RUNNING');
    writeFileSync(ours, 'V2-MARK\n');
    // A second session shows when the watcher has seen it; then the first step may end.
    const probe = (await createSession(instance, sandbox.work)).id as string;
    await untilRequest(world, probe, 'the change', carrying('V2-MARK'));
    open();
    expect((await turn).type).toBe('session.execution.succeeded');

    const steps = mock.turns().slice(before).filter(containing('RUNNING'));
    expect(steps).toHaveLength(2);
    expect(steps[0]?.text).not.toContain('V2-MARK');
    expect(systemOf(steps[1])).toBe(systemOf(steps[0]));
    expect(steps[1]?.body.messages?.slice(-3).map((message) => message.role)).toEqual([
      'assistant',
      'tool',
      'user',
    ]);
    expect(textOf(steps[1]?.body.messages?.at(-1)?.content)).toBe(
      wrapped(changedText(section(ours, 'V2-MARK\n'))),
    );
  });

  it('P2 (SPEC-CFG-04 AC-3): a subagent started after a change has the new text in its system prompt; a resumed subagent gets the change as a `<system-update>` and as a `system` message of its history', async () => {
    let ours = '';
    const { mock, instance, stream, id, world } = await startWith(binary, (sandbox) => {
      ours = join(sandbox.root, 'combined.md');
      writeFileSync(ours, 'V1-MARK\n');
      return { instructions: [ours] };
    });
    mock.script({
      kind: 'tools',
      when: both(fromUser('PARENT'), notAfterTool),
      calls: [subagentCall('KID1')],
    });
    await runTurn(instance, stream, id, 'PARENT');
    await settle(instance);
    const child = stream.events.find(
      (event) => event.type === 'session.created' && event.data.parentID === id,
    )?.data.sessionID as string;
    expect(systemOf(childRequests(mock)[0])).toContain(section(ours, 'V1-MARK\n'));

    writeFileSync(ours, 'V2-MARK\n');
    await untilRequest(world, id, 'the change', carrying('V2-MARK'));
    const from = stream.mark();
    const before = mock.turns().length;
    mock.script({
      kind: 'tools',
      when: both(fromUser('AGAIN'), notAfterTool),
      calls: [subagentCall('KID2'), subagentCall('KID3', { sessionID: child })],
    });
    await runTurn(instance, stream, id, 'AGAIN');
    await settle(instance);
    const requests = mock.turns().slice(before);
    const fresh = requests.find(fromUser('KID2'));
    const resumed = requests.find(fromUser('KID3'));
    expect(textOf(fresh?.body.messages?.[1]?.content).startsWith(CHILD_PREFIX)).toBe(true);
    expect(systemOf(fresh)).toContain(section(ours, 'V2-MARK\n'));
    expect(systemOf(resumed)).toContain(section(ours, 'V1-MARK\n'));
    const update = wrapped(changedText(section(ours, 'V2-MARK\n')));
    expect(updatesIn(resumed)).toEqual([update]);
    expect(textOf(resumed?.body.messages?.at(-2)?.content)).toBe(update);
    expect(instructionEvents(stream, child, from).map((event) => event.data.text)).toEqual([
      changedText(section(ours, 'V2-MARK\n')),
    ]);
    expect(
      (await history(instance, child))
        .filter((message) => message.type === 'system')
        .map((message) => message.description),
    ).toEqual(['Instructions updated: core/instructions']);
  });

  // -----------------------------------------------------------------------------------------------
  // P3: paths and sizes
  // -----------------------------------------------------------------------------------------------

  it('P3: a file missing at the start is no error (nothing on stderr, no `core/instructions` section); created later it is not seen by itself, only with the next change of another instruction file', async () => {
    // 0: no file at all.
    {
      const { mock, instance, stream, id, first } = await startWith(binary, (sandbox) => ({
        instructions: [join(sandbox.root, 'missing.md')],
      }));
      expect(first.type).toBe('session.execution.succeeded');
      expect(systemOf(mock.turns()[0])).not.toContain('Instructions from:');
      expect(Object.keys(instructionEvents(stream, id)[0]?.data.delta ?? {})).not.toContain(
        'core/instructions',
      );
      expect(instance.stderr()).toBe('');
      await cleanUp();
    }
    // Missing next to another file, then created.
    let ours = '';
    let other = '';
    const { mock, instance, stream, id, world, sandbox } = await startWith(binary, (box) => {
      ours = join(box.root, 'later', 'combined.md');
      other = join(box.root, 'other.md');
      writeFileSync(other, 'OTHER1-MARK\n');
      return { instructions: [ours, other] };
    });
    expect(systemOf(mock.turns()[0])).toContain(section(other, 'OTHER1-MARK\n'));
    expect(systemOf(mock.turns()[0])).not.toContain(ours);
    mkdirSync(join(sandbox.root, 'later'));
    writeFileSync(ours, 'LATE-MARK\n');
    for (const request of await turnsFor(world, id, 1500)) {
      expect(request.text).not.toContain('LATE-MARK');
    }
    // A new session does not have it either.
    const fresh = (await createSession(instance, sandbox.work)).id as string;
    const at = mock.turns().length;
    await runTurn(instance, stream, fresh, 'FRESH');
    expect(mock.turns()[at]?.text).not.toContain('LATE-MARK');
    writeFileSync(other, 'OTHER2-MARK\n');
    const found = await untilRequest(world, id, 'the other change', carrying('OTHER2-MARK'));
    const update = instructionEvents(stream, id, found.from)[0]?.data.text as string;
    expect(update).toBe(
      `New instructions apply from:\n${section(ours, 'LATE-MARK\n')}\n\n${changedText(section(other, 'OTHER2-MARK\n'))}`,
    );
    expect(instance.stderr()).toBe('');
  });

  it.each([
    { name: 'with space', decoy: undefined },
    { name: 'nön-äscii ü 日本', decoy: undefined },
    { name: 'st*ar', decoy: 'stXar' },
    { name: 'q?m', decoy: 'qXm' },
    { name: 'br[ack]et', decoy: 'braet' },
    { name: 'cu{r,l}y', decoy: 'cury' },
  ])(
    'P3: an absolute path whose folder is "$name" is read as it is, and a folder a glob would match ($decoy) is not read',
    async ({ name, decoy }) => {
      let ours = '';
      const { mock } = await startWith(binary, (sandbox) => {
        ours = join(sandbox.root, name, 'combined.md');
        mkdirSync(join(sandbox.root, name));
        writeFileSync(ours, 'REAL-MARK\n');
        if (decoy) {
          mkdirSync(join(sandbox.root, decoy));
          writeFileSync(join(sandbox.root, decoy, 'combined.md'), 'DECOY-MARK\n');
        }
        return { instructions: [ours] };
      });
      expect(systemOf(mock.turns()[0])).toContain(section(ours, 'REAL-MARK\n'));
      expect(mock.turns()[0]?.text).not.toContain('DECOY-MARK');
    },
  );

  it('P3: a pattern in `instructions` is a glob: `*.md` reads every match', async () => {
    const { mock } = await startWith(binary, (sandbox) => {
      mkdirSync(join(sandbox.root, 'g'));
      writeFileSync(join(sandbox.root, 'g', 'a.md'), 'GA-MARK\n');
      writeFileSync(join(sandbox.root, 'g', 'b.md'), 'GB-MARK\n');
      return { instructions: [join(sandbox.root, 'g', '*.md')] };
    });
    expect(systemOf(mock.turns()[0])).toContain('GA-MARK');
    expect(systemOf(mock.turns()[0])).toContain('GB-MARK');
  });

  it.each([
    { size: '1 MB', bytes: 1024 * 1024 },
    { size: '10 MB', bytes: 10 * 1024 * 1024 },
  ])(
    'P3: a file of $size is not cut: the whole text is in the system prompt',
    async ({ bytes }) => {
      let ours = '';
      const text = `MARK-START ${'y'.repeat(bytes)} MARK-END\n`;
      const { mock, first } = await startWith(
        binary,
        (sandbox) => {
          ours = join(sandbox.root, 'combined.md');
          writeFileSync(ours, text);
          return { instructions: [ours] };
        },
        { big: true },
      );
      expect(first.type).toBe('session.execution.succeeded');
      expect(systemOf(mock.turns()[0])).toContain(section(ours, text));
    },
  );

  it('P3: OpenCode does not read `.opencode/vscode-instructions.md` itself', async () => {
    const { mock, instance, sandbox } = await startWith(binary, (box) => {
      mkdirSync(join(box.work, '.opencode'));
      writeFileSync(join(box.work, '.opencode', 'vscode-instructions.md'), 'MARK-DOT\n');
      return undefined;
    });
    expect(mock.turns()[0]?.text).not.toContain('MARK-DOT');
    const config = await instance.api(
      'GET',
      `/api/config?location[directory]=${encodeURIComponent(sandbox.work)}`,
    );
    expect(JSON.stringify(config.body)).not.toContain('vscode-instructions');
  });

  // -----------------------------------------------------------------------------------------------
  // P4: OPENCODE_CONFIG_CONTENT
  // -----------------------------------------------------------------------------------------------

  it('P4 (SPEC-CFG-01, FR-CFG-09): OPENCODE_CONFIG_CONTENT is one layer: a merged JSON keeps every key and is the last document of `GET /api/config`, without a path; JSONC (a comment, a trailing comma) is read; text that is not a JSON object is dropped without a word (no document, nothing on stderr) and the instance answers', async () => {
    const cases: {
      name: string;
      value: (sandbox: Sandbox) => string;
      info?: (sandbox: Sandbox) => unknown;
    }[] = [
      {
        name: 'merged',
        value: (sandbox) =>
          JSON.stringify({
            share: 'disabled',
            instructions: [join(sandbox.root, 'user.md'), join(sandbox.root, 'ours.md')],
            experimental: { todo: true },
          }),
        info: (sandbox) => ({
          share: 'disabled',
          instructions: [join(sandbox.root, 'user.md'), join(sandbox.root, 'ours.md')],
          experimental: { todo: true },
        }),
      },
      {
        name: 'jsonc',
        value: () => '{\n  // ours\n  "experimental": { "todo": true },\n}',
        info: () => ({ experimental: { todo: true } }),
      },
      { name: 'not JSON', value: () => '{not json' },
      { name: 'empty', value: () => '' },
      { name: 'an array', value: () => '[]' },
    ];
    for (const { name, value, info } of cases) {
      const { mock, sandbox } = await prepare();
      writeFileSync(join(sandbox.root, 'user.md'), 'MARK-USER\n');
      writeFileSync(join(sandbox.root, 'ours.md'), 'MARK-OURS\n');
      const instance = await startOpencode({
        binary,
        sandbox,
        env: { OPENCODE_CONFIG_CONTENT: value(sandbox) },
      });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      expect((await runTurn(instance, stream, id, 'HELLO')).type, name).toBe(
        'session.execution.succeeded',
      );
      const documents = (await instance.api('GET', '/api/config')).body as any[];
      const pathless = documents.filter((entry) => entry.path === undefined);
      if (info) {
        expect(pathless, name).toEqual([{ type: 'document', info: info(sandbox) }]);
        expect(documents.at(-1), name).toEqual(pathless[0]);
      } else {
        expect(pathless, name).toEqual([]);
      }
      if (name === 'merged') {
        expect(systemOf(mock.turns()[0])).toContain(
          `${section(join(sandbox.root, 'user.md'), 'MARK-USER\n')}\n\n${section(join(sandbox.root, 'ours.md'), 'MARK-OURS\n')}`,
        );
      }
      expect(instance.stderr(), name).toBe('');
      await cleanUp();
    }
  });

  // -----------------------------------------------------------------------------------------------
  // P5: the todo tool on and off
  // -----------------------------------------------------------------------------------------------

  const cases: {
    name: string;
    env?: Record<string, string>;
    user?: boolean;
    project?: boolean;
    on: boolean;
  }[] = [
    { name: 'nothing set', on: false },
    { name: 'the user config false', user: false, on: false },
    {
      name: 'OPENCODE_CONFIG_CONTENT true',
      env: configContent({ experimental: { todo: true } }),
      on: true,
    },
    { name: 'OPENCODE_FLAGS=todo', env: { OPENCODE_FLAGS: 'todo' }, on: true },
    { name: 'the user config true', user: true, on: true },
    { name: 'the project config true', project: true, on: true },
    {
      name: 'OPENCODE_CONFIG_CONTENT true over the user config false',
      env: configContent({ experimental: { todo: true } }),
      user: false,
      on: true,
    },
    {
      name: 'OPENCODE_CONFIG_CONTENT true over the project config false',
      env: configContent({ experimental: { todo: true } }),
      project: false,
      on: true,
    },
    {
      name: 'OPENCODE_FLAGS=todo over the user config false',
      env: { OPENCODE_FLAGS: 'todo' },
      user: false,
      on: true,
    },
    {
      name: 'OPENCODE_FLAGS=todo over the project config false',
      env: { OPENCODE_FLAGS: 'todo' },
      project: false,
      on: true,
    },
    {
      name: 'OPENCODE_FLAGS=todo over OPENCODE_CONFIG_CONTENT false',
      env: { OPENCODE_FLAGS: 'todo', ...configContent({ experimental: { todo: false } }) },
      on: true,
    },
  ];

  it.each(cases)(
    'P5 (SPEC-CFG-01 AC-2, AC-3, F6): $name: `todowrite` is offered to the parent and to its subagent: $on (no `todoread`)',
    async ({ env, user, project, on }) => {
      const { mock, sandbox } = await prepare({
        config: user === undefined ? {} : { experimental: { todo: user } },
      });
      if (project !== undefined) {
        writeFileSync(
          join(sandbox.work, 'opencode.json'),
          JSON.stringify({ experimental: { todo: project } }),
        );
      }
      const instance = await startOpencode({ binary, sandbox, env });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      mock.script({
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('KID')],
      });
      await runTurn(instance, stream, id, 'PARENT');
      await settle(instance);
      const todo = (request: LoggedRequest | undefined) =>
        toolNames(request).filter((name) => name.includes('todo'));
      const children = childRequests(mock);
      expect(children).toHaveLength(1);
      expect(todo(mock.turns()[0])).toEqual(on ? ['todowrite'] : []);
      expect(todo(children[0])).toEqual(on ? ['todowrite'] : []);
      // `GET /api/config` shows the key of each layer; OPENCODE_FLAGS is in none of them.
      const documents = (
        await instance.api(
          'GET',
          `/api/config?location[directory]=${encodeURIComponent(sandbox.work)}`,
        )
      ).body as any[];
      const values = documents
        .filter((entry) => entry.info?.experimental?.todo !== undefined)
        .map((entry) => entry.info.experimental.todo as boolean);
      const expected = [
        ...(user === undefined ? [] : [user]),
        ...(project === undefined ? [] : [project]),
        ...(env?.OPENCODE_CONFIG_CONTENT
          ? [JSON.parse(env.OPENCODE_CONFIG_CONTENT).experimental.todo as boolean]
          : []),
      ];
      expect(values).toEqual(expected);
    },
  );

  // -----------------------------------------------------------------------------------------------
  // P6: the todo tool's input and result
  // -----------------------------------------------------------------------------------------------

  it('P6 (SPEC-CHAT-13, F5): `todowrite` takes `{todos: [{content, status}]}` (status pending, in_progress, completed or cancelled; both required); its result has `metadata: {todos, truncated: false}` with `{content, status}` of each item (other keys dropped from it, kept in `input`) for 0, 1, 20, 500 and 5,000 items and an item of 10,000 and 100,000 characters; a bad input fails as `tool.execution` without metadata; the events come in the order input.started, input.ended, called, success or failed', async () => {
    const { mock, instance, stream, id } = await startWith(
      binary,
      () => ({ experimental: { todo: true } }),
      {
        big: true,
      },
    );
    const definition = mock
      .turns()[0]
      ?.body.tools?.find((tool) => tool.function.name === 'todowrite') as any;
    expect(definition.function.parameters).toEqual({
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: expect.any(String) },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'completed', 'cancelled'],
                description: expect.any(String),
              },
            },
            required: ['content', 'status'],
            additionalProperties: false,
          },
          description: expect.any(String),
        },
      },
      required: ['todos'],
      additionalProperties: false,
    });

    const STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'];
    const items = (n: number, size = 0) =>
      Array.from({ length: n }, (_, index) => ({
        content: size ? 'L'.repeat(size) : `item ${String(index)}`,
        status: STATUSES[index % 4]!,
      }));
    const good: { name: string; todos: Record<string, unknown>[]; summary: RegExp }[] = [
      { name: '0 items', todos: [], summary: /^Todos cleared$/ },
      {
        name: '1 item',
        todos: [{ content: 'one', status: 'in_progress' }],
        summary: /^Todos updated: 0\/1 completed, 1 in progress\. In progress: "one"$/,
      },
      { name: '20 items', todos: items(20), summary: /^Todos updated: 5\/20 completed/ },
      { name: '500 items', todos: items(500), summary: /^Todos updated: 125\/500 completed/ },
      { name: '5,000 items', todos: items(5000), summary: /^Todos updated: 1250\/5000 completed/ },
      {
        name: 'an item of 10,000 characters',
        todos: items(1, 10_000),
        summary: /^Todos updated: 0\/1 completed, 1 pending$/,
      },
      {
        name: 'an item of 100,000 characters',
        todos: items(1, 100_000),
        summary: /^Todos updated: 0\/1 completed, 1 pending$/,
      },
      {
        name: 'an empty text',
        todos: [{ content: '', status: 'pending' }],
        summary: /^Todos updated: 0\/1 completed, 1 pending$/,
      },
      {
        name: 'other keys',
        todos: [{ content: 'x', status: 'pending', priority: 'high', id: 'a1' }],
        summary: /^Todos updated: 0\/1 completed, 1 pending$/,
      },
    ];
    const bad: { name: string; input: Record<string, unknown>; message: string }[] = [
      {
        name: 'an unknown status',
        input: { todos: [{ content: 'x', status: 'blocked' }] },
        message:
          '- todos[0].status: Expected "pending" | "in_progress" | "completed" | "cancelled"',
      },
      {
        name: 'no status',
        input: { todos: [{ content: 'x' }] },
        message: '- todos[0].status: Missing key',
      },
      { name: 'todos no array', input: { todos: 'x' }, message: '- todos: Expected array' },
      { name: 'no todos', input: {}, message: '- todos: Missing key' },
    ];
    const call = async (name: string, input: Record<string, unknown>) => {
      mock.script({
        kind: 'tools',
        when: both(fromUser(`TODO ${name}`), notAfterTool),
        calls: [{ name: 'todowrite', args: input }],
      });
      const from = stream.mark();
      await runTurn(instance, stream, id, `TODO ${name}`);
      return eventsOf(stream, id, from).filter((event) => event.type.startsWith('session.tool.'));
    };
    for (const { name, todos, summary } of good) {
      const events = await call(name, { todos });
      expect(
        events.map((event) => event.type),
        name,
      ).toEqual([
        'session.tool.input.started',
        'session.tool.input.ended',
        'session.tool.called',
        'session.tool.success',
      ]);
      const success = events.at(-1)!.data;
      expect(events[2]?.data.input, name).toEqual({ todos });
      expect(success.metadata, name).toEqual({
        todos: todos.map(({ content, status }) => ({ content, status })),
        truncated: false,
      });
      expect(success.content, name).toEqual([
        { type: 'text', text: expect.stringMatching(summary) },
      ]);
    }
    for (const { name, input, message } of bad) {
      const events = await call(name, input);
      expect(
        events.map((event) => event.type),
        name,
      ).toEqual([
        'session.tool.input.started',
        'session.tool.input.ended',
        'session.tool.called',
        'session.tool.failed',
      ]);
      const failed = events.at(-1)!.data;
      expect(failed.error.type, name).toBe('tool.execution');
      expect(failed.error.message, name).toContain('Invalid arguments for tool "todowrite"');
      expect(failed.error.message, name).toContain(message);
      expect(failed.metadata, name).toBeUndefined();
    }
    // The history has the same parts: completed with input, content and metadata; failed with
    // input and error.
    const parts = (await history(instance, id))
      .flatMap((message) => (message.content ?? []) as any[])
      .filter((part) => part.type === 'tool' && part.name === 'todowrite');
    expect(parts).toHaveLength(good.length + bad.length);
    expect(parts.slice(0, good.length).map((part) => Object.keys(part.state).toSorted())).toEqual(
      good.map(() => ['content', 'input', 'metadata', 'status']),
    );
    expect(parts.slice(good.length).map((part) => Object.keys(part.state).toSorted())).toEqual(
      bad.map(() => ['error', 'input', 'status']),
    );
  });

  it("P6 (SPEC-CHAT-13, F5): a subagent's list is in its own session only; a staged revert keeps the reverted `todowrite` parts in `GET .../message` (the boundary is `revert.messageID`); after a compaction the parts stay in the history and the model sees the list only in the summary's recent context", async () => {
    requireGit();
    const { mock, instance, stream, id } = await startWith(binary, (box) => {
      git(box.work, 'init', '-q', '-b', 'main');
      return { experimental: { todo: true } };
    });
    const list = (tag: string) => ({
      todos: [
        { content: `${tag} a`, status: 'completed' },
        { content: `${tag} b`, status: 'in_progress' },
      ],
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [{ name: 'todowrite', args: list('parent') }, subagentCall('KID')],
      },
      {
        kind: 'tools',
        when: both(fromUser('KID'), notAfterTool),
        calls: [{ name: 'todowrite', args: list('child') }],
      },
    );
    await runTurn(instance, stream, id, 'PARENT');
    await settle(instance);
    const child = stream.events.find(
      (event) => event.type === 'session.created' && event.data.parentID === id,
    )?.data.sessionID as string;
    const lists = async (session: string) =>
      (await history(instance, session))
        .flatMap((message) => (message.content ?? []) as any[])
        .filter((part) => part.type === 'tool' && part.name === 'todowrite')
        .map((part) =>
          (part.state.input.todos as { content: string }[]).map((item) => item.content),
        );
    expect(await lists(id)).toEqual([['parent a', 'parent b']]);
    expect(await lists(child)).toEqual([['child a', 'child b']]);
    expect(
      eventsOf(stream, child)
        .filter((event) => event.type === 'session.tool.success')
        .map((event) => event.data.metadata),
    ).toEqual([{ todos: list('child').todos, truncated: false }]);

    // A second list, then a staged revert to before it: the parts stay listed.
    mock.script({
      kind: 'tools',
      when: both(fromUser('SECOND'), notAfterTool),
      calls: [{ name: 'todowrite', args: list('second') }],
    });
    await runTurn(instance, stream, id, 'SECOND');
    const second = (await history(instance, id)).find(
      (message) => message.type === 'user' && message.text === 'SECOND',
    )?.id as string;
    const staged = await instance.api('POST', `/api/session/${id}/revert/stage`, {
      messageID: second,
      files: true,
    });
    expect(staged.status).toBe(200);
    expect((await instance.api('GET', `/api/session/${id}`)).body.data.revert).toMatchObject({
      messageID: second,
    });
    expect(await lists(id)).toEqual([
      ['parent a', 'parent b'],
      ['second a', 'second b'],
    ]);
    expect((await instance.api('DELETE', `/api/session/${id}/revert`)).status).toBeLessThan(300);

    // A compaction: the parts stay in the history; the model gets the summary.
    mock.script({
      kind: 'text',
      when: (request) => request.text.includes('You MUST use this format for your response'),
      text: '## Objective\nDo the thing.',
    });
    const from = stream.mark();
    expect((await instance.api('POST', `/api/session/${id}/compact`, {})).status).toBe(200);
    await stream.waitFor(
      'the compaction ended',
      (event) => event.type === 'session.compaction.ended' && event.data.sessionID === id,
      { from },
    );
    await settle(instance);
    expect(await lists(id)).toEqual([
      ['parent a', 'parent b'],
      ['second a', 'second b'],
    ]);
    const before = mock.turns().length;
    await runTurn(instance, stream, id, 'AFTER');
    const request = mock.turns()[before];
    expect(request?.body.messages?.some((message) => message.tool_calls !== undefined)).toBe(false);
    expect(textOf(request?.body.messages?.[1]?.content)).toContain('<conversation-checkpoint>');
  });
});
