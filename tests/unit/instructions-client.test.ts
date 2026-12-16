// The VS Code side of the client instructions (SPEC-CFG-03, SPEC-CFG-04, FR-CFG-14, FR-CFG-16)
// with the stand-in `vscode`: what rewrites the combined file (a Git checkout of the project file,
// a save of the workspace level, a setting, trust), the project level only while trusted, and a
// too large file shown once. Logs hold no instruction text.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { SETTINGS } from '../../src/ids';
import { ClientInstructions, SHIPPED_DEFAULT } from '../../src/instructions/client';
import { OPENCODE_MAX_BYTES } from '../../src/instructions/combined';
import { MAX_LEVEL_BYTES, PROJECT_FILE } from '../../src/instructions/levels';
import { Logger } from '../../src/log/logger';
import { mock, Uri } from './vscode-mock';

/** Paths whose `open` never answers (a stuck network drive). */
const hanging = vi.hoisted(() => new Set<string>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const open = (...args: Parameters<typeof actual.open>) =>
    hanging.has(String(args[0])) ? new Promise<never>(() => undefined) : actual.open(...args);
  return { ...actual, open };
});

let box: string;
let root: string;
let lines: string[];
let client: ClientInstructions | undefined;

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function create(extra: { prepareMs?: number; readTimeoutMs?: number } = {}): ClientInstructions {
  const logger = new Logger({
    trace: (m) => lines.push(m),
    debug: (m) => lines.push(m),
    info: (m) => lines.push(m),
    warn: (m) => lines.push(m),
    error: (m) => lines.push(m),
  });
  client = new ClientInstructions({
    context: {
      storageUri: Uri.file(join(box, 'storage')),
      globalStorageUri: Uri.file(join(box, 'global')),
      extensionUri: Uri.file(join(box, 'extension')),
    } as unknown as vscode.ExtensionContext,
    root: () => root,
    logger,
    delayMs: 10,
    ...extra,
  });
  return client;
}

const combined = () => readFileSync(join(box, 'storage', 'instructions', 'combined.md'), 'utf8');
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 20 });

beforeEach(() => {
  mock.reset();
  box = realpathSync(mkdtempSync(join(tmpdir(), 'client-instructions-')));
  root = join(box, 'repo');
  mkdirSync(root);
  write(join(box, 'extension', ...SHIPPED_DEFAULT), '<!-- cap:markdown --> SHIPPED\n');
  lines = [];
  hanging.clear();
});

afterEach(() => {
  client?.dispose();
  client = undefined;
  rmSync(box, { recursive: true, force: true });
});

