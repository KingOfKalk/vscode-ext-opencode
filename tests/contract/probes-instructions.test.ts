// Probes for v0.8.0 (#389, part of #19): what OpenCode does with instruction files, before #391
// builds the instance configuration (SPEC-CFG-01, SPEC-CFG-04). Each pins one finding of the plan
// (P1 to P4) and fails when a version changes it; docs/specs/client-instructions-config.md
// ("Probe results") cites the test names by their start. The probes of the todo tool (P5, P6) are
// in probes-todo.test.ts.
//
// A change of an instruction file is seen by OpenCode's file watcher a moment after the write
// (about 100 to 150 ms on 2.4.1, measured by hand): a message sent before that still has the old
// text. The probes therefore send turns until the change shows (`untilRequest`), never after a
// fixed pause.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertMockOnly,
  cleanUp,
  createSession,
  type EventStream,
  eventsOf,
  MODEL,
  type OpenCodeEvent,
  prepare,
  PROVIDER,
  runTurn,
  type Sandbox,
  startOpencode,
} from './harness';
import {
  configContent,
  history,
  mockLayer,
  startWith,
  systemOf,
  textOf,
  type World,
  writeAtomic,
} from './instance-config';
import {
  both,
  containing,
  fromUser,
  type LoggedRequest,
  notAfterTool,
  subagentCall,
} from './mock-llm';
import { asked, CHILD_PREFIX, childRequests, git, requireGit, settle } from './subagents';
import { OPENCODE_MAX_BYTES } from '../../src/instructions/combined';
import { atLeast, TARGETS } from './versions';

afterEach(cleanUp);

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

/**
 * OpenCode's file of agent instructions, in the sandbox. Spelled in two parts, so the guard of the
 * docs-only list (tests/unit/ci-docs-only.test.ts) does not take it for this repository's file.
 */
const AGENTS_MD = ['AGENTS', 'md'].join('.');

/** The sections of the system prompt the first turn of every session announces, in order. */
const FIRST_TURN_SECTIONS = [
  'core/codemode',
  'core/skill-guidance',
  'core/instructions',
  'core/date',
  'core/environment',
];

let polls = 0;

/**
 * Sends turns in session `id` until the model request matches `check`: OpenCode's file watcher has
 * seen the change. Turns 100 ms apart for at most `ms` (the watcher needs about 100 to 150 ms),
 * so a watcher that never reports fails with `what` well before the test's timeout. Resolves the
 * matching request and the stream index before its turn.
 */
