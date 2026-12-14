// SPEC-CFG-01, SPEC-CFG-03, SPEC-CFG-04 (#391): the extension's own config layer, built by the
// extension's code (src/instance/configContent.ts, configFiles.ts, src/instructions/), against the
// released OpenCode binaries and the mock LLM. What OpenCode does with such a layer is pinned by
// the probes (probes-instructions.test.ts, probes-todo.test.ts); these tests check what the
// extension builds from the user's config, the levels and the settings reaches the model.
//
// Every start keeps the mock provider and model of the sandbox's user config: the extension's
// layer sets neither (the harness refuses a start that would hide them), and every test checks
// that the mock served the turns it sent.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Level, combinedText } from '../../src/instructions/combined';
import { PROJECT_FILE, readLevels } from '../../src/instructions/levels';
import { InstructionsWriter } from '../../src/instructions/writer';
import { effectiveConfig, startLayer, userContentOf } from '../../src/instance/configContent';
import { readUserConfig } from '../../src/instance/configFiles';
import { isInstructionsNotice, parseMessage } from '../../src/store/model';
import {
  cleanUp,
  createSession,
  eventsOf,
  type Instance,
  prepare,
  runTurn,
  type Sandbox,
  startOpencode,
} from './harness';
import { history, systemOf, textOf } from './instance-config';
import {
  both,
  fromUser,
  type LoggedRequest,
  type MockLlm,
  notAfterTool,
  subagentCall,
} from './mock-llm';
import { childRequests, settle, toolNames } from './subagents';
import { TARGETS } from './versions';

afterEach(cleanUp);

const quiet = { debug: () => undefined, info: () => undefined, warn: () => undefined };

/** The storage folder of a workspace, with a space and non-ASCII letters as on many machines. */
const storageOf = (sandbox: Sandbox) => join(sandbox.root, 'Workspace Störage ü');

interface Levels {
  enabled?: Partial<Record<Level, boolean>>;
  user?: string;
  workspace?: string;
  project?: string;
  trusted?: boolean;
  shipped?: string;
}

/**
 * What the host does before a spawn (host.ts `instanceConfig`), with the extension's modules: the
 * user's config files read for `experimental.todo`, the levels read, the combined file written,
 * the layer built. Resolves the layer's environment and the writer, for changes while it runs.
 */
async function extensionLayer(sandbox: Sandbox, levels: Levels, userContent?: string) {
  const storage = storageOf(sandbox);
  const workspaceFile = join(storage, 'instructions', 'workspace.md');
  if (levels.workspace !== undefined) {
    mkdirSync(join(storage, 'instructions'), { recursive: true });
    writeFileSync(workspaceFile, levels.workspace);
  }
  if (levels.project !== undefined) {
    mkdirSync(join(sandbox.work, '.opencode'), { recursive: true });
    writeFileSync(join(sandbox.work, PROJECT_FILE), levels.project);
  }
  const compute = async () => {
    const { levels: read } = await readLevels({
      enabled: { default: true, user: true, workspace: true, project: true, ...levels.enabled },
      shippedDefault: levels.shipped ?? 'MARK-DEFAULT',
      defaultOverride: '',
      user: levels.user ?? '',
      workspaceFile,
      root: sandbox.work,
      trusted: levels.trusted ?? true,
    });
    return combinedText(read);
  };
  const writer = new InstructionsWriter({
    path: join(storage, 'instructions', 'combined.md'),
    compute,
    log: quiet,
    failed: (detail) => {
      throw new Error(`the combined file could not be written: ${detail}`);
    },
    delayMs: 50,
  });
  const user = userContentOf(userContent);
  const read = await readUserConfig(
    { XDG_CONFIG_HOME: sandbox.config },
    sandbox.work,
    sandbox.home,
  );
  const written = await writer.writeNow();
  expect(written.ok).toBe(true);
  // The host's own decision (m1 of the #407 review): no copy of its logic here.
  const layer = startLayer(user, read, writer.path);
  const { built } = layer;
  const env: Record<string, string> =
    built.value === undefined ? {} : { OPENCODE_CONFIG_CONTENT: built.value };
  return { env, writer, built, read, layer };
}