describe('ClientInstructions', () => {
  it('prepare: the file before the spawn, with the shipped default; its path is the one passed to OpenCode', async () => {
    const path = await create().prepare(true);
    expect(path).toBe(join(box, 'storage', 'instructions', 'combined.md'));
    expect(combined()).toBe('## VSCode client instructions: default\n\nSHIPPED\n');
  });

  it('F15 (#392): the `cap:todo` statement only while the todo tool runs; a start with it off leaves it out', async () => {
    write(
      join(box, 'extension', ...SHIPPED_DEFAULT),
      '<!-- cap:markdown --> SHIPPED\n<!-- cap:todo --> TODO-STATEMENT\n',
    );
    const one = create();
    await one.prepare(true);
    expect(combined()).toBe('## VSCode client instructions: default\n\nSHIPPED\nTODO-STATEMENT\n');
    await one.prepare(false);
    expect(combined()).toBe('## VSCode client instructions: default\n\nSHIPPED\n');
    await one.prepare(true);
    expect(combined()).toContain('TODO-STATEMENT');
    expect(lines.join('\n')).not.toContain('TODO-STATEMENT');
  });

  it('a window without a folder writes no-workspace-combined.md in the global storage', async () => {
    const logger = new Logger({
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    });
    client = new ClientInstructions({
      context: {
        storageUri: undefined,
        globalStorageUri: Uri.file(join(box, 'global')),
        extensionUri: Uri.file(join(box, 'extension')),
      } as unknown as vscode.ExtensionContext,
      root: () => undefined,
      logger,
    });
    expect(await client.prepare(true)).toBe(
      join(box, 'global', 'instructions', 'no-workspace-combined.md'),
    );
  });

  it('FR-CFG-14: a Git checkout that changes the project file rewrites the combined file', async () => {
    const one = create();
    await one.prepare(true);
    // m5: VS Code globs use `/` on every platform; the `.opencode` folders are watched too.
    expect(mock.watchers.map((watcher) => watcher.glob)).toEqual([
      '**/.opencode/vscode-instructions.md',
      '**/.opencode',
    ]);
    write(join(root, PROJECT_FILE), 'FROM-THE-BRANCH');
    for (const watcher of mock.watchers) watcher.changed.fire(Uri.file(join(root, PROJECT_FILE)));
    await until(() => expect(combined()).toContain('FROM-THE-BRANCH'));
    // A checkout that deletes it: the level is left out again.
    rmSync(join(root, PROJECT_FILE));
    for (const watcher of mock.watchers) watcher.deleted.fire(Uri.file(join(root, PROJECT_FILE)));
    await until(() => expect(combined()).not.toContain('FROM-THE-BRANCH'));
  });

  it('a save of workspace.md and a change of a setting rewrite it; the user level comes from its setting', async () => {
    const one = create();
    await one.prepare(true);
    const workspace = join(box, 'storage', 'instructions', 'workspace.md');
    write(workspace, 'WORKSPACE-TEXT');
    mock.documentSaved.fire({ uri: Uri.file(workspace) });
    await until(() => expect(combined()).toContain('WORKSPACE-TEXT'));
    mock.settings.set(SETTINGS.instructionsUser, 'USER-TEXT');
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await until(() => expect(combined()).toContain('USER-TEXT'));
    mock.settings.set(SETTINGS.instructionsDefaultEnabled, false);
    mock.changeConfiguration(SETTINGS.instructionsDefaultEnabled);
    await until(() => expect(combined()).not.toContain('SHIPPED'));
    // Logs name the levels and their states, never a text.
    const log = lines.join('\n');
    for (const text of ['WORKSPACE-TEXT', 'USER-TEXT', 'SHIPPED']) expect(log).not.toContain(text);
  });

  it('FR-CFG-16: untrusted, the project file is left out; trust granted, it comes in', async () => {
    write(join(root, PROJECT_FILE), 'PROJECT-TEXT');
    mock.trusted = false;
    const one = create();
    await one.prepare(true);
    expect(combined()).not.toContain('PROJECT-TEXT');
    mock.grantTrust();
    await until(() => expect(combined()).toContain('PROJECT-TEXT'));
  });

  it('F14: a project file above 128 KiB is left out, shown once, and again after it was small', async () => {
    write(join(root, PROJECT_FILE), 'x'.repeat(MAX_LEVEL_BYTES + 1));
    const one = create();
    await one.prepare(true);
    await one.writer.writeNow();
    const shown = () =>
      mock.notifications.filter(({ message }) =>
        message.includes('The project instructions are larger than 128 KB'),
      );
    expect(shown()).toHaveLength(1);
    expect(combined()).not.toContain('xxxx');
    write(join(root, PROJECT_FILE), 'small');
    await one.writer.writeNow();
    write(join(root, PROJECT_FILE), 'y'.repeat(MAX_LEVEL_BYTES + 1));
    await one.writer.writeNow();
    expect(shown()).toHaveLength(2);
  });

  it('F14 (#427): a user setting above 128 KiB in UTF-8 bytes (one saved by an older version) is left out, shown once; exactly 128 KiB is taken', async () => {
    // 65,537 characters of two bytes each: fewer characters than the limit, more bytes.
    mock.settings.set(SETTINGS.instructionsUser, 'ä'.repeat(MAX_LEVEL_BYTES / 2 + 1));
    const one = create();
    await one.prepare(true);
    await one.writer.writeNow();
    const shown = () =>
      mock.notifications.filter(({ message }) =>
        message.includes('The user instructions are larger than 128 KB'),
      );
    expect(shown()).toHaveLength(1);
    expect(combined()).not.toContain('ää');
    mock.settings.set(SETTINGS.instructionsUser, 'ä'.repeat(MAX_LEVEL_BYTES / 2));
    await one.writer.writeNow();
    expect(combined()).toContain('ä'.repeat(MAX_LEVEL_BYTES / 2));
    expect(shown()).toHaveLength(1);
  });

  it('#427: levels that together pass 512 KiB are left out, the project level first, shown once until they fit again', async () => {
    const level = `${'y'.repeat(MAX_LEVEL_BYTES - 1)}\n`;
    mock.settings.set(SETTINGS.instructionsDefaultOverride, level);
    mock.settings.set(SETTINGS.instructionsUser, level);
    write(join(box, 'storage', 'instructions', 'workspace.md'), level);
    write(join(root, PROJECT_FILE), level.replaceAll('y', 'p'));
    const one = create();
    await one.prepare(true);
    await one.writer.writeNow();
    const shown = () =>
      mock.notifications.filter(({ message }) =>
        message.includes('The client instructions are larger than 512 KB together'),
      );
    expect(shown()).toHaveLength(1);
    expect(Buffer.byteLength(combined())).toBeLessThanOrEqual(OPENCODE_MAX_BYTES);
    expect(combined()).not.toContain('pppp');
    expect((await one.snapshot()).states).toEqual({
      default: 'enabled',
      user: 'enabled',
      workspace: 'enabled',
      project: 'over-limit',
    });
    // Fits again: nothing is shown; too much once more: shown again.
    write(join(root, PROJECT_FILE), 'small');
    await one.writer.writeNow();
    expect(combined()).toContain('small');
    write(join(root, PROJECT_FILE), level);
    await one.writer.writeNow();
    expect(shown()).toHaveLength(2);
  });

  it('without the shipped default (a broken install): the default level is empty, the rest stays', async () => {
    rmSync(join(box, 'extension'), { recursive: true });
    mock.settings.set(SETTINGS.instructionsUser, 'USER-TEXT');
    await create().prepare(true);
    expect(combined()).toBe('## VSCode client instructions: user\n\nUSER-TEXT\n');
  });

  it('m5 (#407 review): a deleted or moved `.opencode` folder (no event for its file) rewrites it', async () => {
    write(join(root, PROJECT_FILE), 'PROJECT-TEXT');
    await create().prepare(true);
    expect(combined()).toContain('PROJECT-TEXT');
    const folders = mock.watchers.find((watcher) => watcher.glob === '**/.opencode');
    rmSync(join(root, '.opencode'), { recursive: true });
    folders?.deleted.fire(Uri.file(join(root, '.opencode')));
    await until(() => expect(combined()).not.toContain('PROJECT-TEXT'));
    write(join(box, 'moved', '.opencode', 'vscode-instructions.md'), 'MOVED-IN');
    renameSync(join(box, 'moved', '.opencode'), join(root, '.opencode'));
    folders?.created.fire(Uri.file(join(root, '.opencode')));
    await until(() => expect(combined()).toContain('MOVED-IN'));
  });

  describe('M1 (#407 review): nothing holds a start', () => {
    const slowShown = () =>
      mock.notifications.filter(({ message }) =>
        message.includes('The project instructions could not be read in time'),
      );

    it('a project file whose read hangs: the start goes on without that level, warned once', async () => {
      write(join(root, PROJECT_FILE), 'PROJECT-TEXT');
      mock.settings.set(SETTINGS.instructionsUser, 'USER-TEXT');
      hanging.add(join(root, PROJECT_FILE));
      const one = create({ readTimeoutMs: 50 });
      const started = Date.now();
      expect(await one.prepare(true)).toBe(one.path);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(combined()).toContain('USER-TEXT');
      expect(combined()).not.toContain('PROJECT-TEXT');
      expect(lines.join('\n')).toContain('The project instructions are left out: timed out');
      await one.prepare(true);
      expect(slowShown()).toHaveLength(1);
      // Read again: in; hanging again: shown again.
      hanging.clear();
      await one.prepare(true);
      expect(combined()).toContain('PROJECT-TEXT');
      hanging.add(join(root, PROJECT_FILE));
      await one.prepare(true);
      expect(slowShown()).toHaveLength(2);
    });

    it('a write that takes longer than the start waits: the start goes on without the file, warned once', async () => {
      write(join(root, PROJECT_FILE), 'PROJECT-TEXT');
      hanging.add(join(root, PROJECT_FILE));
      const one = create({ prepareMs: 50, readTimeoutMs: 300 });
      expect(await one.prepare(true)).toBeUndefined();
      expect(await one.prepare(true)).toBeUndefined();
      const shown = mock.notifications.filter(
        ({ message }) => message === 'Client instructions could not be written: timed out',
      );
      expect(shown).toHaveLength(1);
      expect(lines.join('\n')).toContain(
        'Client instructions not written in time; starting without them',
      );
      // The write still ends, without the level that hung.
      await until(() => expect(combined()).toContain('SHIPPED'));
    });

    it('an aborted start stops waiting at once, with no warning', async () => {
      write(join(root, PROJECT_FILE), 'PROJECT-TEXT');
      hanging.add(join(root, PROJECT_FILE));
      const one = create({ readTimeoutMs: 300 });
      const abort = new AbortController();
      const pending = one.prepare(true, abort.signal);
      setTimeout(() => abort.abort(), 20);
      expect(await pending).toBeUndefined();
      abort.abort();
      expect(await one.prepare(true, abort.signal)).toBeUndefined();
      expect(
        mock.notifications.filter(({ message }) => message.startsWith('Client instructions')),
      ).toEqual([]);
      await until(() => expect(combined()).toContain('SHIPPED'));
    });
  });
});
