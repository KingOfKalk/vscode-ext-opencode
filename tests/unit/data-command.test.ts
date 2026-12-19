// "Delete Data of This Workspace..." (#430, SPEC-INST-14) with the VS Code stand-in and real
// folders: the modal names what goes and what stays, Cancel deletes nothing, the instance is
// stopped before the first file goes, a stop that does not end deletes nothing, and a delete that
// fails says what is still there. Logs name paths and counts, never file contents.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DataCommandDeps, deleteDataCommand } from '../../src/instance/dataCommand';
import type { DeleteFs } from '../../src/instance/dataDelete';
import { mock } from './vscode-mock';

let base: string;
let storage: string;
let global: string;
let workspace: string;
let lines: string[];
let shownLog: number;
/** What happened, in order: the stop and each removal. */
let events: string[];

beforeEach(() => {
  mock.reset();
  base = realpathSync(mkdtempSync(join(tmpdir(), 'opencode-data-command-')));
  storage = join(base, 'workspaceStorage', 'hash', 'kingofkalk.vscode-ext-opencode');
  global = join(base, 'globalStorage', 'kingofkalk.vscode-ext-opencode');
  workspace = join(base, 'Mein Projekt ✓');
  for (const [root, db] of [
    [storage, 'opencode.db'],
    [global, 'no-workspace.db'],
  ] as const) {
    mkdirSync(join(root, 'opencode'), { recursive: true });
    mkdirSync(join(root, 'instructions'), { recursive: true });
    writeFileSync(join(root, 'opencode', db), 'SQLite sk-SECRET-KEY prompt text');
    writeFileSync(join(root, 'instructions', 'combined.md'), 'combined');
  }
  writeFileSync(join(storage, 'instructions', 'workspace.md'), 'workspace level');
  mkdirSync(join(workspace, '.opencode'), { recursive: true });
  writeFileSync(join(workspace, '.opencode', 'vscode-instructions.md'), 'project level');
  writeFileSync(join(workspace, 'opencode.json'), '{}');
  lines = [];
  shownLog = 0;
  events = [];
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** The removals as events, on the real file system. */
function recordingFs(fail?: (path: string) => string | undefined): DeleteFs {
  const removal = (kind: string, run: (path: string) => Promise<void>) => (path: string) => {
    const code = fail?.(path);
    if (code !== undefined) {
      return Promise.reject(Object.assign(new Error(code), { code }));
    }
    events.push(`${kind} ${path}`);
    return run(path);
  };
  return {
    realpath: (path) => realpath(path),
    lstat: (path) => lstat(path),
    readdir: (path) => readdir(path),
    unlink: removal('unlink', unlink),
    rmdir: removal('rmdir', rmdir),
  };
}

/** A manager whose stop is recorded; `stuck` never ends the stop. */
function fakeManager(stuck = false): DataCommandDeps['manager'] {
  return {
    whileStopped: vi.fn(async (work: () => Promise<unknown>) => {
      events.push('stop');
      if (stuck) return { ran: false as const, reason: 'stopTimeout' as const };
      const value = await work();
      events.push('released');
      return { ran: true as const, value };
    }) as DataCommandDeps['manager']['whileStopped'],
  };
}

function deps(overrides: Partial<DataCommandDeps> = {}): DataCommandDeps {
  return {
    storage: { scheme: 'file', fsPath: storage },
    globalStorage: { scheme: 'file', fsPath: global },
    folders: () => [workspace],
    manager: fakeManager(),
    workingSessions: () => 0,
    logger: {
      info: (message) => lines.push(`info ${message}`),
      warn: (message) => lines.push(`warn ${message}`),
      error: (message) => lines.push(`error ${message}`),
    },
    showLog: () => shownLog++,
    language: () => 'en',
    deleteOptions: { fs: recordingFs() },
    ...overrides,
  };
}

/** The user answers the modal with `button`, and the error message with `then`. */
function answer(button: string | undefined, then?: string): void {
  mock.answer = (message, items) => {
    if (message.endsWith('?')) return button;
    return then !== undefined && items.includes(then) ? then : undefined;
  };
}

const modal = () => mock.notifications[0];
const last = () => mock.notifications.at(-1);
/** Lets the `then` of a message without await run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const DELETE = 'Delete';
const ALSO = 'Also Delete Data of Windows Without a Folder';

const WORKSPACE_DETAIL = [
  'This deletes the OpenCode database of this workspace, with its sessions and the provider logins stored in it (API keys, OAuth tokens), and the client instructions of this workspace with the combined client instructions file.',
  'The OpenCode server of this window is stopped first. The next time it is needed, it starts with an empty database.',
  'Not deleted: your settings (they hold the user client instructions and your version of the default client instructions), the project file .opencode/vscode-instructions.md, and the data of other workspaces.',
  `"${ALSO}" also deletes the OpenCode database and the combined client instructions file that all windows without a folder share. Close those windows first.`,
];

describe('opencode.data.delete: the modal (#430)', () => {
  it('names what goes and what stays, with the second choice explained; Cancel deletes nothing and stops nothing', async () => {
    answer(undefined);
    const options = deps();
    await deleteDataCommand(options);
    expect(modal()).toEqual({
      kind: 'warning',
      message: 'Delete the OpenCode data of this workspace?',
      items: [{ modal: true, detail: WORKSPACE_DETAIL.join('\n\n') }, DELETE, ALSO],
    });
    expect(mock.notifications).toHaveLength(1);
    expect(options.manager.whileStopped).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(readdirSync(storage).sort()).toEqual(['instructions', 'opencode']);
  });

  it.each([
    [1, '1 session is working: its work is cancelled.'],
    [3, '3 sessions are working: their work is cancelled.'],
    [1000, '1000 sessions are working: their work is cancelled.'],
  ])('with %i working sessions it says that their work is cancelled', async (count, text) => {
    answer(undefined);
    await deleteDataCommand(deps({ workingSessions: () => count }));
    const detail = (modal()?.items[0] as unknown as { detail: string }).detail.split('\n\n');
    expect(detail).toEqual([...WORKSPACE_DETAIL.slice(0, 2), text, ...WORKSPACE_DETAIL.slice(2)]);
  });

  it('a window without a folder: one choice, the shared database of windows without a folder', async () => {
    answer(undefined);
    await deleteDataCommand(deps({ storage: undefined }));
    expect(modal()).toEqual({
      kind: 'warning',
      message: 'Delete the OpenCode data of windows without a folder?',
      items: [
        {
          modal: true,
          detail: [
            'This deletes the OpenCode database that all windows without a folder share, with its sessions and the provider logins stored in it (API keys, OAuth tokens), and their combined client instructions file. Close the other windows without a folder first: their OpenCode server uses this database.',
            'The OpenCode server of this window is stopped first. The next time it is needed, it starts with an empty database.',
            'Not deleted: your settings, and the data of workspaces.',
          ].join('\n\n'),
        },
        DELETE,
      ],
    });
  });
});

describe('opencode.data.delete: the delete (#430)', () => {
  it('Delete: the instance stops first, then only the folders of this workspace go; the project file, the workspace and the global storage stay', async () => {
    answer(DELETE);
    const options = deps();
    await deleteDataCommand(options);
    expect(events[0]).toBe('stop');
    expect(events.at(-1)).toBe('released');
    expect(events.filter((event) => event.startsWith('rmdir'))).toEqual([
      `rmdir ${join(storage, 'opencode')}`,
      `rmdir ${join(storage, 'instructions')}`,
    ]);
    expect(readdirSync(storage)).toEqual([]);
    expect(readdirSync(global).sort()).toEqual(['instructions', 'opencode']);
    expect(readFileSync(join(workspace, '.opencode', 'vscode-instructions.md'), 'utf8')).toBe(
      'project level',
    );
    expect(existsSync(join(workspace, 'opencode.json'))).toBe(true);
    expect(mock.progress).toHaveLength(1);
    expect(mock.progress[0]?.options).toMatchObject({ title: 'Deleting OpenCode data...' });
    expect(last()).toEqual({
      kind: 'info',
      message: 'Deleted the OpenCode data of this workspace.',
      items: [],
    });
    expect(lines).toEqual([
      'info Deleting OpenCode data: workspace (2 folders); stopping OpenCode first',
      `info Deleted ${join(storage, 'opencode')} (2 entries)`,
      `info Deleted ${join(storage, 'instructions')} (3 entries)`,
    ]);
  });

  it('the second choice: the folders of the windows without a folder go too', async () => {
    answer(ALSO);
    await deleteDataCommand(deps());
    expect(readdirSync(storage)).toEqual([]);
    expect(readdirSync(global)).toEqual([]);
    expect(existsSync(global)).toBe(true);
    expect(last()?.message).toBe(
      'Deleted the OpenCode data of this workspace and of windows without a folder.',
    );
  });

  it('a window without a folder: the global folders go', async () => {
    answer(DELETE);
    await deleteDataCommand(deps({ storage: undefined }));
    expect(readdirSync(global)).toEqual([]);
    expect(readdirSync(storage).sort()).toEqual(['instructions', 'opencode']);
    expect(last()?.message).toBe('Deleted the OpenCode data of windows without a folder.');
  });

  it('nothing there (a workspace that never started OpenCode): says so', async () => {
    rmSync(storage, { recursive: true });
    answer(DELETE);
    await deleteDataCommand(deps());
    expect(last()).toEqual({
      kind: 'info',
      message: 'There was no OpenCode data to delete.',
      items: [],
    });
  });

  it('the instance does not stop in time: nothing is deleted, an error says so, Show log opens the log', async () => {
    answer(DELETE, 'Show log');
    await deleteDataCommand(deps({ manager: fakeManager(true) }));
    expect(events).toEqual(['stop']);
    expect(readdirSync(storage).sort()).toEqual(['instructions', 'opencode']);
    expect(last()).toEqual({
      kind: 'error',
      message: 'The OpenCode server did not stop within 15 s. Nothing was deleted.',
      items: ['Show log'],
    });
    expect(shownLog).toBe(1);
    expect(lines.at(-1)).toBe(
      'error Deleting OpenCode data: nothing deleted, OpenCode did not stop within 15 s',
    );
  });

  it('a delete that fails: an error names what was deleted, what was partly deleted and what was not; never a success', async () => {
    answer(ALSO, 'Show log');
    const fs = recordingFs((path) =>
      path.endsWith('opencode.db')
        ? 'EBUSY'
        : path.endsWith('no-workspace.db')
          ? 'EACCES'
          : undefined,
    );
    await deleteDataCommand(deps({ deleteOptions: { fs, platform: 'linux' } }));
    await settle();
    expect(mock.notifications.filter(({ kind }) => kind === 'info')).toEqual([]);
    expect(last()).toEqual({
      kind: 'error',
      message:
        'Not all OpenCode data was deleted. Deleted: the client instructions of this workspace, the client instructions of windows without a folder. Not deleted: the database of this workspace, the database of windows without a folder. The log names what is left.',
      items: ['Show log'],
    });
    expect(shownLog).toBe(1);
    expect(lines).toContain(
      `error Could not delete all of ${join(storage, 'opencode')} (EBUSY): 0 entries removed, 2 left: ${join('opencode', 'opencode.db')}, opencode`,
    );
  });

  it('partly deleted: named as such', async () => {
    writeFileSync(join(storage, 'opencode', 'opencode.db-wal'), 'wal');
    answer(DELETE);
    const fs = recordingFs((path) => (path.endsWith('opencode.db') ? 'EACCES' : undefined));
    await deleteDataCommand(deps({ deleteOptions: { fs } }));
    await settle();
    expect(last()?.message).toBe(
      'Not all OpenCode data was deleted. Deleted: the client instructions of this workspace. Not deleted: the database of this workspace (partly deleted). The log names what is left.',
    );
  });

  it('a target that holds a kept folder (the home folder, the OpenCode config folder): refused, logged, reported as not deleted', async () => {
    answer(DELETE);
    const config = join(storage, 'opencode', 'home', '.config', 'opencode');
    mkdirSync(config, { recursive: true });
    await deleteDataCommand(deps({ keep: () => [base, config] }));
    await settle();
    expect(existsSync(join(storage, 'opencode', 'opencode.db'))).toBe(true);
    expect(lines).toContain(
      `warn Did not delete ${join(storage, 'opencode')}: it is or holds the home folder or the OpenCode config folder`,
    );
    expect(last()?.message).toBe(
      'Not all OpenCode data was deleted. Deleted: the client instructions of this workspace. Not deleted: the database of this workspace. The log names what is left.',
    );
  });

  it('nothing deleted at all: "Deleted: nothing"', async () => {
    answer(DELETE);
    const fs = recordingFs(() => 'EACCES');
    await deleteDataCommand(deps({ deleteOptions: { fs } }));
    await settle();
    expect(last()?.message).toBe(
      'Not all OpenCode data was deleted. Deleted: nothing. Not deleted: the database of this workspace, the client instructions of this workspace. The log names what is left.',
    );
  });

  it('a storage that is not on a local file system: nothing is asked or deleted', async () => {
    await deleteDataCommand(deps({ globalStorage: { scheme: 'vscode-userdata', fsPath: global } }));
    expect(mock.notifications).toEqual([
      {
        kind: 'error',
        message:
          'The storage of the extension is not on a local file system here: nothing was deleted.',
        items: [],
      },
    ]);
    expect(events).toEqual([]);
  });

  it('logs paths and counts, never what the files hold', async () => {
    answer(ALSO);
    await deleteDataCommand(deps());
    expect(lines.join('\n')).not.toMatch(/SECRET|prompt text|workspace level|combined$/m);
  });
});
