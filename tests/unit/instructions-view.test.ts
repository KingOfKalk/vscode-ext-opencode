// The combined client instructions view (SPEC-CFG-06, FR-CFG-17; #394) with the stand-in `vscode`
// and the real writer on a temporary folder: the text below the rule equals the combined file byte
// for byte (AC-1) for no, one and all levels, an untrusted and a too large level, the levels at
// the limit and one left out to stay within 512 KiB (#427); the document follows the writer live;
// the CodeLens carries the commands of #393 by ID; the document is a content provider's
// (read-only); the logs hold no instruction text.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { COMMANDS, SETTINGS } from '../../src/ids';
import {
  ClientInstructions,
  LARGE_COMBINED_BYTES,
  SHIPPED_DEFAULT,
} from '../../src/instructions/client';
import { LEVELS, NO_INSTRUCTIONS, OPENCODE_MAX_BYTES } from '../../src/instructions/combined';
import {
  COMBINED_SCHEME,
  combinedUri,
  FIRST_LEVEL_LINE,
  linesOf,
  RULE,
  registerCombinedView,
  renderCombined,
  sizeText,
  textBelowRule,
} from '../../src/instructions/combinedView';
import { registerInstructionCommands, type Settings } from '../../src/instructions/commands';
import { ENABLED_SETTINGS, MAX_LEVEL_BYTES, PROJECT_FILE } from '../../src/instructions/levels';
import { Logger } from '../../src/log/logger';
import { CodeLens, mock, Uri } from './vscode-mock';

let box: string;
let root: string;
let lines: string[];
let client: ClientInstructions | undefined;
let disposables: { dispose(): void }[] = [];
let language = 'en';

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const storagePath = (...parts: string[]) => join(box, 'storage', 'instructions', ...parts);
const combinedFile = () => readFileSync(storagePath('combined.md'), 'utf8');
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 20 });
/** Waits until the document passes `check` (a failed `expect` tries again). */
const untilDocument = (check: (text: string) => void) =>
  vi.waitFor(async () => check(await document()), { timeout: 5_000, interval: 20 });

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
  disposables = registerCombinedView({
    source: client,
    language: () => language,
    logger,
  });
  return client;
}

type Provider = {
  provideTextDocumentContent(uri: Uri): Promise<string>;
  onDidChange(listener: (uri: Uri) => void): { dispose(): void };
  provideCodeLenses(document: { uri: Uri }): CodeLens[];
};
const provider = () => mock.contentProviders.get(COMBINED_SCHEME) as unknown as Provider;
const document = () => provider().provideTextDocumentContent(combinedUri());
/** The lenses as plain values: line, title, command, arguments. */
const lensList = () =>
  provider()
    .provideCodeLenses({ uri: combinedUri() })
    .map((lens) => ({
      line: (lens.range as unknown as { startLine: number }).startLine,
      title: lens.command?.title,
      command: lens.command?.command,
      arguments: lens.command?.arguments,
    }));
const levelLine = (text: string, index: number) => text.split('\n')[FIRST_LEVEL_LINE + index];

beforeEach(() => {
  mock.reset();
  language = 'en';
  box = realpathSync(mkdtempSync(join(tmpdir(), 'instructions-view-')));
  root = join(box, 'repo');
  mkdirSync(root);
  write(join(box, 'extension', ...SHIPPED_DEFAULT), '<!-- cap:markdown --> SHIPPED\n');
  lines = [];
});

afterEach(() => {
  for (const each of disposables.splice(0)) each.dispose();
  client?.dispose();
  client = undefined;
  rmSync(box, { recursive: true, force: true });
});

