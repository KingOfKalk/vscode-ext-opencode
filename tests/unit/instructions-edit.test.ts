// Editing the client instruction levels (SPEC-CFG-03, FR-CFG-07, FR-CFG-08, FR-CFG-16; #393,
// decision 4a of #19) with real files in a temporary folder and the stand-in `vscode`: the Quick
// Pick of the levels, the editors (virtual files of the settings, the workspace and project files),
// On/Off, Reset, "A newer default is available", the project file's guards (a symbolic link, a
// swap after the confirmation, untrusted, no folder) and an extension update.
// 0, 1, n and very large: empty, 1-line, many-line and 128 KiB levels; a 2,000-character first line;
// 32 KiB, the token warning; no folder, one folder, two folders (the first is the session root).
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { COMMANDS, SETTINGS } from '../../src/ids';
import { TODO_CAPABILITY } from '../../src/instructions/capabilities';
import { ClientInstructions, SHIPPED_DEFAULT } from '../../src/instructions/client';
import {
  InstructionCommands,
  type LevelItem,
  type Settings,
  type SettingTarget,
} from '../../src/instructions/commands';
import {
  createProjectFile,
  enableValue,
  firstLine,
  guardProject,
  isLevel,
  levelViews,
  lineCount,
  LONG_LEVEL_BYTES,
  newerDefault,
  PROJECT_HEADER,
  sha256,
} from '../../src/instructions/edit';
import { MAX_LEVEL_BYTES, PROJECT_FILE } from '../../src/instructions/levels';
import { SETTING_SCHEME, settingUri, type SettingFiles } from '../../src/instructions/settingFiles';
import { Logger } from '../../src/log/logger';
import { CodeLens, FileSystemError, mock, Uri } from './vscode-mock';

const WINDOWS = process.platform === 'win32';

/** Runs before the `open` of a path, once: a swap between the last check and the open. */
const beforeOpen = vi.hoisted(() => ({ hook: undefined as ((path: string) => void) | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const open = (...args: Parameters<typeof actual.open>) => {
    const hook = beforeOpen.hook;
    if (hook && typeof args[0] === 'string' && args[0].endsWith('vscode-instructions.md')) {
      beforeOpen.hook = undefined;
      hook(args[0]);
    }
    return actual.open(...args);
  };
  return { ...actual, open };
});

let box: string;
let root: string;
let storage: string;
let rootNow: string | undefined;
let storageNow: string | undefined;
let lines: string[];
let opened: string[];
let writes: [string, unknown][];
let flagWrites: { key: string; value: boolean | undefined; target: SettingTarget }[];
/** The enable settings in the user settings, for `below` of the workspace layer. */
let globalFlags: Map<string, boolean>;
let folders: { name: string; fsPath: string }[];
let client: ClientInstructions | undefined;
let registered: vscode.Disposable[] = [];

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const settings: Settings = {
  text: (key) => {
    const value = mock.settings.get(key);
    return typeof value === 'string' ? value : '';
  },
  write: (key, value) => {
    writes.push([key, value]);
    if (value === undefined) mock.settings.delete(key);
    else mock.settings.set(key, value);
    mock.changeConfiguration(key);
    return Promise.resolve();
  },
  flag: (key) => mock.settings.get(key) !== false,
  below: (key, target) => (target === 'global' ? true : (globalFlags.get(key) ?? true)),
  writeFlag: (key, value, target) => {
    flagWrites.push({ key, value, target });
    if (value === undefined) {
      if (target === 'workspace' && globalFlags.has(key))
        mock.settings.set(key, globalFlags.get(key));
      else mock.settings.delete(key);
    } else {
      mock.settings.set(key, value);
    }
    mock.changeConfiguration(key);
    return Promise.resolve();
  },
};

const SHIPPED = '<!-- cap:markdown --> SHIPPED\n';

function setup(extension = 'extension'): InstructionCommands {
  const logger = new Logger({
    trace: (m) => lines.push(m),
    debug: (m) => lines.push(m),
    info: (m) => lines.push(m),
    warn: (m) => lines.push(m),
    error: (m) => lines.push(m),
  });
  client = new ClientInstructions({
    context: {
      storageUri: storageNow === undefined ? undefined : Uri.file(storageNow),
      globalStorageUri: Uri.file(join(box, 'global')),
      extensionUri: Uri.file(join(box, extension)),
    } as unknown as vscode.ExtensionContext,
    root: () => rootNow,
    logger,
    delayMs: 10,
  });
  const commands = new InstructionCommands({
    instructions: client,
    storage: storageNow,
    settings,
    logger,
    folders: () => folders,
    open: (uri) => {
      opened.push(uri.toString());
      return Promise.resolve();
    },
  });
  registered = commands.register();
  return commands;
}

const run = (id: string, ...args: unknown[]) => {
  const handler = mock.commands.get(id);
  if (!handler) throw new Error(`no command ${id}`);
  return handler(...args) as Promise<void>;
};

/** An item of the Quick Pick: a level, the separator or "Show combined" (#394). */
type PickItem = LevelItem | { combined: true; label: string; description?: string; kind?: number };

/** The Quick Pick of `opencode.instructions.edit`, once its items are there. */
async function openPick() {
  await run(COMMANDS.instructionsEdit);
  const pick = mock.quickPickWidgets.at(-1) as unknown as {
    items: readonly PickItem[];
    selectedItems: readonly unknown[];
    visible: boolean;
    accept(): void;
    triggerItemButton(item: LevelItem, button: unknown): void;
  };
  expect(pick.visible).toBe(true);
  // The four levels, a separator and "Show combined" (#394).
  expect(pick.items.slice(4).map((item) => item.label)).toEqual(['', '$(preview) Show combined']);
  return pick;
}

const itemOf = (items: readonly PickItem[], level: string): LevelItem => {
  const item = items.find((each): each is LevelItem => 'level' in each && each.level === level);
  if (!item) throw new Error(`no item ${level}`);
  return item;
};

const shown = (items: readonly PickItem[]) =>
  items
    .filter((item): item is LevelItem => 'level' in item)
    .map((item) => ({
      label: item.label,
      description: item.description,
      detail: item.detail,
      buttons: item.buttons.map((button) => button.tooltip),
    }));

const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 20 });
const combined = () => readFileSync(join(storage, 'instructions', 'combined.md'), 'utf8');
const messages = () => mock.notifications.map((entry) => entry.message);

