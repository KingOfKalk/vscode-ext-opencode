// SPEC-CFG-01, SPEC-CFG-04 (F1, F6 of #19): the extension's config layer as the host passes it to
// OpenCode (the fake records its environment): the combined file written before the spawn, the
// todo tool on unless a layer of the user sets it, a user's `OPENCODE_CONFIG_CONTENT` added to and
// never replaced, and one that is not a JSON object passed on unchanged with a warning.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { SETTINGS } from '../../src/ids';
import { InstanceHost } from '../../src/instance/host';
import { ClientInstructions } from '../../src/instructions/client';
import { mock, Uri } from './vscode-mock';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-opencode.mjs');

let root: string;
let record: string;
let host: InstanceHost | undefined;

function memento(): vscode.Memento {
  const state = new Map<string, unknown>();
  return {
    keys: () => [...state.keys()],
    get: <T>(key: string, defaultValue?: T) =>
      state.has(key) ? (state.get(key) as T) : defaultValue,
    update: (key: string, value: unknown) => {
      state.set(key, value);
      return Promise.resolve();
    },
  };
}

/** The storage path has a space and non-ASCII letters, as on many machines. */
const storage = () => join(root, 'Workspace Störage');

function context(): vscode.ExtensionContext {
  return {
    storageUri: Uri.file(storage()),
    globalStorageUri: Uri.file(join(root, 'global')),
    extensionUri: Uri.file(join(root, 'extension')),
    globalState: memento(),
    workspaceState: memento(),
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
}

async function until(what: string, condition: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`not within ${String(ms)} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Starts the host's instance and resolves the environment the fake got. */
async function start(): Promise<Record<string, string>> {
  host = new InstanceHost(context());
  const instance = await host.ensureInstance();
  if (!instance) throw new Error('no instance');
  const read = () =>
    existsSync(record)
      ? (JSON.parse(readFileSync(record, 'utf8')) as {
          args: string[];
          env: Record<string, string>;
        })
      : undefined;
  await until('the fake ran serve', () => read()?.args[0] === 'serve');
  return read()?.env ?? {};
}

const content = (env: Record<string, string>) =>
  env.OPENCODE_CONFIG_CONTENT === undefined
    ? undefined
    : (JSON.parse(env.OPENCODE_CONFIG_CONTENT) as Record<string, unknown>);

const combined = () => join(storage(), 'instructions', 'combined.md');

const everything = () =>
  [
    ...[...mock.channels.values()].flatMap((channel) => channel.lines),
    ...mock.notifications.map((notification) => notification.message),
  ].join('\n');

beforeEach(() => {
  mock.reset();
  root = mkdtempSync(join(tmpdir(), 'opencode-config-'));
  record = join(root, 'record.json');
  mock.settings.set(SETTINGS.binaryPath, FAKE);
  const shipped = join(root, 'extension', 'dist', 'instructions');
  mkdirSync(shipped, { recursive: true });
  writeFileSync(join(shipped, 'default.md'), '<!-- cap:markdown --> SHIPPED-DEFAULT\n');
  // No config file of the machine running the tests may count.
  const home = join(root, 'config-home');
  mkdirSync(home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.stubEnv('OPENCODE_CONFIG_DIR', join(home, 'opencode'));
  vi.stubEnv('OPENCODE_CONFIG', '');
  vi.stubEnv('OPENCODE_CONFIG_CONTENT', '');
  vi.stubEnv('FAKE_RECORD', record);
});

afterEach(async () => {
  await host?.dispose();
  host = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('the config layer of a start (SPEC-CFG-01)', () => {
  it('nothing set: the combined file under a storage path with a space and umlaut, and the todo tool on', async () => {
    const env = await start();
    expect(content(env)).toEqual({ instructions: [combined()], experimental: { todo: true } });
    expect(readFileSync(combined(), 'utf8')).toBe(
      '## VSCode client instructions: default\n\nSHIPPED-DEFAULT\n',
    );
    // FR-CFG-08: the extension never sets OPENCODE_FLAGS for the todo tool.
    expect(env.OPENCODE_FLAGS).toBeUndefined();
  });

  it('every level off: the file holds one comment line, and is still passed', async () => {
    for (const level of ['Default', 'User', 'Workspace', 'Project'] as const) {
      mock.settings.set(SETTINGS[`instructions${level}Enabled`], false);
    }
    const env = await start();
    expect(content(env)?.instructions).toEqual([combined()]);
    expect(readFileSync(combined(), 'utf8')).toBe(
      '<!-- No VSCode client instructions are enabled. -->\n',
    );
  });

  it('AC-2: a config file that sets the todo tool off keeps it off; ours sets no todo key', async () => {
    const global = join(root, 'config-home', 'opencode');
    mkdirSync(global, { recursive: true });
    writeFileSync(
      join(global, 'opencode.jsonc'),
      '{ // mine\n "experimental": { "todo": false } }',
    );
    const env = await start();
    expect(content(env)).toEqual({ instructions: [combined()] });
    expect(mock.text('OpenCode')).toContain(
      `todo tool as ${join(global, 'opencode.jsonc')} sets it (false)`,
    );
  });

  it('m3 (#407 review): a config file that cannot be parsed is unknown: no todo key, logged as not read', async () => {
    const global = join(root, 'config-home', 'opencode');
    mkdirSync(global, { recursive: true });
    const file = join(global, 'opencode.json');
    writeFileSync(file, '{ "experimental": { "todo": false }');
    const prepare = vi.spyOn(ClientInstructions.prototype, 'prepare');
    const env = await start();
    expect(content(env)).toEqual({ instructions: [combined()] });
    const log = mock.text('OpenCode');
    expect(log).toContain(
      `OpenCode config file not read: ${file} (not a JSON object this extension can read)`,
    );
    expect(log).toContain(`todo tool left to OpenCode: ${file} could not be read`);
    // The combined file is written without the todo statements: the tool may be off (F15).
    expect(prepare).toHaveBeenCalledWith(false, expect.anything());
  });

  it('m1 (#407 review): a user `experimental` that is no object: no todo key, and no todo statements', async () => {
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '{"experimental": true}');
    const prepare = vi.spyOn(ClientInstructions.prototype, 'prepare');
    const env = await start();
    expect(content(env)).toEqual({ experimental: true, instructions: [combined()] });
    expect(prepare).toHaveBeenCalledWith(false, expect.anything());
    expect(mock.text('OpenCode')).toContain('todo tool off');
  });

  it('no layer sets the key: the file is written with the todo statements (F15)', async () => {
    const prepare = vi.spyOn(ClientInstructions.prototype, 'prepare');
    await start();
    expect(prepare).toHaveBeenCalledWith(true, expect.anything());
  });

  it.skipIf(process.platform === 'win32')(
    'M1 (#407 review): a FIFO in place of a config file does not hold the start; it is unknown',
    async () => {
      const global = join(root, 'config-home', 'opencode');
      mkdirSync(global, { recursive: true });
      const fifo = join(global, 'opencode.json');
      execFileSync('mkfifo', [fifo]);
      const env = await start();
      expect(content(env)).toEqual({ instructions: [combined()] });
      expect(mock.text('OpenCode')).toContain(
        `OpenCode config file not read: ${fifo} (not a regular file)`,
      );
    },
  );

  it("FR-CFG-09: a user's OPENCODE_CONFIG_CONTENT keeps its keys and instructions; ours are added", async () => {
    vi.stubEnv(
      'OPENCODE_CONFIG_CONTENT',
      '{ "model": "mock/mock-model", "instructions": ["MINE.md"], /* a comment */ }',
    );
    const env = await start();
    expect(content(env)).toEqual({
      model: 'mock/mock-model',
      instructions: ['MINE.md', combined()],
      experimental: { todo: true },
    });
  });

  it('F1: an OPENCODE_CONFIG_CONTENT that is not a JSON object passes unchanged, with one warning', async () => {
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '["not", "an", "object"]');
    const env = await start();
    expect(env.OPENCODE_CONFIG_CONTENT).toBe('["not", "an", "object"]');
    await until('the warning', () =>
      mock.notifications.some(({ message }) => message.includes('is not a JSON object')),
    );
    expect(mock.notifications.filter(({ kind }) => kind === 'warning')).toHaveLength(1);
  });

  it('never logs the text of an instruction level', async () => {
    mock.logLevel = 1;
    mock.settings.set(SETTINGS.instructionsUser, 'USER-SECRET-TEXT');
    await start();
    expect(readFileSync(combined(), 'utf8')).toContain('USER-SECRET-TEXT');
    expect(everything()).not.toContain('USER-SECRET-TEXT');
    expect(everything()).not.toContain('SHIPPED-DEFAULT');
  });

  it('a combined file that cannot be written: the instance starts without it, with one warning', async () => {
    // A file where the folder must be.
    mkdirSync(storage(), { recursive: true });
    writeFileSync(join(storage(), 'instructions'), '');
    const env = await start();
    expect(content(env)).toEqual({ experimental: { todo: true } });
    await until('the warning', () =>
      mock.notifications.some(({ message }) =>
        message.startsWith('Client instructions could not be written: '),
      ),
    );
  });
});
