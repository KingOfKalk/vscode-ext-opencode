// The VS Code side of the client instructions (SPEC-CFG-03, SPEC-CFG-04, FR-CFG-14, FR-CFG-16)
// with the stand-in `vscode`: what rewrites the combined file (a Git checkout of the project file,
// a save of the workspace level, a setting, trust), the project level only while trusted, and a
// too large file shown once. Logs hold no instruction text.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { SETTINGS } from '../../src/ids';
import { ClientInstructions, SHIPPED_DEFAULT } from '../../src/instructions/client';
import { MAX_LEVEL_BYTES, PROJECT_FILE } from '../../src/instructions/levels';
import { Logger } from '../../src/log/logger';
import { mock, Uri } from './vscode-mock';

let box: string;
let root: string;
let lines: string[];
let client: ClientInstructions | undefined;

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function create(): ClientInstructions {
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
    expect(mock.watchers.map((watcher) => watcher.glob)).toContain(`**/${PROJECT_FILE}`);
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

  it('F14: a project file above 1 MiB is left out, shown once, and again after it was small', async () => {
    write(join(root, PROJECT_FILE), 'x'.repeat(MAX_LEVEL_BYTES + 1));
    const one = create();
    await one.prepare(true);
    await one.writer.writeNow();
    const shown = () =>
      mock.notifications.filter(({ message }) =>
        message.includes('The project instructions are larger than 1 MB'),
      );
    expect(shown()).toHaveLength(1);
    expect(combined()).not.toContain('xxxx');
    write(join(root, PROJECT_FILE), 'small');
    await one.writer.writeNow();
    write(join(root, PROJECT_FILE), 'y'.repeat(MAX_LEVEL_BYTES + 1));
    await one.writer.writeNow();
    expect(shown()).toHaveLength(2);
  });

  it('without the shipped default (a broken install): the default level is empty, the rest stays', async () => {
    rmSync(join(box, 'extension'), { recursive: true });
    mock.settings.set(SETTINGS.instructionsUser, 'USER-TEXT');
    await create().prepare(true);
    expect(combined()).toBe('## VSCode client instructions: user\n\nUSER-TEXT\n');
  });
});