beforeEach(() => {
  mock.reset();
  box = realpathSync(mkdtempSync(join(tmpdir(), 'instructions-edit-')));
  root = join(box, 'repo');
  storage = join(box, 'storage');
  mkdirSync(root);
  rootNow = root;
  storageNow = storage;
  write(join(box, 'extension', ...SHIPPED_DEFAULT), SHIPPED);
  lines = [];
  opened = [];
  writes = [];
  flagWrites = [];
  globalFlags = new Map();
  folders = [{ name: 'repo', fsPath: root }];
  beforeOpen.hook = undefined;
});

afterEach(() => {
  for (const disposable of registered.splice(0)) disposable.dispose();
  client?.dispose();
  client = undefined;
  rmSync(box, { recursive: true, force: true });
});

describe('edit.ts (pure)', () => {
  it('lineCount: 0 for empty and white space, 1, n, CR, CRLF, trailing line breaks, 128 KiB', () => {
    expect(lineCount('')).toBe(0);
    expect(lineCount(' \n\t\n')).toBe(0);
    expect(lineCount('one')).toBe(1);
    expect(lineCount('one\n')).toBe(1);
    expect(lineCount('one\r\ntwo\rthree\n\n')).toBe(3);
    expect(lineCount('x\n'.repeat(MAX_LEVEL_BYTES / 2))).toBe(MAX_LEVEL_BYTES / 2);
  });

  it('firstLine: skips blank lines, comments and the header; none for a text without one', () => {
    expect(firstLine('')).toBeUndefined();
    expect(firstLine(PROJECT_HEADER)).toBeUndefined();
    expect(firstLine(`${PROJECT_HEADER}Use tabs.\nMore`)).toBe('Use tabs.');
    expect(firstLine('\uFEFF\n\n  <!-- cap:client -->  You work in VS Code.  ')).toBe(
      'You work in VS Code.',
    );
    const long = 'a'.repeat(2_000);
    expect(firstLine(`${long}\nsecond`)).toBe(long);
  });

  it('firstLine is linear: a 128 KiB line of unclosed comment starts takes well under 100 ms', () => {
    expect(firstLine('a <!-- b --> c <!-- d')).toBe('a  c <!-- d');
    expect(firstLine('<!---->x<!-- -->')).toBe('x');
    const opens = '<!--'.repeat(MAX_LEVEL_BYTES / 4);
    const started = performance.now();
    expect(firstLine(opens)).toBe(opens.slice(0, 4096));
    expect(firstLine(`${'<!-- -->'.repeat(MAX_LEVEL_BYTES / 8)}\nsecond`)).toBe('second');
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('isLevel takes the four levels only: a CodeLens or a menu is no trusted source', () => {
    for (const level of ['default', 'user', 'workspace', 'project'])
      expect(isLevel(level)).toBe(true);
    for (const value of [
      'USER',
      'user ',
      '',
      '__proto__',
      'combined',
      1,
      true,
      null,
      undefined,
      {},
    ]) {
      expect(isLevel(value), JSON.stringify(value)).toBe(false);
    }
  });

  it('newerDefault: an override made from another shipped default, or with no record (over-mark)', () => {
    expect(newerDefault('', '', 'v2')).toBe(false);
    expect(newerDefault('  \n', sha256('v1'), 'v2')).toBe(false);
    expect(newerDefault('mine', sha256('v2'), 'v2')).toBe(false);
    expect(newerDefault('mine', sha256('v1'), 'v2')).toBe(true);
    expect(newerDefault('mine', '', 'v2')).toBe(true);
  });

  it('enableValue: nothing when the layers below give the same value', () => {
    expect(enableValue(true, true)).toBeUndefined();
    expect(enableValue(false, false)).toBeUndefined();
    expect(enableValue(false, true)).toBe(false);
    expect(enableValue(true, false)).toBe(true);
  });

  it('levelViews: no folder, untrusted, off, too large, unreadable; the refusal of a guard', () => {
    const views = levelViews({
      levels: [
        { level: 'default', state: 'enabled', text: 'a\nb' },
        { level: 'user', state: 'disabled' },
        { level: 'workspace', state: 'too-large' },
        { level: 'project', state: 'unreadable' },
      ],
      files: {
        workspace: { kind: 'too-large', size: MAX_LEVEL_BYTES + 5 },
        project: { kind: 'unreadable', reason: 'hard link' },
      },
      enabled: { default: true, user: false, workspace: true, project: true },
      defaultOverride: 'a\nb',
      storage: true,
      root: true,
      trusted: true,
      guards: { project: { ok: false, reason: 'hard-link' } },
    });
    expect(views.map((view) => [view.level, view.kind, view.canToggle])).toEqual([
      ['default', 'text', true],
      ['user', 'off', true],
      ['workspace', 'too-large', true],
      ['project', 'unreadable', true],
    ]);
    expect(views[0]).toMatchObject({ lines: 2, overridden: true, first: 'a' });
    expect(views[2]?.bytes).toBe(MAX_LEVEL_BYTES + 5);
    expect(views[3]).toMatchObject({ unreadable: 'hard link', refusal: { reason: 'hard-link' } });
    const none = levelViews({
      levels: [],
      files: {},
      enabled: { default: true, user: true, workspace: true, project: true },
      defaultOverride: '',
      storage: false,
      root: false,
      trusted: false,
      guards: {},
    });
    expect(none.slice(2).map((view) => [view.kind, view.canToggle, view.refusal])).toEqual([
      ['no-folder', false, { reason: 'no-folder' }],
      ['no-folder', false, { reason: 'no-folder' }],
    ]);
  });
});

describe('the project file guard (FR-CFG-16, F14)', () => {
  it('untrusted and no folder are refused; no `.opencode` is fine and creates the file with its header', async () => {
    expect(await guardProject(root, false)).toEqual({ ok: false, reason: 'untrusted' });
    expect(await guardProject(undefined, true)).toEqual({ ok: false, reason: 'no-folder' });
    const path = join(root, PROJECT_FILE);
    expect(await guardProject(root, true)).toEqual({ ok: true, path, exists: false });
    expect(await createProjectFile(root, false)).toEqual({ ok: false, reason: 'untrusted' });
    expect(existsSync(join(root, '.opencode'))).toBe(false);
    expect(await createProjectFile(root, true)).toEqual({ ok: true, path, exists: true });
    expect(readFileSync(path, 'utf8')).toBe(PROJECT_HEADER);
  });

  it('an existing file (128 KiB) is never written again', async () => {
    const path = join(root, PROJECT_FILE);
    const big = 'x'.repeat(MAX_LEVEL_BYTES);
    write(path, big);
    expect(await createProjectFile(root, true)).toEqual({ ok: true, path, exists: true });
    expect(readFileSync(path, 'utf8')).toBe(big);
  });

  it.skipIf(WINDOWS)(
    'refuses `.opencode` as a symbolic link, out of the folder and inside it, and writes nothing there',
    async () => {
      const outside = join(box, 'elsewhere');
      mkdirSync(outside);
      symlinkSync(outside, join(root, '.opencode'));
      expect(await guardProject(root, true)).toEqual({ ok: false, reason: 'folder-link' });
      expect(await createProjectFile(root, true)).toEqual({ ok: false, reason: 'folder-link' });
      expect(readdirSync(outside)).toEqual([]);
      rmSync(join(root, '.opencode'));
      mkdirSync(join(root, 'inside'));
      symlinkSync(join(root, 'inside'), join(root, '.opencode'));
      expect(await guardProject(root, true)).toEqual({ ok: false, reason: 'folder-link' });
    },
  );

  it.skipIf(WINDOWS)(
    'refuses the file as a symbolic link, a folder, a FIFO, a hard link, and `.opencode` as a file',
    async () => {
      const path = join(root, PROJECT_FILE);
      mkdirSync(join(root, '.opencode'));
      write(join(box, 'secret.md'), 'SECRET');
      symlinkSync(join(box, 'secret.md'), path);
      expect(await guardProject(root, true)).toEqual({ ok: false, reason: 'file-link' });
      rmSync(path);
      mkdirSync(path);
      expect(await guardProject(root, true)).toEqual({ ok: false, reason: 'not-file' });
      rmSync(path, { recursive: true });
      execFileSync('mkfifo', [path]);
      expect(await guardProject(root, true)).toEqual({ ok: false, reason: 'not-file' });
      rmSync(path);
      write(join(root, 'other.md'), 'OTHER');
      linkSync(join(root, 'other.md'), path);
      expect(await guardProject(root, true)).toEqual({ ok: false, reason: 'hard-link' });
      rmSync(join(root, '.opencode'), { recursive: true });
      write(join(root, '.opencode'), 'a file');
      expect(await guardProject(root, true)).toEqual({ ok: false, reason: 'folder-not-folder' });
    },
  );

  it.skipIf(WINDOWS)(
    'checks again at write time: `.opencode` swapped for a link out of the folder right before the open is refused, and the file made there is removed',
    async () => {
      const outside = join(box, 'elsewhere');
      mkdirSync(outside);
      mkdirSync(join(root, '.opencode'));
      beforeOpen.hook = () => {
        renameSync(join(root, '.opencode'), join(box, 'moved'));
        symlinkSync(outside, join(root, '.opencode'));
      };
      expect(await createProjectFile(root, true)).toEqual({ ok: false, reason: 'folder-link' });
      expect(readdirSync(outside)).toEqual([]);
      expect(readdirSync(join(box, 'moved'))).toEqual([]);
    },
  );

  it('a refused creation removes the `.opencode` folder it made, and keeps one that was there', async () => {
    const full = () => {
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    };
    beforeOpen.hook = full;
    expect(await createProjectFile(root, true)).toEqual({
      ok: false,
      reason: 'error',
      detail: 'ENOSPC',
    });
    expect(existsSync(join(root, '.opencode'))).toBe(false);
    mkdirSync(join(root, '.opencode'));
    beforeOpen.hook = full;
    expect(await createProjectFile(root, true)).toMatchObject({ ok: false, reason: 'error' });
    expect(readdirSync(join(root, '.opencode'))).toEqual([]);
  });
});

describe('opencode.instructions.edit: the Quick Pick of the levels (decision 4a)', () => {
  it('nothing set: the shipped default, no user text, no workspace or project file; On/Off on each', async () => {
    setup();
    const pick = await openPick();
    expect(shown(pick.items)).toEqual([
      {
        label: '$(package) Default',
        description: 'On · 1 line',
        detail: 'SHIPPED',
        buttons: ['Turn off'],
      },
      {
        label: '$(account) User',
        description: 'On · no text yet',
        detail: undefined,
        buttons: ['Turn off'],
      },
      {
        label: '$(folder) Workspace',
        description: 'On · no file yet',
        detail: undefined,
        buttons: ['Turn off: saved in the workspace settings (.vscode/settings.json)'],
      },
      {
        label: '$(repo) Project',
        description: 'On · no file yet',
        detail: undefined,
        buttons: ['Turn off: saved in the workspace settings (.vscode/settings.json)'],
      },
    ]);
  });

  it('SPEC-CFG-06 (#394): the last entry is "Show combined", after a separator; Enter on it hides the list and runs the command without an argument', async () => {
    setup();
    const pick = await openPick();
    expect(pick.items.at(-2)).toMatchObject({ label: '', kind: -1 });
    const last = pick.items.at(-1);
    expect(last).toEqual({
      label: '$(preview) Show combined',
      description: 'What the agent gets from all levels together (read-only)',
      combined: true,
    });
    pick.selectedItems = [last];
    pick.accept();
    expect(pick.visible).toBe(false);
    expect(mock.executed).toEqual([[COMMANDS.instructionsShowCombined]]);
    expect(mock.quickPickWidgets.at(-1)).toBe(pick);
  });

  it('empty, 1-line, many-line and 128 KiB levels; the token warning from 32 KiB (not one byte below)', async () => {
    write(join(storage, 'instructions', 'workspace.md'), ' \n\n');
    mock.settings.set(SETTINGS.instructionsUser, 'Answer in English.');
    // 8,192 lines of 16 bytes: exactly 128 KiB.
    write(join(root, PROJECT_FILE), `${'x'.repeat(15)}\n`.repeat(MAX_LEVEL_BYTES / 16));
    mock.settings.set(
      SETTINGS.instructionsDefaultOverride,
      `first\n${'y'.repeat(LONG_LEVEL_BYTES - 7)}`,
    );
    setup();
    let items = (await openPick()).items;
    expect(itemOf(items, 'workspace')).toMatchObject({
      description: 'On · empty',
      detail: undefined,
    });
    expect(itemOf(items, 'user')).toMatchObject({
      description: 'On · 1 line',
      detail: 'Answer in English.',
    });
    // Exactly 128 KiB is read; it is long.
    expect(itemOf(items, 'project')).toMatchObject({
      description: 'On · 8192 lines',
      detail: '$(warning) Long instructions cost tokens in every request.',
    });
    // One byte below 32 KiB: no warning.
    expect(itemOf(items, 'default')).toMatchObject({
      description: 'On · 2 lines · your own text',
      detail: 'first',
    });
    mock.settings.set(
      SETTINGS.instructionsDefaultOverride,
      `first\n${'y'.repeat(LONG_LEVEL_BYTES - 6)}`,
    );
    items = (await openPick()).items;
    expect(itemOf(items, 'default').detail).toBe(
      '$(warning) Long instructions cost tokens in every request.',
    );
    expect(itemOf(items, 'default').buttons.map((button) => button.tooltip)).toEqual([
      'Turn off',
      'Reset',
    ]);
  });

  it('a project file above 128 KiB says so and can still be opened', async () => {
    write(join(root, PROJECT_FILE), 'x'.repeat(MAX_LEVEL_BYTES + 1));
    setup();
    const pick = await openPick();
    expect(itemOf(pick.items, 'project').description).toBe('Too large: more than 128 KB, left out');
    pick.selectedItems = [itemOf(pick.items, 'project')];
    pick.accept();
    await until(() => expect(opened).toEqual([Uri.file(join(root, PROJECT_FILE)).toString()]));
  });

  it('#427: a user setting above 128 KiB says so; with all four levels at the limit the project level is left out and says why', async () => {
    mock.settings.set(SETTINGS.instructionsUser, 'u'.repeat(MAX_LEVEL_BYTES + 1));
    setup();
    let items = (await openPick()).items;
    expect(itemOf(items, 'user').description).toBe('Too large: more than 128 KB, left out');
    const level = `${'y'.repeat(MAX_LEVEL_BYTES - 1)}\n`;
    mock.settings.set(SETTINGS.instructionsDefaultOverride, level);
    mock.settings.set(SETTINGS.instructionsUser, level);
    write(join(storage, 'instructions', 'workspace.md'), level);
    write(join(root, PROJECT_FILE), level);
    items = (await openPick()).items;
    expect(itemOf(items, 'workspace').description).toBe('On · 1 line');
    expect(itemOf(items, 'project').description).toBe(
      'Left out: all levels together are larger than 512 KB',
    );
  });

  it('#427: the Quick Pick fits the default level as the file does, without its capability tags and with the todo tool on or off', async () => {
    // 128 KiB as read: 1,024 lines with a todo tag and 1,024 without, 64 bytes each. In the file
    // the tags are gone (todo on) or the tagged lines are (todo off), so all four levels fit; as
    // read they would not, and the project level would be left out.
    const tagged = `<!-- cap:${TODO_CAPABILITY} --> ${'t'.repeat(45)}\n`;
    const plain = `${'p'.repeat(63)}\n`;
    const override = (tagged + plain).repeat(1_024);
    expect(Buffer.byteLength(override)).toBe(MAX_LEVEL_BYTES);
    const level = `${'y'.repeat(MAX_LEVEL_BYTES - 1)}\n`;
    mock.settings.set(SETTINGS.instructionsDefaultOverride, override);
    mock.settings.set(SETTINGS.instructionsUser, level);
    write(join(storage, 'instructions', 'workspace.md'), level);
    write(join(root, PROJECT_FILE), level);
    setup();
    for (const todo of [true, false]) {
      await client?.prepare(todo);
      const file = combined();
      expect(file).toContain('## VSCode client instructions: project');
      expect(file.includes('t'.repeat(45))).toBe(todo);
      expect(file).not.toContain('cap:');
      const items = (await openPick()).items;
      for (const name of ['default', 'user', 'workspace', 'project']) {
        expect(itemOf(items, name).description).not.toMatch(/left out/i);
      }
      expect(itemOf(items, 'project').description).toBe('On · 1 line');
      expect((await client?.snapshot())?.states.project).toBe('enabled');
    }
  });

  it('a 2,000-character first line is cut cleanly after 80 characters; hidden characters and icons show as text', async () => {
    mock.settings.set(SETTINGS.instructionsUser, `${'a'.repeat(79)}😀${'b'.repeat(1_920)}\nnext`);
    setup();
    let detail = itemOf((await openPick()).items, 'user').detail ?? '';
    expect(detail).toBe(`${'a'.repeat(79)}…`);
    expect(detail).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    mock.settings.set(SETTINGS.instructionsUser, '$(alert) \u202Eevil\n');
    detail = itemOf((await openPick()).items, 'user').detail ?? '';
    expect(detail).toBe('\\$(alert) \\u{202E}evil');
  });

  it('no folder open: no workspace or project level, and the Quick Pick says so; Enter opens nothing', async () => {
    rootNow = undefined;
    storageNow = undefined;
    folders = [];
    setup();
    const pick = await openPick();
    expect(shown(pick.items).slice(2)).toEqual([
      {
        label: '$(folder) Workspace',
        description: 'Not available: no folder is open',
        detail: undefined,
        buttons: [],
      },
      {
        label: '$(repo) Project',
        description: 'Not available: no folder is open',
        detail: undefined,
        buttons: [],
      },
    ]);
    pick.selectedItems = [itemOf(pick.items, 'project')];
    pick.accept();
    expect(pick.visible).toBe(true);
    await run(COMMANDS.instructionsEdit, 'workspace');
    await run(COMMANDS.instructionsSetEnabled, 'workspace', false);
    await run(COMMANDS.instructionsSetEnabled, 'project', false);
    expect(opened).toEqual([]);
    expect(flagWrites).toEqual([]);
    expect(messages()).toEqual(['Not available: no folder is open']);
  });

  it('FR-CFG-16: untrusted, the project level says why, has no Edit and no On/Off, and nothing is created', async () => {
    mock.trusted = false;
    setup();
    const pick = await openPick();
    expect(shown([itemOf(pick.items, 'project')])).toEqual([
      {
        label: '$(repo) Project',
        description: 'Not used: the workspace is not trusted',
        detail: undefined,
        buttons: [],
      },
    ]);
    pick.selectedItems = [itemOf(pick.items, 'project')];
    pick.accept();
    await run(COMMANDS.instructionsEdit, 'project');
    await run(COMMANDS.instructionsSetEnabled, 'project', false);
    expect(opened).toEqual([]);
    expect(flagWrites).toEqual([]);
    expect(existsSync(join(root, '.opencode'))).toBe(false);
    expect(messages()).toEqual(['Not used: the workspace is not trusted']);
  });

  it.skipIf(WINDOWS)(
    '`.opencode` a link out of the folder: the line says why, Enter and Edit open nothing',
    async () => {
      mkdirSync(join(box, 'elsewhere'));
      write(join(box, 'elsewhere', 'vscode-instructions.md'), 'OUTSIDE');
      symlinkSync(join(box, 'elsewhere'), join(root, '.opencode'));
      setup();
      const pick = await openPick();
      const item = itemOf(pick.items, 'project');
      expect(item.detail).toBe('$(lock) Cannot be edited here: .opencode is a symbolic link.');
      pick.selectedItems = [item];
      pick.accept();
      expect(pick.visible).toBe(true);
      await run(COMMANDS.instructionsEdit, 'project');
      expect(opened).toEqual([]);
      expect(messages()).toEqual(['Cannot be edited here: .opencode is a symbolic link.']);
    },
  );

  it('a multi-root workspace: the project level is that of the session root folder, the first, and says which', async () => {
    folders = [
      { name: 'repo', fsPath: root },
      { name: 'other', fsPath: join(box, 'other') },
    ];
    setup();
    expect(itemOf((await openPick()).items, 'project').description).toBe(
      'On · no file yet · in repo',
    );
  });

  it('On/Off: the user settings for default and user, the workspace settings for the others; a value that only repeats the one below is removed', async () => {
    setup();
    const pick = await openPick();
    pick.triggerItemButton(itemOf(pick.items, 'user'), itemOf(pick.items, 'user').buttons[0]);
    await until(() => expect(itemOf(pick.items, 'user').description).toBe('Off'));
    expect(itemOf(pick.items, 'user').buttons.map((button) => button.tooltip)).toEqual(['Turn on']);
    pick.triggerItemButton(itemOf(pick.items, 'user'), itemOf(pick.items, 'user').buttons[0]);
    await until(() => expect(itemOf(pick.items, 'user').description).toBe('On · no text yet'));
    globalFlags.set(SETTINGS.instructionsProjectEnabled, false);
    mock.settings.set(SETTINGS.instructionsProjectEnabled, false);
    await run(COMMANDS.instructionsSetEnabled, 'project', true);
    await run(COMMANDS.instructionsSetEnabled, 'workspace', false);
    expect(flagWrites).toEqual([
      { key: SETTINGS.instructionsUserEnabled, value: false, target: 'global' },
      { key: SETTINGS.instructionsUserEnabled, value: undefined, target: 'global' },
      { key: SETTINGS.instructionsProjectEnabled, value: true, target: 'workspace' },
      { key: SETTINGS.instructionsWorkspaceEnabled, value: false, target: 'workspace' },
    ]);
    expect(lines).toContain('Client instructions: the user level turned off');
  });

  it('arguments are checked: an unknown level or a state that is no boolean does nothing', async () => {
    setup();
    for (const level of ['USER', 42, { level: 'user' }, '__proto__', null]) {
      await run(COMMANDS.instructionsEdit, level);
      await run(COMMANDS.instructionsSetEnabled, level, false);
    }
    for (const state of ['false', 0, undefined, null, { enabled: false }]) {
      await run(COMMANDS.instructionsSetEnabled, 'user', state);
    }
    expect(opened).toEqual([]);
    expect(flagWrites).toEqual([]);
    expect(mock.quickPickWidgets).toEqual([]);
    expect(lines.filter((line) => line.includes('no level')).length).toBe(15);
  });
});

describe('the editors of the levels', () => {
  it('default and user open as virtual files of their settings; workspace is created empty in the storage', async () => {
    setup();
    await run(COMMANDS.instructionsEdit, 'default');
    await run(COMMANDS.instructionsEdit, 'user');
    await run(COMMANDS.instructionsEdit, 'workspace');
    const workspaceFile = join(storage, 'instructions', 'workspace.md');
    expect(opened).toEqual([
      `${SETTING_SCHEME}:/default-instructions.md`,
      `${SETTING_SCHEME}:/user-instructions.md`,
      Uri.file(workspaceFile).toString(),
    ]);
    expect(readFileSync(workspaceFile, 'utf8')).toBe('');
    // Opened again: the file stays as it is.
    writeFileSync(workspaceFile, 'MINE');
    await run(COMMANDS.instructionsEdit, 'workspace');
    expect(readFileSync(workspaceFile, 'utf8')).toBe('MINE');
    expect(writes).toEqual([]);
  });

  it('the project file: a modal that names its path and that it can be committed; Cancel creates nothing, Create writes the header and opens it', async () => {
    setup();
    const path = join(root, PROJECT_FILE);
    await run(COMMANDS.instructionsEdit, 'project');
    expect(mock.notifications).toEqual([
      {
        kind: 'info',
        message: `Create the project instructions file ${path}?`,
        items: [
          {
            modal: true,
            detail:
              'It is in the project folder, so it can be committed: everyone who opens the project in a trusted workspace gives the agent these instructions.',
          },
          'Create',
        ],
      },
    ]);
    expect(existsSync(join(root, '.opencode'))).toBe(false);
    mock.answer = (_message, items) => items.find((item) => item === 'Create');
    await run(COMMANDS.instructionsEdit, 'project');
    expect(readFileSync(path, 'utf8')).toBe(PROJECT_HEADER);
    expect(opened).toEqual([Uri.file(path).toString()]);
    // It exists now: no modal again.
    mock.notifications.length = 0;
    await run(COMMANDS.instructionsEdit, 'project');
    expect(mock.notifications).toEqual([]);
    expect(opened).toHaveLength(2);
  });

  it.skipIf(WINDOWS)(
    'TOCTOU: `.opencode` becomes a link out of the folder while the modal is open: refused after the confirmation, nothing written out there',
    async () => {
      const outside = join(box, 'elsewhere');
      mkdirSync(outside);
      setup();
      mock.answer = (message, items) => {
        if (message.startsWith('Create')) symlinkSync(outside, join(root, '.opencode'));
        return items.find((item) => item === 'Create');
      };
      await run(COMMANDS.instructionsEdit, 'project');
      expect(readdirSync(outside)).toEqual([]);
      expect(opened).toEqual([]);
      expect(messages().at(-1)).toBe('Cannot be edited here: .opencode is a symbolic link.');
    },
  );

  it('the session root folder changes while the modal is open: nothing is created', async () => {
    setup();
    const other = join(box, 'other');
    mkdirSync(other);
    mock.answer = (_message, items) => {
      rootNow = other;
      return items.find((item) => item === 'Create');
    };
    await run(COMMANDS.instructionsEdit, 'project');
    expect(existsSync(join(root, '.opencode'))).toBe(false);
    expect(existsSync(join(other, '.opencode'))).toBe(false);
    expect(opened).toEqual([]);
  });
});

describe('the virtual files of the settings (decision 2a)', () => {
  const files = () => mock.fileSystems.get(SETTING_SCHEME) as SettingFiles;
  const read = async (path: '/default-instructions.md' | '/user-instructions.md') =>
    new TextDecoder().decode(
      await files().readFile(Uri.from({ scheme: SETTING_SCHEME, path }) as unknown as vscode.Uri),
    );
  const save = (path: string, text: string | Uint8Array) =>
    files().writeFile(
      Uri.from({ scheme: SETTING_SCHEME, path }) as unknown as vscode.Uri,
      typeof text === 'string' ? new TextEncoder().encode(text) : text,
    );

  it('the default reads the shipped text until the first change, which makes the override and records the shipped default', async () => {
    setup();
    expect(await read('/default-instructions.md')).toBe(SHIPPED);
    // The shipped text saved as it is, also with CRLF line ends: no override.
    await save('/default-instructions.md', SHIPPED.replace(/\n/g, '\r\n'));
    expect(mock.settings.has(SETTINGS.instructionsDefaultOverride)).toBe(false);
    expect(await read('/default-instructions.md')).toBe(SHIPPED);
    writes.length = 0;
    await save('/default-instructions.md', 'MY DEFAULT');
    // The record first: the override is never there without it.
    expect(writes).toEqual([
      [SETTINGS.instructionsDefaultOverrideBase, sha256(SHIPPED)],
      [SETTINGS.instructionsDefaultOverride, 'MY DEFAULT'],
    ]);
    expect(await read('/default-instructions.md')).toBe('MY DEFAULT');
    // A later change keeps the record of the default it was made from.
    writes.length = 0;
    await save('/default-instructions.md', 'MY DEFAULT 2');
    expect(writes).toEqual([[SETTINGS.instructionsDefaultOverride, 'MY DEFAULT 2']]);
    // The combined file follows from the setting's change (client.ts), no trigger of its own.
    await until(() => expect(combined()).toContain('MY DEFAULT 2'));
    expect(lines.join('\n')).not.toContain('MY DEFAULT');
  });

  it('an autosave of the default emptied to retype it is refused: the override stays, the editor keeps its text', async () => {
    mock.settings.set(SETTINGS.instructionsDefaultOverride, 'MINE');
    mock.settings.set(SETTINGS.instructionsDefaultOverrideBase, sha256(SHIPPED));
    setup();
    const events: unknown[] = [];
    files().onDidChangeFile((changes) => events.push(...changes));
    expect(await read('/default-instructions.md')).toBe('MINE');
    writes.length = 0;
    // Select all, delete, retype: autosave saves each moment.
    for (const text of ['', ' \n', '\t']) {
      await expect(save('/default-instructions.md', text)).rejects.toMatchObject({
        code: 'NoPermissions',
        message:
          'The default client instructions are empty and were not saved. To use the shipped default, reset them; to leave them out, turn them off.',
      });
    }
    await save('/default-instructions.md', 'MI');
    await save('/default-instructions.md', 'MINE AGAIN');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(writes).toEqual([
      [SETTINGS.instructionsDefaultOverride, 'MI'],
      [SETTINGS.instructionsDefaultOverride, 'MINE AGAIN'],
    ]);
    expect(mock.settings.get(SETTINGS.instructionsDefaultOverrideBase)).toBe(sha256(SHIPPED));
    expect(events).toEqual([]);
    expect(messages()).toEqual([]);
    // No override yet: an empty save is refused too, and none is made.
    mock.settings.delete(SETTINGS.instructionsDefaultOverride);
    await expect(save('/default-instructions.md', '')).rejects.toMatchObject({
      code: 'NoPermissions',
    });
    expect(mock.settings.has(SETTINGS.instructionsDefaultOverride)).toBe(false);
  });

  it('a save that is no UTF-8 is refused, and the setting keeps its text', async () => {
    mock.settings.set(SETTINGS.instructionsUser, 'USER');
    setup();
    // "ä" in Windows-1252 / Latin-1, and a lone UTF-16 byte order mark.
    for (const bytes of [new Uint8Array([0x61, 0xe4]), new Uint8Array([0xff, 0xfe, 0x61, 0x00])]) {
      for (const path of ['/user-instructions.md', '/default-instructions.md']) {
        await expect(save(path, bytes)).rejects.toMatchObject({
          code: 'NoPermissions',
          message: 'The client instructions must be saved as UTF-8 and were not saved.',
        });
      }
    }
    expect(mock.settings.get(SETTINGS.instructionsUser)).toBe('USER');
    expect(mock.settings.has(SETTINGS.instructionsDefaultOverride)).toBe(false);
    // UTF-8 with its byte order mark is fine; the mark is not part of the text.
    await save('/user-instructions.md', new Uint8Array([0xef, 0xbb, 0xbf, 0xc3, 0xa4]));
    expect(mock.settings.get(SETTINGS.instructionsUser)).toBe('ä');
  });

  it('the user level: saved into its setting (empty removes it), 128 KiB taken, one byte more refused', async () => {
    setup();
    await save('/user-instructions.md', 'USER TEXT');
    expect(mock.settings.get(SETTINGS.instructionsUser)).toBe('USER TEXT');
    await until(() => expect(combined()).toContain('USER TEXT'));
    await save('/user-instructions.md', '');
    expect(mock.settings.has(SETTINGS.instructionsUser)).toBe(false);
    const big = 'u'.repeat(MAX_LEVEL_BYTES);
    await save('/user-instructions.md', big);
    expect(mock.settings.get(SETTINGS.instructionsUser)).toBe(big);
    await expect(save('/user-instructions.md', `${big}u`)).rejects.toMatchObject({
      code: 'NoPermissions',
      message: 'The client instructions are larger than 128 KB and were not saved.',
    });
    expect(mock.settings.get(SETTINGS.instructionsUser)).toBe(big);
    expect(lines.join('\n')).not.toContain('USER TEXT');
  });

  it('a save tells the open editor nothing for the text it saved, and once when the file now reads otherwise', async () => {
    setup();
    const events: unknown[] = [];
    files().onDidChangeFile((changes) => events.push(...changes));
    await read('/user-instructions.md');
    await save('/user-instructions.md', 'SAVED');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual([]);
    await save('/user-instructions.md', '  \n');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual([{ type: 1, uri: settingUri('user') }]);
    expect(await read('/user-instructions.md')).toBe('');
    // The first change of the default writes two settings, the record and the override: neither
    // of their events is news to the editor, before or after the second write.
    events.length = 0;
    await read('/default-instructions.md');
    writes.length = 0;
    await save('/default-instructions.md', 'MY DEFAULT');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(writes.map(([key]) => key)).toEqual([
      SETTINGS.instructionsDefaultOverrideBase,
      SETTINGS.instructionsDefaultOverride,
    ]);
    expect(events).toEqual([]);
    // Back to the shipped text: two writes again, and one event, as the file now reads otherwise.
    await save('/default-instructions.md', SHIPPED.replace(/\n/g, '\r\n'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual([{ type: 1, uri: settingUri('default') }]);
    // A change from elsewhere after the save still reaches the editor.
    events.length = 0;
    mock.settings.set(SETTINGS.instructionsUser, 'FROM SYNC');
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await until(() => expect(events).toEqual([{ type: 1, uri: settingUri('user') }]));
  });

  it('the shipped default is read-only; another path is not found; a change of a setting elsewhere reaches the open editor', async () => {
    setup();
    const shipped = settingUri('shipped');
    expect(await files().stat(shipped)).toMatchObject({ permissions: 1, size: SHIPPED.length });
    await expect(save('/shipped-default-instructions.md', 'x')).rejects.toBeInstanceOf(
      FileSystemError,
    );
    await expect(read('/nope.md' as '/user-instructions.md')).rejects.toMatchObject({
      code: 'FileNotFound',
    });
    const events: unknown[] = [];
    files().onDidChangeFile((changes) => events.push(...changes));
    await read('/user-instructions.md');
    mock.settings.set(SETTINGS.instructionsUser, 'FROM SETTINGS SYNC');
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await until(() => expect(events).toEqual([{ type: 1, uri: settingUri('user') }]));
    // A change that leaves the text as it is tells nobody.
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toHaveLength(1);
  });
});

describe('the CodeLens line of a level editor', () => {
  const lenses = async (uri: Uri, text = 'text') => {
    const provider = mock.codeLensProviders[0]?.provider as vscode.CodeLensProvider;
    const result = (await provider.provideCodeLenses(
      { uri, getText: () => text } as unknown as vscode.TextDocument,
      {} as vscode.CancellationToken,
    )) as unknown as CodeLens[];
    return result.map((lens) => [
      lens.command?.title,
      lens.command?.command,
      lens.command?.arguments ?? [],
    ]);
  };

  it('the default: On, Turn off and how a change becomes your own; with an override Reset, and "A newer default is available" with Compare and Dismiss', async () => {
    setup();
    expect(await lenses(settingUri('default'))).toEqual([
      ['Default client instructions · On', '', []],
      ['Turn off', COMMANDS.instructionsSetEnabled, ['default', false]],
      ['Show combined', COMMANDS.instructionsShowCombined, []],
      ['The shipped default: saving a change makes it your own.', '', []],
    ]);
    mock.settings.set(SETTINGS.instructionsDefaultOverride, 'MINE');
    mock.settings.set(SETTINGS.instructionsDefaultOverrideBase, sha256('an older default'));
    expect(await lenses(settingUri('default'))).toEqual([
      ['Default client instructions · On', '', []],
      ['Turn off', COMMANDS.instructionsSetEnabled, ['default', false]],
      ['Show combined', COMMANDS.instructionsShowCombined, []],
      ['Reset', COMMANDS.instructionsReset, []],
      ['$(info) A newer default is available', '', []],
      ['Compare', COMMANDS.instructionsCompareDefault, []],
      ['Dismiss notice', COMMANDS.instructionsDismissNewerDefault, []],
    ]);
    await run(COMMANDS.instructionsCompareDefault);
    expect(mock.executed).toEqual([
      [
        'vscode.diff',
        settingUri('shipped'),
        settingUri('default'),
        'Shipped default ↔ Your default client instructions',
      ],
    ]);
    await run(COMMANDS.instructionsDismissNewerDefault);
    expect(mock.settings.get(SETTINGS.instructionsDefaultOverrideBase)).toBe(sha256(SHIPPED));
    expect((await lenses(settingUri('default'))).map(([title]) => title)).toEqual([
      'Default client instructions · On',
      'Turn off',
      'Show combined',
      'Reset',
    ]);
  });

  it('Off says Turn on; the project file untrusted says only why; a long level warns; other files get none', async () => {
    mock.settings.set(SETTINGS.instructionsWorkspaceEnabled, false);
    setup();
    const workspaceFile = Uri.file(join(storage, 'instructions', 'workspace.md'));
    expect(await lenses(workspaceFile)).toEqual([
      ['Workspace client instructions · Off', '', []],
      ['Turn on', COMMANDS.instructionsSetEnabled, ['workspace', true]],
      ['Show combined', COMMANDS.instructionsShowCombined, []],
    ]);
    // Where the switch goes: the workspace settings, in a folder `.vscode/settings.json`.
    const provider = mock.codeLensProviders[0]?.provider as vscode.CodeLensProvider;
    const tooltips = async (uri: Uri) =>
      (
        (await provider.provideCodeLenses(
          { uri, getText: () => 'text' } as unknown as vscode.TextDocument,
          {} as vscode.CancellationToken,
        )) as unknown as CodeLens[]
      ).map((lens) => lens.command?.tooltip);
    expect(await tooltips(workspaceFile)).toEqual([
      undefined,
      'Turn on: saved in the workspace settings (.vscode/settings.json)',
      'Open what the agent gets from all four levels together (read-only).',
    ]);
    expect((await tooltips(settingUri('user')))[1]).toBe('Turn off');
    const projectFile = Uri.file(join(root, PROJECT_FILE));
    expect((await lenses(projectFile, 'x'.repeat(LONG_LEVEL_BYTES))).at(-1)).toEqual([
      '$(warning) Long instructions cost tokens in every request.',
      '',
      [],
    ]);
    expect(await lenses(projectFile, 'x'.repeat(LONG_LEVEL_BYTES - 1))).toHaveLength(3);
    mock.trusted = false;
    expect(await lenses(projectFile)).toEqual([
      ['Project client instructions · Not used: the workspace is not trusted', '', []],
      ['Show combined', COMMANDS.instructionsShowCombined, []],
    ]);
    expect(await lenses(Uri.file(join(root, 'README.md')))).toEqual([]);
    expect(await lenses(Uri.file(join(box, 'elsewhere', PROJECT_FILE)))).toEqual([]);
    expect(await lenses(settingUri('shipped'))).toEqual([
      ['The shipped default client instructions (read-only)', '', []],
      ['Show combined', COMMANDS.instructionsShowCombined, []],
    ]);
  });
});

describe('Reset (SPEC-CFG-03 AC-2) and an extension update (AC-1)', () => {
  it('Reset asks in a modal; Cancel keeps the override; Reset removes it and the shipped default is back in the combined file', async () => {
    mock.settings.set(SETTINGS.instructionsDefaultOverride, 'MINE');
    mock.settings.set(SETTINGS.instructionsDefaultOverrideBase, sha256(SHIPPED));
    setup();
    await run(COMMANDS.instructionsReset);
    expect(mock.notifications[0]).toEqual({
      kind: 'warning',
      message: 'Reset the default client instructions? Your changes to them are removed.',
      items: [{ modal: true }, 'Reset'],
    });
    expect(mock.settings.get(SETTINGS.instructionsDefaultOverride)).toBe('MINE');
    mock.answer = (_message, items) => items.find((item) => item === 'Reset');
    await run(COMMANDS.instructionsReset);
    expect(mock.settings.has(SETTINGS.instructionsDefaultOverride)).toBe(false);
    expect(mock.settings.has(SETTINGS.instructionsDefaultOverrideBase)).toBe(false);
    await until(() =>
      expect(combined()).toBe('## VSCode client instructions: default\n\nSHIPPED\n'),
    );
    // Nothing to reset: says so, no modal.
    mock.notifications.length = 0;
    await run(COMMANDS.instructionsReset);
    expect(messages()).toEqual([
      'The default client instructions have no changes of yours to reset.',
    ]);
  });

  it('Reset from the Quick Pick: its button closes the list and asks', async () => {
    mock.settings.set(SETTINGS.instructionsDefaultOverride, 'MINE');
    setup();
    mock.answer = (_message, items) => items.find((item) => item === 'Reset');
    const pick = await openPick();
    const item = itemOf(pick.items, 'default');
    pick.triggerItemButton(item, item.buttons[1]);
    await until(() => expect(mock.settings.has(SETTINGS.instructionsDefaultOverride)).toBe(false));
    expect(pick.visible).toBe(false);
  });

  // SPEC-CFG-03 AC-1
  it('an update replaces only the shipped default: the user level and the override stay, untouched by the start, and the override says a newer default is available', async () => {
    mock.settings.set(SETTINGS.instructionsUser, 'MY USER LEVEL');
    setup();
    const files = mock.fileSystems.get(SETTING_SCHEME) as SettingFiles;
    await files.writeFile(settingUri('default'), new TextEncoder().encode('MY DEFAULT'));
    await client?.prepare(true);
    expect(combined()).toContain('MY USER LEVEL');
    for (const disposable of registered.splice(0)) disposable.dispose();
    client?.dispose();
    // The update: another extension folder with another shipped default.
    write(join(box, 'extension-2', ...SHIPPED_DEFAULT), '<!-- cap:markdown --> SHIPPED 2\n');
    writes.length = 0;
    setup('extension-2');
    await client?.prepare(true);
    expect(writes).toEqual([]);
    expect(flagWrites).toEqual([]);
    expect(mock.settings.get(SETTINGS.instructionsUser)).toBe('MY USER LEVEL');
    expect(combined()).toBe(
      '## VSCode client instructions: default\n\nMY DEFAULT\n\n## VSCode client instructions: user\n\nMY USER LEVEL\n',
    );
    const provider = mock.codeLensProviders[0]?.provider as vscode.CodeLensProvider;
    const titles = (
      (await provider.provideCodeLenses(
        {
          uri: settingUri('default'),
          getText: () => 'MY DEFAULT',
        } as unknown as vscode.TextDocument,
        {} as vscode.CancellationToken,
      )) as unknown as CodeLens[]
    ).map((lens) => lens.command?.title);
    expect(titles).toContain('$(info) A newer default is available');
    // Reset: the new shipped default applies (AC-2).
    mock.answer = (_message, items) => items.find((item) => item === 'Reset');
    await run(COMMANDS.instructionsReset);
    await until(() => expect(combined()).toContain('SHIPPED 2'));
    expect(combined()).not.toContain('MY DEFAULT');
  });
});

describe('German (SPEC-PLAT-01)', () => {
  it('every text of the Quick Pick and the CodeLens has a German form in the bundle', () => {
    const de = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
    ) as Record<string, string>;
    expect(de['On · {0} line']).toBe('An · {0} Zeile');
    expect(de['On · {0} lines']).toBe('An · {0} Zeilen');
    expect(de['Reset the default client instructions? Your changes to them are removed.']).toBe(
      'Die Standard-Clientanweisungen zurücksetzen? Ihre Änderungen daran werden entfernt.',
    );
    expect(de['Long instructions cost tokens in every request.']).toBe(
      'Lange Anweisungen kosten in jeder Anfrage Tokens.',
    );
    expect(de['Create the project instructions file {0}?']).toContain('{0}');
  });
});