async function untilRequest(
  world: World,
  id: string,
  what: string,
  check: (request: LoggedRequest) => boolean,
  ms = 10_000,
): Promise<{ request: LoggedRequest; from: number; turns: number }> {
  const end = Date.now() + ms;
  for (let turn = 1; ; turn += 1) {
    const from = world.stream.mark();
    const before = world.mock.turns().length;
    polls += 1;
    await runTurn(world.instance, world.stream, id, `POLL-${String(polls)}`);
    const request = world.mock.turns()[before];
    if (request && check(request)) return { request, from, turns: turn };
    if (Date.now() > end) {
      throw new Error(`no model request within ${String(ms)} ms (${String(turn)} turns): ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const carrying = (marker: string) => (request: LoggedRequest) => request.text.includes(marker);

/** A text of exactly `bytes` bytes: `start`, ASCII filler, `end` (#427: around OpenCode's 512 KiB). */
const sized = (start: string, end: string, bytes: number) =>
  `${start}${'z'.repeat(bytes - start.length - end.length)}${end}`;

/**
 * Sends turns in session `id` for `ms`, 100 ms apart, and resolves their model requests: for a
 * check that something does not come within ten times the watcher's delay. Such a check can pass
 * wrongly, never fail wrongly.
 */
async function turnsFor(world: World, id: string, ms: number): Promise<LoggedRequest[]> {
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

describe.each(TARGETS)('OpenCode $version', ({ binary, version }) => {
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
      globalAgents: [join(sandbox.config, 'opencode', AGENTS_MD), 'MARK-GLOBAL-AGENTS\n'],
      projectAgents: [join(sandbox.work, AGENTS_MD), 'MARK-PROJECT-AGENTS\n'],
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

    // The first turn of a session announces every section with its hash and no text, between
    // `session.execution.started` and `session.inbox.delivered`, and adds no message to the
    // history.
    const [initial, ...later] = instructionEvents(stream, id);
    expect(later).toEqual([]);
    expect(initial?.data.text).toBeUndefined();
    expect(Object.keys(initial?.data.delta ?? {})).toEqual(FIRST_TURN_SECTIONS);
    for (const hash of Object.values(initial?.data.delta ?? {})) {
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
    const types = eventsOf(stream, id).map((event) => event.type);
    const at = types.indexOf('session.instructions.updated');
    expect(types.slice(at - 1, at + 2)).toEqual([
      'session.execution.started',
      'session.instructions.updated',
      'session.inbox.delivered',
    ]);
    expect((await history(instance, id)).filter((message) => message.type === 'system')).toEqual(
      [],
    );
  });

  it("P1 (SPEC-CFG-01, the [VERIFY] file list): `GET /api/config` lists, lowest priority first, the global opencode.json and opencode.jsonc, the global directory, the opencode.json of each folder above, the folder's opencode.json, opencode.jsonc, .opencode/opencode.json and .opencode/opencode.jsonc, and OPENCODE_CONFIG_CONTENT last without a path; config.json and ~/.opencode are not read; OPENCODE_CONFIG comes after the global files (with or without OPENCODE_CONFIG_DIR); OPENCODE_CONFIG_DIR replaces the global directory", async () => {
    for (const variant of ['default', 'config', 'config and dir'] as const) {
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
      // no model may be asked but the mock (the harness refuses the start otherwise).
      const env: Record<string, string> = configContent(mockLayer(sandbox));
      if (variant !== 'default') env.OPENCODE_CONFIG = files.envConfig!;
      if (variant === 'config and dir') env.OPENCODE_CONFIG_DIR = join(sandbox.root, 'config-dir');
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
      const global = [
        'document <root>/home/.config/opencode/opencode.json',
        'document <root>/home/.config/opencode/opencode.jsonc',
        'directory <root>/home/.config/opencode',
      ];
      expect(listed, variant).toEqual(
        {
          default: [...global, ...project],
          config: [...global, 'document <root>/custom.jsonc', ...project],
          'config and dir': [
            'document <root>/config-dir/opencode.json',
            'directory <root>/config-dir',
            'document <root>/custom.jsonc',
            ...project,
          ],
        }[variant],
      );
      // The mock answered, and the `instructions` of these documents reach it in the same order.
      expect(mock.turns(), variant).toHaveLength(1);
      const system = systemOf(mock.turns()[0]);
      const order = Object.keys(files)
        .map((name) => [name, system.indexOf(`MARK-${name}\n`)] as const)
        .filter(([, at]) => at >= 0)
        .toSorted((a, b) => a[1] - b[1])
        .map(([name]) => name);
      const local = ['parent', 'json', 'jsonc', 'dotJson', 'dotJsonc'];
      expect(order, variant).toEqual(
        {
          default: ['globalJson', 'globalJsonc', ...local],
          config: ['globalJson', 'globalJsonc', 'envConfig', ...local],
          'config and dir': ['envDir', 'envConfig', ...local],
        }[variant],
      );
      await cleanUp();
    }
  });

  it('P1 (SPEC-CFG-01, a relative OPENCODE_CONFIG, #407 review): a relative path is read against the working directory of the instance, not the session folder; `~` is not expanded', async () => {
    const { mock, sandbox } = await prepare();
    const session = join(sandbox.work, 'sub');
    const places = {
      cwd: join(sandbox.work, 'custom-rel.jsonc'),
      session: join(session, 'custom-rel.jsonc'),
      root: join(sandbox.root, 'custom-rel.jsonc'),
      home: join(sandbox.home, 'custom-rel.jsonc'),
    };
    for (const [name, path] of Object.entries(places)) {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(join(sandbox.root, `${name}.md`), `MARK-${name}\n`);
      writeFileSync(path, JSON.stringify({ instructions: [join(sandbox.root, `${name}.md`)] }));
    }
    const listed = async (value: string) => {
      const env: Record<string, string> = {
        ...configContent(mockLayer(sandbox)),
        OPENCODE_CONFIG: value,
      };
      const instance = await startOpencode({ binary, sandbox, env });
      const stream = await instance.events();
      const id = (await createSession(instance, session)).id as string;
      await runTurn(instance, stream, id, 'HELLO');
      const config = await instance.api(
        'GET',
        `/api/config?location[directory]=${encodeURIComponent(session)}`,
      );
      await instance.stop(2000);
      const system = systemOf(mock.turns().at(-1));
      return {
        documents: (config.body as any[])
          .map((entry) => String(entry.path))
          .filter((path) => path.endsWith('custom-rel.jsonc'))
          .map((path) => path.replace(sandbox.root, '<root>').replaceAll('\\', '/')),
        read: Object.keys(places).filter((name) => system.includes(`MARK-${name}\n`)),
      };
    };
    expect(await listed('custom-rel.jsonc')).toEqual({
      documents: ['<root>/work/custom-rel.jsonc'],
      read: ['cwd'],
    });
    expect(await listed('~/custom-rel.jsonc')).toEqual({ documents: [], read: [] });
    // The mock answered both turns.
    expect(mock.turns()).toHaveLength(2);
  });

  it.each([
    {
      layout: 'no Git, three folders above',
      git: undefined,
      session: ['work', 'a', 'b'],
      files: { root: [], work: ['work'], a: ['work', 'a'], own: ['work', 'a', 'b'] },
    },
    {
      layout: 'the session folder is the root of a Git repository',
      git: ['work'],
      session: ['work'],
      files: { aboveRepo: [], own: ['work'] },
    },
    {
      layout: 'the session folder is a subfolder of a Git repository',
      git: ['work'],
      session: ['work', 'sub'],
      files: { aboveRepo: [], repoRoot: ['work'], own: ['work', 'sub'] },
    },
    {
      layout: 'a Git repository between the session folder and the folders above it',
      git: ['work', 'a'],
      session: ['work', 'a', 'b'],
      files: { root: [], aboveRepo: ['work'], repoRoot: ['work', 'a'], own: ['work', 'a', 'b'] },
    },
  ])(
    'P1 (SPEC-CFG-01, the folders above): $layout: the `opencode.json` of every folder above the session folder is read, from the top down, and the search does not stop at the root of a Git repository',
    async ({ git: repo, session, files }) => {
      if (repo) requireGit();
      const { mock, sandbox } = await prepare();
      const folder = (parts: string[]) => join(sandbox.root, ...parts);
      mkdirSync(folder(session), { recursive: true });
      if (repo) git(folder(repo), 'init', '-q', '-b', 'main');
      for (const [name, parts] of Object.entries(files)) {
        const marker = join(sandbox.root, `${name}.md`);
        writeFileSync(marker, `MARK-${name}\n`);
        writeFileSync(
          join(folder(parts), 'opencode.json'),
          JSON.stringify({ instructions: [marker] }),
        );
      }
      const instance = await startOpencode({
        binary,
        sandbox,
        env: configContent(mockLayer(sandbox)),
      });
      const stream = await instance.events();
      const id = (await createSession(instance, folder(session))).id as string;
      await runTurn(instance, stream, id, 'HELLO');
      const config = await instance.api(
        'GET',
        `/api/config?location[directory]=${encodeURIComponent(folder(session))}`,
      );
      expect((config.body as any[]).map((entry) => entry.path)).toEqual([
        join(sandbox.config, 'opencode', 'opencode.json'),
        join(sandbox.config, 'opencode'),
        ...Object.values(files).map((parts) => join(folder(parts), 'opencode.json')),
        undefined,
      ]);
      expect(mock.turns()).toHaveLength(1);
      const system = systemOf(mock.turns()[0]);
      expect([...system.matchAll(/MARK-(\w+)\n/g)].map((match) => match[1])).toEqual(
        Object.keys(files),
      );
    },
  );

  // -----------------------------------------------------------------------------------------------
  // P2: a changed file
  // -----------------------------------------------------------------------------------------------

  it('P2 (SPEC-CFG-04 AC-2, FR-CFG-14): a changed file reaches the model without a restart as a `<system-update>` user message before the prompt, once the watcher saw it (the system prompt keeps the first text); `session.instructions.updated` has `delta: {"core/instructions": <hash>}` and the text; the history has a `system` message "Instructions updated: core/instructions"; the same text again sends nothing; two writes with no message between are one update with the last text; an emptied file, one line, atomic renames and a write in place', async () => {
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

    // Every write but the last is atomic (a temporary file renamed over it), the way #391 writes:
    // a write in place truncates first, and the watcher may read the empty file in between.
    // n: a new text.
    const v2 = await change(
      () => writeAtomic(ours, 'V2-MARK\n'),
      'V2-MARK',
      changedText(section(ours, 'V2-MARK\n')),
    );
    // The same text again changes nothing: the next change (of the other file) is the only update,
    // and names only that file.
    writeAtomic(ours, 'V2-MARK\n');
    await change(
      () => writeAtomic(other, 'OTHER2-MARK\n'),
      'OTHER2-MARK',
      changedText(section(other, 'OTHER2-MARK\n')),
    );
    // An atomic write is seen every time.
    await change(
      () => writeAtomic(ours, 'V3-MARK\n'),
      'V3-MARK',
      changedText(section(ours, 'V3-MARK\n')),
    );
    // Two writes with no message between: the last text wins. Whether the first text reaches the
    // model depends on when the watcher sees each write (often one update, not always, #409).
    await change(
      () => {
        writeAtomic(ours, 'V4-FIRST\n');
        writeAtomic(ours, 'V4-MARK\n');
      },
      'V4-MARK',
      changedText(section(ours, 'V4-MARK\n')),
    );
    // 1: one line without a line break.
    await change(
      () => writeAtomic(ours, 'V5-LINE'),
      'V5-LINE',
      changedText(section(ours, 'V5-LINE')),
    );
    // 0: emptied. The file stays a source: its header with no text.
    const emptied = changedText(section(ours, ''));
    writeAtomic(ours, '');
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
        metadata: { notice: 'instructions', instructionSources: ['core/instructions'] },
        time: { created: expect.any(Number) },
      });
      expect(message.id).toMatch(/^msg_/);
    }

    // A write in place reaches the model too; only the turn that carries it is checked, since the
    // watcher may also have seen the truncated file.
    await change(
      () => writeFileSync(ours, 'V6-IN-PLACE\n'),
      'V6-IN-PLACE',
      changedText(section(ours, 'V6-IN-PLACE\n')),
    );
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

  it('P2, P3 (FR-CFG-14): 512 KiB written while the instance runs reaches the next requests whole, as an update of 512 KiB', async () => {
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
    const big = sized('BIG-START ', ' BIG-END\n', OPENCODE_MAX_BYTES);
    writeFileSync(ours, big);
    const { request, from } = await untilRequest(
      world,
      id,
      'the 512 KiB update',
      carrying('BIG-END'),
    );
    expect(updatesIn(request).at(-1)).toBe(wrapped(changedText(section(ours, big))));
    expect(instructionEvents(stream, id, from)[0]?.data.text).toHaveLength(
      changedText(section(ours, big)).length,
    );
  });

  it('P2 (#427): a file that grows above 512 KiB while the instance runs: up to 2.4.3 the update has it whole; from 2.4.4 on the file no longer applies', async () => {
    let ours = '';
    const { id, world } = await startWith(
      binary,
      (sandbox) => {
        ours = join(sandbox.root, 'combined.md');
        writeFileSync(ours, 'V1-MARK\n');
        return { instructions: [ours] };
      },
      { big: true },
    );
    const big = sized('BIG-START ', ' BIG-END\n', OPENCODE_MAX_BYTES + 1);
    writeFileSync(ours, big);
    const { request } = await untilRequest(world, id, 'the update', (r) => updatesIn(r).length > 0);
    if (atLeast(version, '2.4.4')) {
      // Skipped as if it were gone: it was the only file, so the whole section goes.
      expect(updatesIn(request).at(-1)).toBe(
        wrapped('Previously loaded instructions no longer apply.'),
      );
      expect(request.text).not.toContain('BIG-END');
    } else {
      expect(updatesIn(request).at(-1)).toBe(wrapped(changedText(section(ours, big))));
    }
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
    // A subagent's first turn announces the same sections as a root session's.
    const announced = instructionEvents(stream, child)[0]?.data;
    expect(Object.keys(announced?.delta ?? {})).toEqual(FIRST_TURN_SECTIONS);
    expect(announced?.text).toBeUndefined();

    writeAtomic(ours, 'V2-MARK\n');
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

  it('P3: a file of exactly 512 KiB is not cut: the whole text is in the system prompt', async () => {
    let ours = '';
    const text = sized('MARK-START ', ' MARK-END\n', OPENCODE_MAX_BYTES);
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
  });

  it.each([
    { size: '512 KiB + 1 byte', bytes: OPENCODE_MAX_BYTES + 1 },
    { size: '1 MB', bytes: 1024 * 1024 },
    { size: '10 MB', bytes: 10 * 1024 * 1024 },
  ])(
    'P3 (#427): a file of $size is whole in the system prompt up to 2.4.3 and skipped whole from 2.4.4 on',
    async ({ bytes }) => {
      let ours = '';
      const text = sized('MARK-START ', ' MARK-END\n', bytes);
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
      if (atLeast(version, '2.4.4')) {
        expect(systemOf(mock.turns()[0])).not.toContain(`Instructions from: ${ours}`);
        expect(mock.turns()[0]?.text).not.toContain('MARK-START');
      } else {
        expect(systemOf(mock.turns()[0])).toContain(section(ours, text));
      }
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

  it('P4 (SPEC-CFG-01, FR-CFG-09): OPENCODE_CONFIG_CONTENT is one layer: a merged JSON keeps every key and is the last document of `GET /api/config`, without a path; JSONC (a comment, a trailing comma) is read; text that is not a JSON object (not JSON, empty, an array, null, a number, a string, true) is dropped without a word (no document, nothing on stderr) and the instance answers', async () => {
    // The cases that OpenCode reads pin the mock in this layer; the dropped ones cannot, and the
    // user config's mock answers (checked below).
    const ours = (sandbox: Sandbox) => ({
      ...mockLayer(sandbox),
      share: 'disabled',
      instructions: [join(sandbox.root, 'user.md'), join(sandbox.root, 'ours.md')],
      experimental: { todo: true },
    });
    // `GET /api/config` shows `model` split into provider and model; every other key as it is.
    const shown = (layer: Record<string, unknown>) => ({
      ...layer,
      model: { providerID: PROVIDER, model: MODEL },
    });
    const cases: {
      name: string;
      value: (sandbox: Sandbox) => string;
      info?: (sandbox: Sandbox) => unknown;
    }[] = [
      {
        name: 'merged',
        value: (sandbox) => JSON.stringify(ours(sandbox)),
        info: (sandbox) => shown(ours(sandbox)),
      },
      {
        name: 'jsonc',
        value: (sandbox) => {
          const { providers, model } = mockLayer(sandbox);
          return `{\n  // ours\n  "providers": ${JSON.stringify(providers)},\n  "model": "${model}",\n  "experimental": { "todo": true },\n}`;
        },
        info: (sandbox) => shown({ ...mockLayer(sandbox), experimental: { todo: true } }),
      },
      { name: 'not JSON', value: () => '{not json' },
      { name: 'empty', value: () => '' },
      { name: 'an array', value: () => '[]' },
      { name: 'null', value: () => 'null' },
      { name: 'a number', value: () => '42' },
      { name: 'a string', value: () => '"x"' },
      { name: 'true', value: () => 'true' },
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
      expect(mock.turns(), name).toHaveLength(1);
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
});

// -------------------------------------------------------------------------------------------------
// The harness: no test reaches a model but the mock
// -------------------------------------------------------------------------------------------------

describe('the contract harness', () => {
  it('refuses to start OpenCode when a config layer hides the mock provider or names another model, unless OPENCODE_CONFIG_CONTENT pins the mock; the refused start spawns nothing', async () => {
    const { sandbox } = await prepare();
    const base = { HOME: sandbox.home, XDG_CONFIG_HOME: sandbox.config };
    const pinned = configContent(mockLayer(sandbox));
    // Allowed: the sandbox's user config alone, or a CONTENT without a model on top of it.
    expect(() => assertMockOnly(sandbox, base)).not.toThrow();
    expect(() =>
      assertMockOnly(sandbox, { ...base, ...configContent({ share: 'disabled' }) }),
    ).not.toThrow();
    expect(() => assertMockOnly(sandbox, { ...base, OPENCODE_CONFIG_CONTENT: '[]' })).not.toThrow();
    const refused: [string, Record<string, string | undefined>][] = [
      ['OPENCODE_CONFIG_DIR', { ...base, OPENCODE_CONFIG_DIR: join(sandbox.root, 'cfg') }],
      ['OPENCODE_CONFIG', { ...base, OPENCODE_CONFIG: join(sandbox.root, 'custom.json') }],
      ['another HOME', { ...base, HOME: sandbox.root }],
      ['another XDG_CONFIG_HOME', { ...base, XDG_CONFIG_HOME: sandbox.root }],
      ['a CONTENT with another model', { ...base, ...configContent({ model: 'opencode/x' }) }],
      [
        'a CONTENT in JSONC that names a model',
        { ...base, OPENCODE_CONFIG_CONTENT: '{ "model": "opencode/x", }' },
      ],
    ];
    for (const [name, env] of refused) {
      expect(() => assertMockOnly(sandbox, env), name).toThrow(/^refusing to start OpenCode: /);
      // Pinned in CONTENT, the same layers are allowed.
      expect(() => assertMockOnly(sandbox, { ...env, ...pinned }), name).not.toThrow();
    }
    // The user config replaced by one without the mock.
    writeFileSync(join(sandbox.config, 'opencode', 'opencode.json'), JSON.stringify({}));
    expect(() => assertMockOnly(sandbox, base)).toThrow(/the user config has no mock provider/);
    expect(() => assertMockOnly(sandbox, { ...base, ...pinned })).not.toThrow();
    // `startOpencode` checks before the spawn: the binary need not even exist.
    await expect(
      startOpencode({ binary: join(sandbox.root, 'no-such-binary'), sandbox }),
    ).rejects.toThrow(/^refusing to start OpenCode: the user config has no mock provider/);
  });
});