/** Sets `extra` keys in the sandbox's user config (it keeps the mock provider and model). */
function userConfig(sandbox: Sandbox, extra: Record<string, unknown>): string {
  const path = join(sandbox.config, 'opencode', 'opencode.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...config, ...extra }, null, 2));
  return path;
}

/** The mock served `count` model requests, all of them complete. */
function servedByMock(mock: MockLlm, count: number): LoggedRequest[] {
  const turns = mock.turns();
  expect(turns.length).toBeGreaterThanOrEqual(count);
  for (const turn of turns) expect(turn.aborted).toBe(false);
  return turns;
}

async function start(binary: string, sandbox: Sandbox, env: Record<string, string>) {
  const instance = await startOpencode({ binary, sandbox, env });
  const stream = await instance.events();
  const id = (await createSession(instance, sandbox.work)).id as string;
  return { instance, stream, id };
}

/** `GET /api/config` as the host reads it after a start. */
async function effective(instance: Instance, sandbox: Sandbox, ours: string) {
  const query = `location[directory]=${encodeURIComponent(sandbox.work)}`;
  return effectiveConfig((await instance.api('GET', `/api/config?${query}`)).body, ours);
}

/** OpenCode's block of the combined file in the system prompt. */
const block = (path: string, text: string) => `Instructions from: ${path}\n${text}`;

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  it('SPEC-CFG-01 AC-1 (FR-CFG-09): the user config `instructions` and the client instructions both reach the model, ours last; the user config file is byte-identical afterwards; `GET /api/config` lists ours', async () => {
    const { mock, sandbox } = await prepare();
    const mine = join(sandbox.root, 'mine.md');
    writeFileSync(mine, 'MARK-MINE\n');
    const path = userConfig(sandbox, { instructions: [mine] });
    const bytes = readFileSync(path);
    const { env, writer } = await extensionLayer(sandbox, { user: 'MARK-USER-LEVEL' });
    const { instance, stream, id } = await start(binary, sandbox, env);
    await runTurn(instance, stream, id, 'HELLO');
    const [request] = servedByMock(mock, 1);
    const system = systemOf(request);
    expect(system).toContain(
      `${block(mine, 'MARK-MINE\n')}\n\n${block(writer.path, readFileSync(writer.path, 'utf8'))}`,
    );
    expect(system.indexOf('MARK-DEFAULT')).toBeLessThan(system.indexOf('MARK-USER-LEVEL'));
    // Nothing of ours in the user message.
    expect(textOf(request?.body.messages?.at(-1)?.content)).toBe('HELLO');
    expect(readFileSync(path).equals(bytes)).toBe(true);
    const found = await effective(instance, sandbox, writer.path);
    expect(found).toMatchObject({ ours: true, todo: true });
  });

  it("SPEC-CFG-01 (FR-CFG-09, F1): a user's OPENCODE_CONFIG_CONTENT (JSONC, its own `instructions`) is merged: both files reach the model; one that is no JSON object passes unchanged and the instance answers without ours", async () => {
    const { mock, sandbox } = await prepare();
    const mine = join(sandbox.root, 'mine-content.md');
    writeFileSync(mine, 'MARK-MINE-CONTENT\n');
    const jsonc = `{\n  // mine\n  "instructions": [${JSON.stringify(mine)}],\n}`;
    const merged = await extensionLayer(sandbox, {}, jsonc);
    expect(merged.built.problem).toBeUndefined();
    const first = await start(binary, sandbox, merged.env);
    await runTurn(first.instance, first.stream, first.id, 'HELLO');
    const system = systemOf(servedByMock(mock, 1)[0]);
    expect(system.indexOf('MARK-MINE-CONTENT')).toBeGreaterThan(-1);
    expect(system.indexOf('MARK-DEFAULT')).toBeGreaterThan(system.indexOf('MARK-MINE-CONTENT'));

    // A second instance in a sandbox of its own: two instances never share a database.
    const other = await prepare();
    const notObject = '["not", "an", "object"]';
    const invalid = await extensionLayer(other.sandbox, {}, notObject);
    expect(invalid.built).toMatchObject({ problem: 'userContentInvalid', value: undefined });
    // The host leaves the variable as it is: the user's value goes on unchanged.
    const second = await start(binary, other.sandbox, { OPENCODE_CONFIG_CONTENT: notObject });
    await runTurn(second.instance, second.stream, second.id, 'AGAIN');
    const [request] = servedByMock(other.mock, 1);
    expect(systemOf(request)).not.toContain('MARK-DEFAULT');
  });

  it('SPEC-CFG-01 AC-2: a user config with `experimental.todo: false` keeps it: no `todowrite` for the parent and its subagent, and ours sets no todo key', async () => {
    const { mock, sandbox } = await prepare({ config: { experimental: { todo: false } } });
    const { env, built, read, layer } = await extensionLayer(sandbox, {});
    expect(read.set?.value).toBe(false);
    expect(layer.todoOn).toBe(false);
    expect(built.todo).toBe(false);
    const { instance, stream, id } = await start(binary, sandbox, env);
    mock.script({
      kind: 'tools',
      when: both(fromUser('PARENT'), notAfterTool),
      calls: [subagentCall('KID')],
    });
    await runTurn(instance, stream, id, 'PARENT');
    await settle(instance);
    servedByMock(mock, 2);
    const children = childRequests(mock);
    expect(children).toHaveLength(1);
    const todo = (request: LoggedRequest | undefined) =>
      toolNames(request).filter((name) => name.includes('todo'));
    expect(todo(mock.turns()[0])).toEqual([]);
    expect(todo(children[0])).toEqual([]);
    expect((await effective(instance, sandbox, '')).todo).toBe(false);
  });

  it('SPEC-CFG-01 AC-3: no todo setting anywhere: parent and child sessions have `todowrite`', async () => {
    const { mock, sandbox } = await prepare();
    const { env, built, layer } = await extensionLayer(sandbox, {});
    expect(built.todo).toBe(true);
    expect(layer.todoOn).toBe(true);
    const { instance, stream, id } = await start(binary, sandbox, env);
    mock.script({
      kind: 'tools',
      when: both(fromUser('PARENT'), notAfterTool),
      calls: [subagentCall('KID')],
    });
    await runTurn(instance, stream, id, 'PARENT');
    await settle(instance);
    servedByMock(mock, 2);
    const children = childRequests(mock);
    expect(children).toHaveLength(1);
    expect(toolNames(mock.turns()[0])).toContain('todowrite');
    expect(toolNames(children[0])).toContain('todowrite');
  });

  it('SPEC-CFG-03 AC-3, FR-CFG-16: disabled levels and an untrusted project file do not reach the model', async () => {
    const { mock, sandbox } = await prepare();
    const { env } = await extensionLayer(sandbox, {
      enabled: { default: false, user: false },
      user: 'MARK-USER-OFF',
      workspace: 'MARK-WORKSPACE-ON',
      project: 'MARK-PROJECT-UNTRUSTED',
      trusted: false,
    });
    const { instance, stream, id } = await start(binary, sandbox, env);
    await runTurn(instance, stream, id, 'HELLO');
    const [request] = servedByMock(mock, 1);
    expect(request?.text).toContain('MARK-WORKSPACE-ON');
    for (const off of ['MARK-DEFAULT', 'MARK-USER-OFF', 'MARK-PROJECT-UNTRUSTED']) {
      expect(request?.text).not.toContain(off);
    }
  });

  it('SPEC-CFG-04 AC-1: all four levels reach the system prompt in the order default, user, workspace, project', async () => {
    const { mock, sandbox } = await prepare();
    const { env } = await extensionLayer(sandbox, {
      user: 'MARK-2-USER',
      workspace: 'MARK-3-WORKSPACE',
      project: 'MARK-4-PROJECT',
      shipped: 'MARK-1-DEFAULT',
    });
    const { instance, stream, id } = await start(binary, sandbox, env);
    await runTurn(instance, stream, id, 'HELLO');
    const system = systemOf(servedByMock(mock, 1)[0]);
    const at = ['MARK-1-DEFAULT', 'MARK-2-USER', 'MARK-3-WORKSPACE', 'MARK-4-PROJECT'].map(
      (marker) => system.indexOf(marker),
    );
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('SPEC-CFG-04 AC-2: a workspace level edited between two messages reaches the second without a restart; the history has the update as a `system` message the store draws as a notice', async () => {
    const { mock, sandbox } = await prepare();
    const { env, writer } = await extensionLayer(sandbox, { workspace: 'MARK-WS-1' });
    const { instance, stream, id } = await start(binary, sandbox, env);
    await runTurn(instance, stream, id, 'FIRST');
    expect(systemOf(servedByMock(mock, 1)[0])).toContain('MARK-WS-1');
    // The edit and its save: the writer's trigger, as the save of workspace.md fires it.
    writeFileSync(join(storageOf(sandbox), 'instructions', 'workspace.md'), 'MARK-WS-2');
    writer.trigger();
    // OpenCode's watcher sees the change a moment after the write: turns until it shows.
    const end = Date.now() + 10_000;
    let seen: LoggedRequest | undefined;
    for (let turn = 0; seen === undefined; turn += 1) {
      const before = mock.turns().length;
      await runTurn(instance, stream, id, `NEXT-${String(turn)}`);
      const request = mock.turns()[before];
      if (request?.text.includes('MARK-WS-2')) seen = request;
      else if (Date.now() > end) throw new Error('the edit did not reach the model');
      else await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const updates = eventsOf(stream, id).filter(
      (event) => event.type === 'session.instructions.updated' && event.data.text !== undefined,
    );
    expect(updates).toHaveLength(1);
    const notices = (await history(instance, id))
      .map((raw) => parseMessage(raw))
      .filter((message) => message !== undefined && isInstructionsNotice(message));
    expect(notices).toHaveLength(1);
  });

  it('SPEC-CFG-04 AC-3: a subagent model request contains the combined instructions', async () => {
    const { mock, sandbox } = await prepare();
    const { env } = await extensionLayer(sandbox, { project: 'MARK-PROJECT-FOR-KIDS' });
    const { instance, stream, id } = await start(binary, sandbox, env);
    mock.script({
      kind: 'tools',
      when: both(fromUser('PARENT'), notAfterTool),
      calls: [subagentCall('KID')],
    });
    await runTurn(instance, stream, id, 'PARENT');
    await settle(instance);
    servedByMock(mock, 2);
    const [child] = childRequests(mock);
    expect(systemOf(child)).toContain('MARK-PROJECT-FOR-KIDS');
    expect(systemOf(child)).toContain('MARK-DEFAULT');
  });
});