describe('the combined view: what OpenCode reads (SPEC-CFG-06 AC-1)', () => {
  it('all four levels on: the text below the rule is the file, byte for byte; each level and its state in the header', async () => {
    write(storagePath('workspace.md'), 'WORKSPACE-TEXT\r\nsecond line  \n');
    write(join(root, PROJECT_FILE), '﻿PROJECT-TEXT\n\n\n');
    mock.settings.set(SETTINGS.instructionsUser, 'USER-TEXT');
    await create().prepare(true);
    const text = await document();
    expect(textBelowRule(text)).toBe(combinedFile());
    expect(textBelowRule(text)).toContain('## VSCode client instructions: project');
    expect(text.split('\n').slice(0, 3)).toEqual([
      '# Client instructions: what the agent reads',
      '',
      'Sessions get changes with their next message.',
    ]);
    expect(LEVELS.map((_level, index) => levelLine(text, index))).toEqual([
      '- Default: on',
      '- User: on',
      '- Workspace: on',
      '- Project: on',
    ]);
    expect(text).toContain(
      `Size: ${String(Buffer.byteLength(combinedFile()))} bytes, ${String(linesOf(combinedFile()))} lines.`,
    );
    expect(text).not.toContain('Above');
    expect(text).toBe(renderCombined(await client!.snapshot(), 'en'));
  });

  it('all levels off: the comment line, every level off; the lens says Turn on', async () => {
    for (const setting of Object.values(ENABLED_SETTINGS)) mock.settings.set(setting, false);
    write(storagePath('workspace.md'), 'WORKSPACE-TEXT');
    await create().prepare(true);
    const text = await document();
    expect(textBelowRule(text)).toBe(NO_INSTRUCTIONS);
    expect(textBelowRule(text)).toBe(combinedFile());
    expect(LEVELS.map((_level, index) => levelLine(text, index))).toEqual([
      '- Default: off',
      '- User: off',
      '- Workspace: off',
      '- Project: off',
    ]);
    expect(text).toContain(`Size: ${String(Buffer.byteLength(NO_INSTRUCTIONS))} bytes, 1 line.`);
    expect(lensList().filter((lens) => lens.command === COMMANDS.instructionsSetEnabled)).toEqual(
      LEVELS.map((level, index) => ({
        line: FIRST_LEVEL_LINE + index,
        title: 'Turn on',
        command: 'opencode.instructions.setEnabled',
        arguments: [level, true],
      })),
    );
  });

  it('a level that is on but has no text says so; the text of the others stays', async () => {
    rmSync(join(box, 'extension'), { recursive: true });
    mock.settings.set(SETTINGS.instructionsUser, 'USER-TEXT');
    await create().prepare(true);
    const text = await document();
    expect(levelLine(text, 0)).toBe('- Default: on, no text');
    expect(levelLine(text, 1)).toBe('- User: on');
    expect(levelLine(text, 2)).toBe('- Workspace: on, no text');
    expect(textBelowRule(text)).toBe('## VSCode client instructions: user\n\nUSER-TEXT\n');
    expect(textBelowRule(text)).toBe(combinedFile());
  });

  it('one level not trusted: the project level is left out and says why (FR-CFG-16)', async () => {
    write(join(root, PROJECT_FILE), 'PROJECT-TEXT');
    mock.trusted = false;
    await create().prepare(true);
    const text = await document();
    expect(levelLine(text, 3)).toBe('- Project: on, left out (workspace not trusted)');
    expect(text).not.toContain('PROJECT-TEXT');
    expect(textBelowRule(text)).toBe(combinedFile());
  });

  it('one level too large (above 128 KiB): left out and says why', async () => {
    write(storagePath('workspace.md'), 'x'.repeat(MAX_LEVEL_BYTES + 1));
    await create().prepare(true);
    const text = await document();
    expect(levelLine(text, 2)).toBe('- Workspace: on, left out (larger than 128 KB)');
    expect(text).not.toContain('xxxx');
    expect(textBelowRule(text)).toBe(combinedFile());
  });

  it('a level whose file cannot be read: left out and says why', async () => {
    // A folder where the project file should be.
    mkdirSync(join(root, PROJECT_FILE), { recursive: true });
    await create().prepare(true);
    const text = await document();
    expect(levelLine(text, 3)).toBe('- Project: on, left out (file cannot be read)');
    expect(textBelowRule(text)).toBe(combinedFile());
  });

  it('a level at the limit (128 KiB): equal to the file, byte for byte; the size and the large mark in the header', async () => {
    const line = `${'0123456789'.repeat(9)}\n`;
    const level = line.repeat(Math.floor(MAX_LEVEL_BYTES / line.length));
    expect(Buffer.byteLength(level)).toBeLessThanOrEqual(MAX_LEVEL_BYTES);
    write(storagePath('workspace.md'), level);
    await create().prepare(true);
    const text = await document();
    const file = combinedFile();
    expect(Buffer.byteLength(file)).toBeGreaterThan(MAX_LEVEL_BYTES - 1000);
    expect(textBelowRule(text)).toBe(file);
    expect(text).toMatch(
      /\nSize: 1\d\d(\.\d)? KB, 1,\d{3} lines\. Above 100 KB: a model with a small context may not take it\.\n/,
    );
    expect(LARGE_COMBINED_BYTES).toBe(100 * 1024);
  });

  it('the three levels at the limit (the user setting, the workspace and the project file): still the file, byte for byte, below 512 KiB', async () => {
    const line = `${'0123456789'.repeat(9)}\n`;
    const level = line.repeat(Math.floor(MAX_LEVEL_BYTES / line.length));
    write(storagePath('workspace.md'), level);
    write(join(root, PROJECT_FILE), level);
    mock.settings.set(SETTINGS.instructionsUser, level);
    await create().prepare(true);
    const text = await document();
    expect(Buffer.byteLength(combinedFile())).toBeGreaterThan(3 * 130 * 1000);
    expect(Buffer.byteLength(combinedFile())).toBeLessThan(OPENCODE_MAX_BYTES);
    expect(textBelowRule(text)).toBe(combinedFile());
    expect(text).toMatch(/\nSize: 3\d\d(\.\d)? KB, /);
    for (const index of [1, 2, 3]) expect(levelLine(text, index)).toMatch(/: on$/);
  });

  it('a default override at the limit with the three others at the limit: the project level is left out and says why', async () => {
    const level = `${'y'.repeat(MAX_LEVEL_BYTES - 1)}\n`;
    mock.settings.set(SETTINGS.instructionsDefaultOverride, level);
    mock.settings.set(SETTINGS.instructionsUser, level);
    write(storagePath('workspace.md'), level);
    write(join(root, PROJECT_FILE), level.replaceAll('y', 'p'));
    await create().prepare(true);
    const text = await document();
    expect(levelLine(text, 3)).toBe(
      '- Project: on, left out (all levels together larger than 512 KB)',
    );
    expect(Buffer.byteLength(combinedFile())).toBeLessThanOrEqual(OPENCODE_MAX_BYTES);
    expect(combinedFile()).not.toContain('pppp');
    expect(textBelowRule(text)).toBe(combinedFile());
  });

  it('a text that holds the rule itself: the first rule ends the header, the whole text is below it', async () => {
    mock.settings.set(SETTINGS.instructionsUser, `before${RULE}after${RULE}end`);
    await create().prepare(true);
    const text = await document();
    expect(textBelowRule(text)).toBe(combinedFile());
    expect(textBelowRule(text)).toContain(`before${RULE}after${RULE}end`);
  });

  // SPEC-CFG-06 AC-4
  it('the large mark appears only above 100 KB', async () => {
    mock.settings.set(SETTINGS.instructionsUser, 'x'.repeat(LARGE_COMBINED_BYTES - 1000));
    await create().prepare(true);
    expect(await document()).not.toContain('Above 100 KB');
    mock.settings.set(SETTINGS.instructionsUser, 'x'.repeat(LARGE_COMBINED_BYTES));
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await untilDocument((text) =>
      expect(text).toContain('Above 100 KB: a model with a small context may not take it.'),
    );
  });
});

describe('the combined view follows the writer', () => {
  it('a changed setting, a saved workspace file and a Git checkout change the document; the text always equals the file', async () => {
    await create().prepare(true);
    const changed = vi.fn<(uri: Uri) => void>();
    provider().onDidChange(changed);
    expect(textBelowRule(await document())).toBe(combinedFile());
    expect(changed).not.toHaveBeenCalled();

    mock.settings.set(SETTINGS.instructionsUser, 'USER-V1');
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await until(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(changed.mock.calls[0]?.[0].scheme).toBe(COMBINED_SCHEME);
    let text = await document();
    expect(text).toContain('USER-V1');
    expect(textBelowRule(text)).toBe(combinedFile());

    write(storagePath('workspace.md'), 'WORKSPACE-V1');
    mock.documentSaved.fire({ uri: Uri.file(storagePath('workspace.md')) });
    await until(() => expect(changed).toHaveBeenCalledTimes(2));
    expect(textBelowRule(await document())).toBe(combinedFile());

    write(join(root, PROJECT_FILE), 'PROJECT-V1');
    for (const watcher of mock.watchers) watcher.changed.fire(Uri.file(join(root, PROJECT_FILE)));
    await until(() => expect(changed).toHaveBeenCalledTimes(3));
    text = await document();
    expect(text).toContain('PROJECT-V1');
    expect(textBelowRule(text)).toBe(combinedFile());
  });

  // SPEC-CFG-06 AC-2
  it('a level turned off changes the header and the text; turned on again, both come back', async () => {
    mock.settings.set(SETTINGS.instructionsUser, 'USER-TEXT');
    await create().prepare(true);
    const changed = vi.fn<(uri: Uri) => void>();
    provider().onDidChange(changed);
    expect(levelLine(await document(), 1)).toBe('- User: on');
    mock.settings.set(SETTINGS.instructionsUserEnabled, false);
    mock.changeConfiguration(SETTINGS.instructionsUserEnabled);
    await until(() => expect(changed).toHaveBeenCalledTimes(1));
    let text = await document();
    expect(levelLine(text, 1)).toBe('- User: off');
    expect(text).not.toContain('USER-TEXT');
    expect(textBelowRule(text)).toBe(combinedFile());
    mock.settings.set(SETTINGS.instructionsUserEnabled, true);
    mock.changeConfiguration(SETTINGS.instructionsUserEnabled);
    await until(() => expect(changed).toHaveBeenCalledTimes(2));
    text = await document();
    expect(levelLine(text, 1)).toBe('- User: on');
    expect(textBelowRule(text)).toBe(combinedFile());
  });

  it('a state that changes with the same text still updates the header (an empty level turned off)', async () => {
    await create().prepare(true);
    const changed = vi.fn<(uri: Uri) => void>();
    provider().onDidChange(changed);
    expect(levelLine(await document(), 1)).toBe('- User: on, no text');
    const before = combinedFile();
    mock.settings.set(SETTINGS.instructionsUserEnabled, false);
    mock.changeConfiguration(SETTINGS.instructionsUserEnabled);
    await until(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(combinedFile()).toBe(before);
    expect(levelLine(await document(), 1)).toBe('- User: off');
  });

  // SPEC-CFG-06 AC-3
  describe('the workspace is trusted while the view is open', () => {
    it('the project level, left out before, is in the header and the text after, without opening the view again', async () => {
      write(join(root, PROJECT_FILE), 'PROJECT-TEXT');
      mock.trusted = false;
      await create().prepare(true);
      const changed = vi.fn<(uri: Uri) => void>();
      provider().onDidChange(changed);
      let text = await document();
      expect(levelLine(text, 3)).toBe('- Project: on, left out (workspace not trusted)');
      expect(text).not.toContain('PROJECT-TEXT');
      mock.grantTrust();
      await until(() => expect(changed).toHaveBeenCalledTimes(1));
      expect(changed.mock.calls[0]?.[0].scheme).toBe(COMBINED_SCHEME);
      text = await document();
      expect(levelLine(text, 3)).toBe('- Project: on');
      expect(text).toContain('PROJECT-TEXT');
      expect(textBelowRule(text)).toBe(combinedFile());
    });

    it('with no project file: the header follows (the project level no longer left out), the text below the rule stays', async () => {
      mock.trusted = false;
      await create().prepare(true);
      const changed = vi.fn<(uri: Uri) => void>();
      provider().onDidChange(changed);
      const before = await document();
      expect(levelLine(before, 3)).toBe('- Project: on, left out (workspace not trusted)');
      mock.grantTrust();
      await until(() => expect(changed).toHaveBeenCalledTimes(1));
      const after = await document();
      expect(levelLine(after, 3)).toBe('- Project: on, no text');
      expect(textBelowRule(after)).toBe(textBelowRule(before));
      expect(textBelowRule(after)).toBe(combinedFile());
    });

    it('all levels with text (the user setting, the workspace and a very large project file): the text below the rule is still the file', async () => {
      mock.settings.set(SETTINGS.instructionsUser, 'USER-TEXT');
      write(storagePath('workspace.md'), 'WORKSPACE-TEXT');
      write(join(root, PROJECT_FILE), 'p'.repeat(MAX_LEVEL_BYTES));
      mock.trusted = false;
      await create().prepare(true);
      const changed = vi.fn<(uri: Uri) => void>();
      provider().onDidChange(changed);
      expect(textBelowRule(await document())).not.toContain('ppp');
      mock.grantTrust();
      await until(() => expect(changed).toHaveBeenCalledTimes(1));
      const text = await document();
      expect(levelLine(text, 3)).toMatch(/^- Project: on/);
      expect(text).toContain('ppp');
      expect(textBelowRule(text)).toBe(combinedFile());
    });
  });

  it('nothing changed: no event; a write that finds the same file is no change', async () => {
    await create().prepare(true);
    const changed = vi.fn<(uri: Uri) => void>();
    provider().onDidChange(changed);
    await document();
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await client!.writer.writeNow();
    await client!.writer.writeNow();
    expect(changed).not.toHaveBeenCalled();
  });

  it('the lens follows the states: Turn off for a level that is on, Turn on after it was turned off', async () => {
    mock.settings.set(SETTINGS.instructionsUser, 'USER-TEXT');
    await create().prepare(true);
    const titles = () =>
      lensList()
        .filter((lens) => lens.command === COMMANDS.instructionsSetEnabled)
        .map((lens) => `${lens.title} ${JSON.stringify(lens.arguments)}`);
    await document();
    expect(titles()).toEqual([
      'Turn off ["default",false]',
      'Turn off ["user",false]',
      'Turn off ["workspace",false]',
      'Turn off ["project",false]',
    ]);
    mock.settings.set(SETTINGS.instructionsUserEnabled, false);
    mock.changeConfiguration(SETTINGS.instructionsUserEnabled);
    await untilDocument((text) => expect(levelLine(text, 1)).toBe('- User: off'));
    expect(titles()[1]).toBe('Turn on ["user",true]');
  });

  it('the document is made before any write: it writes the file first; the first snapshot fires no event', async () => {
    const one = create();
    const changed = vi.fn<(uri: Uri) => void>();
    provider().onDidChange(changed);
    const text = await document();
    expect(textBelowRule(text)).toBe(combinedFile());
    expect(text).toContain('SHIPPED');
    expect(changed).not.toHaveBeenCalled();
    expect(one.path).toBe(storagePath('combined.md'));
  });

  it("a failed write: the header says so and the text stays that of the write before; the warning is the writer's", async () => {
    mock.settings.set(SETTINGS.instructionsUser, 'USER-V1');
    const one = create();
    await one.prepare(true);
    const changed = vi.fn<(uri: Uri) => void>();
    provider().onDidChange(changed);
    await document();
    // A file where the folder of the combined file should be: the next write fails.
    rmSync(storagePath(), { recursive: true });
    write(storagePath(), 'in the way');
    mock.settings.set(SETTINGS.instructionsUser, 'USER-V2');
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await until(() => expect(changed).toHaveBeenCalled());
    const text = await document();
    expect(text).toMatch(
      /\nThe file could not be written: .+\. The agent reads the text of the write before\.\n/,
    );
    expect(textBelowRule(text)).toContain('USER-V1');
    expect(textBelowRule(text)).not.toContain('USER-V2');
  });

  it('a failed first write: no text, and the header says why', async () => {
    write(storagePath(), 'in the way');
    create();
    const text = await document();
    expect(text).toContain('The file could not be written:');
    expect(textBelowRule(text)).toBe('');
  });
});

describe('the document', () => {
  it('is a content provider of its own scheme (no file system provider: it cannot be saved), for its own scheme only', async () => {
    create();
    expect([...mock.contentProviders.keys()]).toEqual([COMBINED_SCHEME]);
    expect(combinedUri().toString()).toBe(`${COMBINED_SCHEME}:/combined.md`);
    expect(await provider().provideTextDocumentContent(Uri.file('/etc/passwd'))).toBe('');
    expect(provider().provideCodeLenses({ uri: Uri.file('/x') })).toEqual([]);
  });

  it('the command opens it in an editor (a preview)', async () => {
    create();
    await mock.commands.get(COMMANDS.instructionsShowCombined)?.();
    const shown = mock.shownDocuments[0] as unknown as { uri: Uri; getText(): string };
    expect(shown.uri.scheme).toBe(COMBINED_SCHEME);
    expect(textBelowRule(shown.getText())).toBe(combinedFile());
  });

  it('the command that cannot open it says so once and logs no text', async () => {
    create();
    mock.contentProviders.get(COMBINED_SCHEME)!.provideTextDocumentContent = () =>
      Promise.reject(new Error('broken'));
    await mock.commands.get(COMMANDS.instructionsShowCombined)?.();
    expect(mock.notifications.map(({ message }) => message)).toEqual([
      'The combined client instructions did not open.',
    ]);
  });

  it('the lens: Edit and Turn on/off on each level line, by the command IDs of the levels commands, with the level', async () => {
    await create().prepare(true);
    const text = await document();
    expect([COMMANDS.instructionsEdit, COMMANDS.instructionsSetEnabled]).toEqual([
      'opencode.instructions.edit',
      'opencode.instructions.setEnabled',
    ]);
    expect(lensList()).toEqual(
      LEVELS.flatMap((level, index) => [
        {
          line: FIRST_LEVEL_LINE + index,
          title: 'Edit',
          command: 'opencode.instructions.edit',
          arguments: [level],
        },
        {
          line: FIRST_LEVEL_LINE + index,
          title: 'Turn off',
          command: 'opencode.instructions.setEnabled',
          arguments: [level, false],
        },
      ]),
    );
    // The lines the lenses sit on are the level lines of the document.
    LEVELS.forEach((level, index) => {
      expect(
        levelLine(text, index)?.startsWith(`- ${level[0]?.toUpperCase()}${level.slice(1)}:`),
      ).toBe(true);
    });
  });

  it("the lens arguments are accepted by the levels commands (#393): Turn off writes the level's setting; Edit opens the level's editor; the tooltip says where the switch is saved", async () => {
    const flagWrites: { key: string; value: boolean | undefined; target: string }[] = [];
    const settings: Settings = {
      text: (key) => {
        const value = mock.settings.get(key);
        return typeof value === 'string' ? value : '';
      },
      write: () => Promise.resolve(),
      flag: (key) => mock.settings.get(key) !== false,
      below: () => true,
      writeFlag: (key, value, target) => {
        flagWrites.push({ key, value, target });
        return Promise.resolve();
      },
    };
    const one = create();
    const opened: string[] = [];
    disposables.push(
      ...registerInstructionCommands({
        instructions: one,
        storage: join(box, 'storage'),
        settings,
        logger: new Logger({
          trace: () => undefined,
          debug: (m) => lines.push(m),
          info: (m) => lines.push(m),
          warn: (m) => lines.push(m),
          error: (m) => lines.push(m),
        }),
        folders: () => [],
        open: (uri) => {
          opened.push(uri.toString());
          return Promise.resolve();
        },
      }),
    );
    await one.prepare(true);
    await document();
    mock.answer = (_message, items) => items.find((item) => typeof item === 'string');
    for (const lens of provider().provideCodeLenses({ uri: combinedUri() })) {
      const command = mock.commands.get(lens.command?.command ?? '');
      expect(command, lens.command?.command).toBeDefined();
      await command?.(...(lens.command?.arguments ?? []));
    }
    // Turn off for each level: the default and the user level in the user settings, the workspace
    // and the project level in the workspace settings.
    expect(flagWrites).toEqual([
      { key: ENABLED_SETTINGS.default, value: false, target: 'global' },
      { key: ENABLED_SETTINGS.user, value: false, target: 'global' },
      { key: ENABLED_SETTINGS.workspace, value: false, target: 'workspace' },
      { key: ENABLED_SETTINGS.project, value: false, target: 'workspace' },
    ]);
    // Edit for each level opened its editor; no instruction text in the log.
    expect(opened).toHaveLength(4);
    expect(opened[0]).toContain('opencode-instruction-settings:');
    expect(lines.join('\n')).not.toContain('SHIPPED');
    const tooltips = provider()
      .provideCodeLenses({ uri: combinedUri() })
      .map((lens) => lens.command?.tooltip);
    expect(tooltips).toEqual([
      undefined,
      'Turn off',
      undefined,
      'Turn off',
      undefined,
      'Turn off: saved in the workspace settings (.vscode/settings.json)',
      undefined,
      'Turn off: saved in the workspace settings (.vscode/settings.json)',
    ]);
  });

  it('logs hold no instruction text', async () => {
    write(storagePath('workspace.md'), 'WORKSPACE-SECRET-TEXT');
    write(join(root, PROJECT_FILE), 'PROJECT-SECRET-TEXT');
    mock.settings.set(SETTINGS.instructionsUser, 'USER-SECRET-TEXT');
    await create().prepare(true);
    await document();
    mock.settings.set(SETTINGS.instructionsUser, 'USER-SECRET-TEXT-2');
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await untilDocument((text) => expect(text).toContain('USER-SECRET-TEXT-2'));
    await mock.commands.get(COMMANDS.instructionsShowCombined)?.();
    expect(lines.join('\n')).not.toMatch(/SECRET-TEXT/);
    expect(lines.join('\n')).not.toContain('SHIPPED');
  });
});

describe('size and lines (0, 1, n, very large)', () => {
  it('counts the lines of a text: none for no text; a last line without a line end counts', () => {
    expect(linesOf('')).toBe(0);
    expect(linesOf('a')).toBe(1);
    expect(linesOf('a\n')).toBe(1);
    expect(linesOf('a\nb')).toBe(2);
    expect(linesOf('a\n\nb\n')).toBe(3);
    expect(linesOf('x\n'.repeat(10_000))).toBe(10_000);
  });

  it('bytes below 1 KB, then KB, then MB, in the display language', () => {
    expect(sizeText(0, 'en')).toBe('0 bytes');
    expect(sizeText(1, 'en')).toBe('1 byte');
    expect(sizeText(1023, 'en')).toBe('1,023 bytes');
    expect(sizeText(1024, 'en')).toBe('1 KB');
    expect(sizeText(1536, 'en')).toBe('1.5 KB');
    expect(sizeText(1536, 'de')).toBe('1,5 KB');
    expect(sizeText(1024 * 1024 - 1, 'en')).toBe('1,024 KB');
    expect(sizeText(1024 * 1024, 'en')).toBe('1 MB');
    expect(sizeText(10 * 1024 * 1024 + 512 * 1024, 'de')).toBe('10,5 MB');
    expect(sizeText(5, 'not a language')).toBe('5 bytes');
  });

  it('1 line and n lines in the header; 0 lines never (the comment line is 1)', async () => {
    for (const setting of Object.values(ENABLED_SETTINGS)) mock.settings.set(setting, false);
    await create().prepare(true);
    expect(await document()).toContain(
      `Size: ${String(Buffer.byteLength(NO_INSTRUCTIONS))} bytes, 1 line.`,
    );
    mock.settings.set(SETTINGS.instructionsUserEnabled, true);
    mock.settings.set(SETTINGS.instructionsUser, 'x\n'.repeat(10_000));
    mock.changeConfiguration(SETTINGS.instructionsUser);
    await untilDocument((text) => expect(text).toMatch(/Size: [\d.]+ KB, 10,\d{3} lines\./));
  });
});
