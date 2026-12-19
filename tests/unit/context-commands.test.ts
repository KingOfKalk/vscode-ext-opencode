// SPEC-CHAT-09, SPEC-CHAT-19 (#168): Send to OpenCode, Fix with OpenCode and the `+` of the input
// box, with the stand-in `vscode` over a real workspace folder on disk (the resolver of
// chat/files.ts checks every path).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import {
  type ContextTargets,
  contextHost,
  FixWithOpenCodeProvider,
  fixText,
  forgetIgnoreFailures,
  IGNORE_CHECK_TIMEOUT_MS,
  MAX_FIX_DIAGNOSTICS,
  MAX_FIX_MESSAGE_LENGTH,
  prepareSend,
  recheckContext,
  refusedWarning,
  registerContextCommands,
  relativeLabel,
  stayedWarning,
} from '../../src/chat/contextCommands';
import { type ActionClient, ChatActionRunner } from '../../src/chat/actions';
import type { ContextItem } from '../../src/chat/protocol';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';
import { COMMANDS } from '../../src/ids';
import {
  type FakeDiagnostic,
  type FakeSelection,
  type FakeTextEditor,
  mock,
  Uri,
  workspace as vscodeWorkspace,
} from './vscode-mock';

/**
 * Every call of these `node:fs/promises` functions by the code under test, with its first argument
 * (#168 verification review): the paths the checks touch, whatever API they use.
 */
const fsCalls = vi.hoisted(() => [] as { name: string; path: string }[]);
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const counted =
    (name: string, fn: (...args: never[]) => unknown) =>
    (...args: unknown[]): unknown => {
      fsCalls.push({ name, path: String(args[0]) });
      return (fn as (...all: unknown[]) => unknown)(...args);
    };
  return {
    ...actual,
    lstat: counted('lstat', actual.lstat),
    stat: counted('stat', actual.stat),
    realpath: counted('realpath', actual.realpath),
    opendir: counted('opendir', actual.opendir),
    readlink: counted('readlink', actual.readlink),
  };
});

const run = (command: string, ...args: unknown[]) => {
  const handler = mock.commands.get(command);
  if (!handler) throw new Error(`${command} is not registered`);
  return handler(...args);
};

/** A selection by lines and characters from 0, as VS Code has them. */
const selection = (
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
): FakeSelection => ({
  start: { line: startLine, character: startCharacter },
  end: { line: endLine, character: endCharacter },
  isEmpty: startLine === endLine && startCharacter === endCharacter,
});

const diagnostic = (start: number, end: number, message: string): FakeDiagnostic => ({
  range: { start: { line: start }, end: { line: end } },
  message,
});

describe('Send to OpenCode (SPEC-CHAT-09, SPEC-CHAT-19)', () => {
  let root: string;
  let work: string;
  let outside: string;
  let chats: ContextTargets & {
    addContext: Mock<(sessionID: string, items: readonly ContextItem[], text?: string) => boolean>;
    recent: string | undefined;
    active: string | undefined;
  };
  let newSession: Mock<() => Promise<string | undefined>>;
  let debug: Mock<(message: string) => void>;

  const file = (...parts: string[]) => path.join(work, ...parts);
  const uriOf = (p: string, lines?: string) => `${pathToFileURL(p).href}${lines ?? ''}`;
  const editor = (p: string, selections: FakeSelection[], extra: Partial<FakeTextEditor> = {}) => {
    const document = {
      uri: Uri.file(p),
      isDirty: false,
      isClosed: false,
      getText: () => '',
    };
    const created: FakeTextEditor = {
      document,
      selection: selections[0] ?? selection(0, 0, 0, 0),
      selections: selections.length > 0 ? selections : [selection(0, 0, 0, 0)],
      ...extra,
    };
    return created;
  };
  const added = () => chats.addContext.mock.calls;
  const warnings = () =>
    mock.notifications.filter((note) => note.kind === 'warning').map((note) => note.message);

  beforeEach(() => {
    mock.reset();
    forgetIgnoreFailures();
    fsCalls.length = 0;
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'oc-context-')));
    work = path.join(root, 'work');
    outside = path.join(root, 'outside');
    mkdirSync(path.join(work, 'src', 'sub'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(path.join(work, 'src', 'a.ts'), 'one\ntwo\nthree\n');
    writeFileSync(path.join(work, 'src', 'my file Ü.ts'), 'x');
    writeFileSync(path.join(work, '.env'), 'TOKEN=x\n');
    writeFileSync(path.join(work, 'big.bin'), Buffer.alloc(2 * 1024 * 1024));
    writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(work, 'leak.txt'));
    mock.folders = [{ uri: { scheme: 'file', fsPath: work } }];
    mock.directories.add(path.join(work, 'src'));
    chats = {
      recent: 'ses_a',
      active: undefined,
      get recentSessionID() {
        return this.recent;
      },
      get activeSessionID() {
        return this.active;
      },
      addContext: vi.fn(() => true),
    };
    newSession = vi.fn(() => Promise.resolve('ses_new'));
    debug = vi.fn();
    registerContextCommands({ chats, newSession, logger: { debug } });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('registers the four commands and the quick fix for files', () => {
    expect([...mock.commands.keys()].sort()).toEqual(
      [
        COMMANDS.chatAddContext,
        COMMANDS.fixWithOpenCode,
        COMMANDS.sendSelection,
        COMMANDS.sendToOpenCode,
      ].sort(),
    );
    expect(mock.codeActionProviders).toHaveLength(1);
    expect(mock.codeActionProviders[0]?.selector).toEqual({ scheme: 'file' });
  });

  describe('opencode.sendSelection', () => {
    it('without an editor, or of a file not on disk, says so and adds nothing', async () => {
      await run(COMMANDS.sendSelection);
      mock.activeTextEditor = editor('Untitled-1', []);
      mock.activeTextEditor.document.uri = new Uri('Untitled-1', '', 'untitled');
      await run(COMMANDS.sendSelection);
      expect(mock.notifications.map((note) => note.kind)).toEqual(['info', 'warning']);
      expect(added()).toEqual([]);
    });

    it('adds the lines of a selection; one that ends at the start of a line leaves it out', async () => {
      mock.activeTextEditor = editor(file('src', 'a.ts'), [selection(2, 4, 10, 0)]);
      await run(COMMANDS.sendSelection);
      expect(added()).toEqual([
        [
          'ses_a',
          [
            {
              kind: 'selection',
              uri: uriOf(file('src', 'a.ts')),
              label: 'src/a.ts',
              start: 3,
              end: 10,
            },
          ],
          undefined,
        ],
      ]);
      expect(newSession).not.toHaveBeenCalled();
    });

    it('adds n selections each, and the file without one', async () => {
      mock.activeTextEditor = editor(file('src', 'a.ts'), [
        selection(0, 0, 0, 3),
        selection(4, 0, 6, 2),
      ]);
      await run(COMMANDS.sendSelection);
      mock.activeTextEditor = editor(file('src', 'a.ts'), []);
      await run(COMMANDS.sendSelection);
      expect(added().map(([, items]) => items.map((item) => item.kind))).toEqual([
        ['selection', 'selection'],
        ['file'],
      ]);
      expect(added()[0]?.[1]).toMatchObject([
        { start: 1, end: 1 },
        { start: 5, end: 7 },
      ]);
    });

    // SPEC-CHAT-09 AC-2
    it('opens a new session without a chat editor, or when the recent one closed', async () => {
      mock.activeTextEditor = editor(file('src', 'a.ts'), []);
      chats.recent = undefined;
      await run(COMMANDS.sendSelection);
      chats.recent = 'ses_closed';
      chats.addContext.mockImplementation((sessionID) => sessionID !== 'ses_closed');
      await run(COMMANDS.sendSelection);
      expect(newSession).toHaveBeenCalledTimes(2);
      expect(added().map(([sessionID]) => sessionID)).toEqual(['ses_new', 'ses_closed', 'ses_new']);
      // No session could be created: nothing is added.
      newSession.mockResolvedValueOnce(undefined);
      chats.recent = undefined;
      chats.addContext.mockClear();
      await run(COMMANDS.sendSelection);
      expect(added()).toEqual([]);
    });

    it('marks a file with unsaved changes', async () => {
      mock.activeTextEditor = editor(file('src', 'a.ts'), []);
      mock.textDocuments = [
        {
          uri: Uri.file(file('src', 'a.ts')),
          isDirty: true,
          isClosed: false,
          getText: () => 'new',
        },
      ];
      await run(COMMANDS.sendSelection);
      expect(added()[0]?.[1]).toEqual([
        { kind: 'file', uri: uriOf(file('src', 'a.ts')), label: 'src/a.ts', unsaved: true },
      ]);
    });
  });

  describe('opencode.sendToOpenCode', () => {
    // SPEC-CHAT-19 AC-2
    it('adds the files and folders of an Explorer selection, names with spaces and non-ASCII', async () => {
      const a = Uri.file(file('src', 'a.ts'));
      await run(COMMANDS.sendToOpenCode, a, [
        a,
        Uri.file(file('src')),
        Uri.file(file('src', 'my file Ü.ts')),
      ]);
      expect(added()).toEqual([
        [
          'ses_a',
          [
            { kind: 'file', uri: uriOf(file('src', 'a.ts')), label: 'src/a.ts' },
            { kind: 'folder', uri: uriOf(file('src')), label: 'src/' },
            { kind: 'file', uri: uriOf(file('src', 'my file Ü.ts')), label: 'src/my file Ü.ts' },
          ],
          undefined,
        ],
      ]);
      expect(warnings()).toEqual([]);
      expect(JSON.stringify(debug.mock.calls)).not.toContain('a.ts');
    });

    it('adds the clicked file alone, or the active editor’s file without one; says so without either', async () => {
      await run(COMMANDS.sendToOpenCode, Uri.file(file('src', 'a.ts')));
      mock.activeTextEditor = editor(file('.env'), []);
      await run(COMMANDS.sendToOpenCode);
      mock.activeTextEditor = undefined;
      await run(COMMANDS.sendToOpenCode);
      expect(added().map(([, items]) => items.map((item) => item.label))).toEqual([
        ['src/a.ts'],
        ['.env'],
      ]);
      expect(mock.notifications.map((note) => note.kind)).toEqual(['info']);
    });

    // SPEC-CHAT-19 AC-3
    it('refuses a link out of the workspace, a file outside it, one too large and one not on disk', async () => {
      await run(COMMANDS.sendToOpenCode, undefined, [
        Uri.file(file('leak.txt')),
        Uri.file(path.join(outside, 'secret.txt')),
        Uri.file(file('big.bin')),
        new Uri('Untitled-1', '', 'untitled'),
      ]);
      expect(added()).toEqual([]);
      expect(newSession).not.toHaveBeenCalled();
      expect(warnings()).toEqual([
        'Only files on disk can be sent to OpenCode. Save this one first.',
        '3 items were not added. The first: leak.txt is no file or folder in the workspace. Only those can be sent to OpenCode.',
      ]);
      // One refused alone is named.
      mock.notifications.length = 0;
      await run(COMMANDS.sendToOpenCode, Uri.file(file('big.bin')));
      expect(warnings()).toEqual(['big.bin is larger than 1 MB. Send some lines of it instead.']);
    });

    it('marks what the ignore rules of the repository match (FR-CTX-07); without Git, no badge', async () => {
      await run(COMMANDS.sendToOpenCode, Uri.file(file('.env')));
      mock.gitIgnored = new Set([file('.env')]);
      await run(COMMANDS.sendToOpenCode, undefined, [
        Uri.file(file('.env')),
        Uri.file(file('src', 'a.ts')),
      ]);
      expect(added().map(([, items]) => items)).toEqual([
        [{ kind: 'file', uri: uriOf(file('.env')), label: '.env', sensitive: true }],
        [
          { kind: 'file', uri: uriOf(file('.env')), label: '.env', ignored: true, sensitive: true },
          { kind: 'file', uri: uriOf(file('src', 'a.ts')), label: 'src/a.ts' },
        ],
      ]);
    });

    it('a link in the workspace: badged by its target, and nothing of a .git folder goes (#169)', async () => {
      mkdirSync(file('.git'));
      writeFileSync(file('.git', 'config'), '[remote "origin"]\n');
      symlinkSync(file('.env'), file('notes.txt'));
      symlinkSync(file('.git'), file('cfg'));
      mock.gitIgnored = new Set([file('.env')]);
      await run(COMMANDS.sendToOpenCode, Uri.file(file('notes.txt')));
      expect(added()).toEqual([
        [
          'ses_a',
          [
            {
              kind: 'file',
              uri: uriOf(file('notes.txt')),
              label: 'notes.txt',
              ignored: true,
              sensitive: true,
            },
          ],
          undefined,
        ],
      ]);
      expect(mock.gitAsked.flat()).toContain(file('.env'));
      for (const target of [file('cfg', 'config'), file('.git', 'config'), file('cfg')]) {
        mock.notifications.length = 0;
        await run(COMMANDS.sendToOpenCode, Uri.file(target));
        expect(warnings()).toEqual([
          `${path.relative(work, target).split(path.sep).join('/')}${target === file('cfg') ? '/' : ''} is in the .git folder of a repository. It is not sent to OpenCode.`,
        ]);
      }
      expect(added()).toHaveLength(1);
    });

    it('a file beyond a linked folder, with an ignored file: both badged, Git asked nothing beyond the link (#169)', async () => {
      symlinkSync(file('src'), file('lnk'));
      mock.gitIgnored = new Set([file('src', 'a.ts'), file('.env')]);
      // As `git check-ignore`: a batch with a path beyond a link fails as a whole.
      const beyond = `${file('lnk')}${path.sep}`;
      mock.gitRefuses = (asked) => asked.startsWith(beyond);
      await run(COMMANDS.sendToOpenCode, undefined, [
        Uri.file(file('lnk', 'a.ts')),
        Uri.file(file('.env')),
      ]);
      expect(added()[0]?.[1]).toEqual([
        { kind: 'file', uri: uriOf(file('lnk', 'a.ts')), label: 'lnk/a.ts', ignored: true },
        { kind: 'file', uri: uriOf(file('.env')), label: '.env', ignored: true, sensitive: true },
      ]);
      expect(mock.gitAsked.flat().filter((asked) => asked.startsWith(beyond))).toEqual([]);
      expect(mock.gitAsked).toHaveLength(1);
    });

    it('checks at most 100 of a very large selection and says how many did not go', async () => {
      const many = Array.from({ length: 150 }, (_, index) => {
        const name = file('src', 'sub', `f${String(index)}.ts`);
        writeFileSync(name, '');
        return Uri.file(name);
      });
      await run(COMMANDS.sendToOpenCode, many[0], many);
      expect(added()[0]?.[1]).toHaveLength(100);
      expect(warnings()).toEqual([
        'At most 100 context items go with one message; 50 were not added.',
      ]);
    });

    it('labels a path by its workspace folder in a multi-root workspace', async () => {
      mock.folders = [
        { uri: { scheme: 'file', fsPath: work } },
        { name: 'other', uri: { scheme: 'file', fsPath: outside } },
      ];
      await run(COMMANDS.sendToOpenCode, undefined, [
        Uri.file(file('src', 'a.ts')),
        Uri.file(path.join(outside, 'secret.txt')),
      ]);
      expect(added()[0]?.[1].map((item) => item.label)).toEqual([
        'work/src/a.ts',
        'other/secret.txt',
      ]);
      expect(relativeLabel(work)).toBe('work');
      expect(relativeLabel('/elsewhere/x.ts')).toBe('/elsewhere/x.ts');
    });
  });

  describe('opencode.fixWithOpenCode', () => {
    // SPEC-CHAT-19 AC-1
    it('from the quick fix: the lines as a chip and "Fix: …" in the draft, not sent', async () => {
      await run(COMMANDS.fixWithOpenCode, Uri.file(file('src', 'a.ts')).toString(), 2, 3, [
        'Cannot find name x.',
      ]);
      expect(added()).toEqual([
        [
          'ses_a',
          [
            {
              kind: 'selection',
              uri: uriOf(file('src', 'a.ts')),
              label: 'src/a.ts',
              start: 2,
              end: 3,
            },
          ],
          'Fix: Cannot find name x.',
        ],
      ]);
    });

    it('from the Command Palette: the selection and the diagnostics on it', async () => {
      mock.activeTextEditor = editor(file('src', 'a.ts'), [selection(1, 0, 2, 5)]);
      mock.diagnostics.set(file('src', 'a.ts'), [
        diagnostic(0, 0, 'before'),
        diagnostic(1, 1, 'first'),
        diagnostic(2, 4, 'second'),
      ]);
      await run(COMMANDS.fixWithOpenCode);
      expect(added()[0]?.[1]).toMatchObject([{ kind: 'selection', start: 2, end: 5 }]);
      expect(added()[0]?.[2]).toBe('Fix:\n- first\n- second');
      // Without a diagnostic: the selection, and "Fix: " to type after.
      mock.diagnostics.clear();
      await run(COMMANDS.fixWithOpenCode);
      expect(added()[1]?.[1]).toMatchObject([{ start: 2, end: 3 }]);
      expect(added()[1]?.[2]).toBe('Fix: ');
    });

    it('checks the arguments of any caller: bad ones fall back to the active editor', async () => {
      await run(COMMANDS.fixWithOpenCode, 'x', 0, 3, []);
      await run(COMMANDS.fixWithOpenCode, Uri.file(file('src', 'a.ts')).toString(), 5, 2, []);
      expect(added()).toEqual([]);
      expect(mock.notifications.map((note) => note.kind)).toEqual(['info', 'info']);
      // A path outside the workspace: refused, but the text still goes in.
      await run(
        COMMANDS.fixWithOpenCode,
        Uri.file(path.join(outside, 'secret.txt')).toString(),
        1,
        1,
        ['x'],
      );
      expect(added()).toEqual([['ses_a', [], 'Fix: x']]);
    });
  });

  describe('opencode.chat.addContext (the + of the input box)', () => {
    it('without a chat editor says so', async () => {
      await run(COMMANDS.chatAddContext);
      expect(mock.notifications.map((note) => note.kind)).toEqual(['info']);
      expect(mock.quickPicks).toEqual([]);
    });

    it('offers files and folders, the selection of the last text editor, and the open editors', async () => {
      const last = editor(file('src', 'a.ts'), [selection(2, 0, 4, 1)]);
      mock.visibleTextEditors = [last];
      mock.activeEditorChanged.fire(last);
      mock.pick = (items) => items.find((item) => (item as { id?: string }).id === 'selection');
      await run(COMMANDS.chatAddContext, 'ses_b');
      const entries = mock.quickPicks[0]?.items as { id: string; description?: string }[];
      expect(entries.map((entry) => entry.id)).toEqual(['files', 'selection', 'editors']);
      expect(entries[1]?.description).toBe('src/a.ts:3-5');
      expect(added()).toEqual([
        [
          'ses_b',
          [
            {
              kind: 'selection',
              uri: uriOf(file('src', 'a.ts')),
              label: 'src/a.ts',
              start: 3,
              end: 5,
            },
          ],
          undefined,
        ],
      ]);
    });

    it('without a shown text editor with a selection, offers no Selection', async () => {
      chats.active = 'ses_a';
      mock.activeEditorChanged.fire(editor(file('src', 'a.ts'), [selection(2, 0, 4, 1)]));
      await run(COMMANDS.chatAddContext);
      const entries = mock.quickPicks[0]?.items as { id: string }[];
      expect(entries.map((entry) => entry.id)).toEqual(['files', 'editors']);
      expect(added()).toEqual([]);
    });

    it('"Files and Folders...": the files of the workspace and their folders, several picked', async () => {
      chats.active = 'ses_a';
      mock.files = [
        Uri.file(file('src', 'a.ts')),
        Uri.file(file('src', 'sub', 'b.ts')),
        Uri.file(file('.env')),
      ];
      writeFileSync(file('src', 'sub', 'b.ts'), '');
      let call = 0;
      mock.pick = (items) => {
        call++;
        if (call === 1) return items[0];
        return (items as { label: string }[]).filter(
          (item) => item.label.endsWith(' src/sub/') || item.label.endsWith(' .env'),
        );
      };
      await run(COMMANDS.chatAddContext);
      const labels = (mock.quickPicks[1]?.items as { label: string }[]).map((item) => item.label);
      expect(labels).toEqual(
        expect.arrayContaining([
          '$(folder) work/',
          '$(folder) src/',
          '$(folder) src/sub/',
          '$(file) src/a.ts',
          '$(file) src/sub/b.ts',
          '$(file) .env',
        ]),
      );
      expect(labels).toHaveLength(6);
      expect(
        added()[0]?.[1]
          .map((item) => item.label)
          .sort(),
      ).toEqual(['.env', 'src/sub/']);
    });

    // SPEC-CHAT-19 AC-4
    it('"Open Editors...": the files of the text tabs, each once; none says so', async () => {
      chats.active = 'ses_a';
      mock.pick = (items) => items.find((item) => (item as { id?: string }).id === 'editors');
      await run(COMMANDS.chatAddContext);
      expect(mock.notifications.map((note) => note.message)).toEqual([
        'No file is open in an editor.',
      ]);
      mock.tabs = [
        Uri.file(file('src', 'a.ts')),
        Uri.file(file('src', 'a.ts')),
        new Uri('Untitled-1', '', 'untitled'),
        Uri.file(file('.env')),
      ];
      let call = 0;
      mock.pick = (items) => {
        call++;
        return call === 1
          ? items.find((item) => (item as { id?: string }).id === 'editors')
          : items;
      };
      await run(COMMANDS.chatAddContext);
      expect(added()[0]?.[1].map((item) => item.label)).toEqual(['src/a.ts', '.env']);
    });

    it('a Quick Pick closed adds nothing', async () => {
      chats.active = 'ses_a';
      await run(COMMANDS.chatAddContext);
      expect(added()).toEqual([]);
    });
  });

  describe('security review fixes (#168)', () => {
    /** UNC and device paths, a link to a share, a link out of the workspace, a file outside it. */
    const refusedPaths = () => [
      '//server/share/a.ts',
      '//server/share',
      '\\\\server\\share\\a.ts',
      '//?/C:/x.ts',
      '\\\\.\\pipe\\x',
      file('share-link'),
      file('leak.txt'),
      path.join(outside, 'secret.txt'),
      outside,
    ];
    /** The file system calls that named a path under the share or outside the workspace. */
    const touched = () =>
      fsCalls.filter(
        ({ path: called }) =>
          /server[\\/]share|[\\/][?.][\\/]/.test(called) ||
          called.startsWith('//') ||
          called.startsWith('\\\\') ||
          called === outside ||
          called.startsWith(`${outside}${path.sep}`),
      );

    beforeEach(() => {
      symlinkSync('//server/share/notes', file('share-link'));
    });

    it('takes file or folder from the resolver, never from a stat of the URI: UNC paths and links to a share are refused untouched', async () => {
      const stat = vi.spyOn(vscodeWorkspace.fs, 'stat');
      await run(COMMANDS.sendToOpenCode, undefined, [
        Uri.file(file('src')),
        Uri.file('//server/share/a.ts'),
        Uri.file('\\\\server\\share\\a.ts'),
        Uri.file(file('share-link')),
        Uri.file(path.join(outside, 'secret.txt')),
      ]);
      expect(stat).not.toHaveBeenCalled();
      expect(added()[0]?.[1]).toEqual([{ kind: 'folder', uri: uriOf(file('src')), label: 'src/' }]);
      expect(warnings()).toEqual([
        expect.stringMatching(
          /^4 items were not added\. The first: .* is no file or folder in the workspace/,
        ),
      ]);
      // No document of a refused path is opened either.
      expect(mock.openedFiles).toEqual([]);
      // Nothing under the share or outside the workspace reached the file system: no lstat, stat,
      // realpath, opendir or readlink (the mock of node:fs/promises sees every call).
      expect(touched()).toEqual([]);
      // The mock sees the calls: the folder in the workspace was walked.
      expect(
        fsCalls.some(({ name, path: called }) => name === 'lstat' && called === file('src')),
      ).toBe(true);
    });

    it('check() of the host touches nothing under a share or outside the workspace (0, 1 and 9 paths)', async () => {
      const host = contextHost();
      // 0: nothing asked, nothing touched.
      expect(touched()).toEqual([]);
      // 1 in the workspace: found, walked.
      expect((await host.check(file('src', 'a.ts'), 'file'))?.path).toBe(file('src', 'a.ts'));
      expect(fsCalls.filter(({ name }) => name === 'lstat').length).toBeGreaterThan(0);
      // n refused ones, as a file and as a folder.
      for (const refused of refusedPaths()) {
        for (const kind of ['file', 'folder'] as const) {
          expect(await host.check(refused, kind), `${refused} ${kind}`).toBeUndefined();
        }
      }
      expect(touched()).toEqual([]);
    });

    it('a send and the other commands touch nothing under a share or outside the workspace either', async () => {
      const items: ContextItem[] = [
        { kind: 'file', uri: 'file:////server/share/a.ts', label: 'a.ts' },
        { kind: 'folder', uri: 'file:////server/share', label: 'share/' },
        { kind: 'selection', uri: 'file:////server/share/a.ts', label: 'a.ts', start: 1, end: 2 },
        { kind: 'file', uri: uriOf(path.join(outside, 'secret.txt')), label: 'secret.txt' },
        { kind: 'folder', uri: uriOf(outside), label: 'outside/' },
        { kind: 'file', uri: uriOf(file('leak.txt')), label: 'leak.txt' },
        { kind: 'folder', uri: uriOf(file('share-link')), label: 'share-link/' },
      ];
      for (const item of items) {
        for (const inline of [true, false]) {
          const result = await prepareSend('Look', [item], { inline });
          expect(result.ok, `${item.label} ${String(inline)}`).toBe(false);
        }
      }
      // Send Selection in an editor of such a path, and Fix with OpenCode on one.
      for (const refused of refusedPaths()) {
        mock.activeTextEditor = editor(refused, [selection(0, 0, 1, 0)]);
        await run(COMMANDS.sendSelection);
        await run(COMMANDS.fixWithOpenCode, Uri.file(refused).toString(), 1, 1, ['x']);
      }
      // No chip (Fix with OpenCode still puts its text into the draft).
      expect(added().flatMap(([, chipsAdded]) => chipsAdded)).toEqual([]);
      expect(mock.openedFiles).toEqual([]);
      expect(touched()).toEqual([]);
    });

    it('measures a selection by its lines: lines 3 to 10 of a 2 MB file are added while it is open, and refused unopened', async () => {
      const big = file('big.log');
      const text = Array.from(
        { length: 40_000 },
        (_, index) => `${String(index + 1)} ${'x'.repeat(50)}`,
      ).join('\n');
      writeFileSync(big, text);
      mock.activeTextEditor = editor(big, [selection(2, 0, 10, 0)]);
      mock.textDocuments = [
        { uri: Uri.file(big), isDirty: false, isClosed: false, getText: () => text },
      ];
      await run(COMMANDS.sendSelection);
      expect(added()[0]?.[1]).toEqual([
        { kind: 'selection', uri: uriOf(big), label: 'big.log', start: 3, end: 10 },
      ]);
      expect(warnings()).toEqual([]);
      // Not open: past 1 MB on disk it is not opened as a document (VS Code would read all of it).
      mock.textDocuments = [];
      await run(COMMANDS.sendSelection);
      expect(mock.openedFiles).toEqual([]);
      expect(added()).toHaveLength(1);
      expect(warnings()).toEqual([
        'big.log is larger than 1 MB and not open in an editor. Open it to send lines of it.',
      ]);
      // The same at send.
      expect(
        await prepareSend(
          'Look',
          [{ kind: 'selection', uri: uriOf(big), label: 'big.log', start: 3, end: 10 }],
          { inline: true },
        ),
      ).toEqual({
        ok: false,
        error:
          'big.log is larger than 1 MB and not open in an editor. Open it to send lines of it.',
      });
      // A small file that is not open is opened (0, 1 lines; and the stat names the checked path).
      const small = file('small.ts');
      writeFileSync(small, 'one\n');
      mock.activeTextEditor = editor(small, [selection(0, 0, 0, 3)]);
      await run(COMMANDS.sendSelection);
      expect(mock.openedFiles).toEqual([small]);
      expect(fsCalls).toContainEqual({ name: 'stat', path: small });
      expect(added()).toHaveLength(2);
      // The whole big file is still refused.
      mock.notifications.length = 0;
      await run(COMMANDS.sendToOpenCode, Uri.file(big));
      expect(warnings()).toEqual(['big.log is larger than 1 MB. Send some lines of it instead.']);
    });

    it('the ignore check gives up after 3 s, also while the Git extension activates', async () => {
      mock.gitHangs = true;
      const started = Date.now();
      await run(COMMANDS.sendToOpenCode, Uri.file(file('src', 'a.ts')));
      expect(Date.now() - started).toBeLessThan(IGNORE_CHECK_TIMEOUT_MS + 2000);
      expect(added()[0]?.[1]).toEqual([
        { kind: 'file', uri: uriOf(file('src', 'a.ts')), label: 'src/a.ts' },
      ]);
    }, 15_000);

    it('marks an ignored folder: it is asked by its path, Git finds it is a folder', async () => {
      mock.gitIgnored = new Set([file('src')]);
      await run(COMMANDS.sendToOpenCode, Uri.file(file('src')));
      expect(added()[0]?.[1]).toEqual([
        { kind: 'folder', uri: uriOf(file('src')), label: 'src/', ignored: true },
      ]);
    });

    it('"Files and Folders..." with 0 files says so instead of an empty Quick Pick', async () => {
      chats.active = 'ses_a';
      mock.files = [];
      mock.pick = (items) => items[0];
      await run(COMMANDS.chatAddContext);
      expect(mock.quickPicks).toHaveLength(1);
      expect(mock.notifications).toContainEqual(
        expect.objectContaining({ kind: 'info', message: 'The workspace has no files to add.' }),
      );
      expect(added()).toEqual([]);
    });

    it('labels a name that starts with .. inside the workspace by its relative path', () => {
      expect(relativeLabel(file('..hidden.ts'))).toBe('..hidden.ts');
      expect(relativeLabel(file('src', '..', '..', 'outside', 'x.ts'))).toBe(
        path.join(root, 'outside', 'x.ts'),
      );
    });
  });

  describe('recheckContext (#206, #194)', () => {
    const fileItem = (p: string, label: string, extra: Partial<ContextItem> = {}): ContextItem =>
      ({ kind: 'file', uri: uriOf(p), label, ...extra }) as ContextItem;
    const NOT_IN_WORKSPACE =
      ' is no file or folder in the workspace. Only those can be sent to OpenCode.';

    it('0 items: nothing in, nothing out', async () => {
      expect(await recheckContext([])).toEqual({ moved: [], failed: [] });
    });

    it('1 item: a new copy as an add makes it, with the item it came from', async () => {
      const item = fileItem(file('src', 'a.ts'), 'stale label');
      const result = await recheckContext([item]);
      expect(result.moved).toEqual([
        { item: fileItem(file('src', 'a.ts'), 'src/a.ts'), from: item },
      ]);
      expect(result.moved[0]?.from).toBe(item);
      expect(result.failed).toEqual([]);
    });

    it('100 items: all pass, in order', async () => {
      mkdirSync(file('many'));
      const items = Array.from({ length: 100 }, (_, index) => {
        const name = `f${String(index)}.ts`;
        writeFileSync(file('many', name), String(index));
        return fileItem(file('many', name), `many/${name}`);
      });
      const result = await recheckContext(items);
      expect(result.moved.map((one) => one.item)).toEqual(items);
      expect(result.moved.map((one) => one.from)).toEqual(items);
      expect(result.failed).toEqual([]);
    });

    it('keeps the order of items and failures: agents pass, a file that is gone or now too large fails', async () => {
      const agent: ContextItem = { kind: 'agent', name: 'reviewer', label: '@reviewer' };
      const lines: ContextItem = {
        kind: 'selection',
        uri: uriOf(file('src', 'a.ts')),
        label: 'src/a.ts',
        start: 1,
        end: 2,
      };
      const gone = fileItem(file('src', 'gone.ts'), 'src/gone.ts');
      const large = fileItem(file('big.bin'), 'big.bin');
      const folder: ContextItem = { kind: 'folder', uri: uriOf(file('src')), label: 'src/' };
      const ok = fileItem(file('src', 'a.ts'), 'src/a.ts');
      const result = await recheckContext([agent, gone, lines, large, folder, ok]);
      expect(result.moved).toEqual(
        [agent, lines, folder, ok].map((item) => ({ item, from: item })),
      );
      expect(result.failed).toEqual([
        { item: gone, error: `src/gone.ts${NOT_IN_WORKSPACE}` },
        { item: large, error: 'big.bin is larger than 1 MB. Send some lines of it instead.' },
      ]);
    });

    it('a file that is ignored now gets its badge, and loses it when it is not', async () => {
      mock.gitIgnored = new Set([file('.env')]);
      const result = await recheckContext([fileItem(file('.env'), '.env')]);
      expect(result.moved.map((one) => one.item)).toEqual([
        fileItem(file('.env'), '.env', { ignored: true, sensitive: true }),
      ]);
      mock.gitIgnored = new Set();
      const again = await recheckContext(result.moved.map((one) => one.item));
      expect(again.moved.map((one) => one.item)).toEqual([
        fileItem(file('.env'), '.env', { sensitive: true }),
      ]);
    });

    it('a link: badged by its target, refused past the workspace or into .git', async () => {
      mkdirSync(file('.git'));
      writeFileSync(file('.git', 'config'), 'x');
      symlinkSync(file('.env'), file('notes.txt'));
      symlinkSync(file('.git'), file('cfg'));
      mock.gitIgnored = new Set([file('.env')]);
      const leak = fileItem(file('leak.txt'), 'leak.txt');
      const cfg = fileItem(file('cfg', 'config'), 'cfg/config');
      const result = await recheckContext([fileItem(file('notes.txt'), 'notes.txt'), leak, cfg]);
      expect(result.moved.map((one) => one.item)).toEqual([
        fileItem(file('notes.txt'), 'notes.txt', { ignored: true, sensitive: true }),
      ]);
      expect(result.failed).toEqual([
        { item: leak, error: `leak.txt${NOT_IN_WORKSPACE}` },
        {
          item: cfg,
          error: 'cfg/config is in the .git folder of a repository. It is not sent to OpenCode.',
        },
      ]);
    });

    it('an item that is no file URI of this computer fails without a check of the file system', async () => {
      const share: ContextItem = { kind: 'file', uri: 'file://server/share/x.txt', label: 'x.txt' };
      const web: ContextItem = { kind: 'folder', uri: 'https://example.com/a/', label: 'a/' };
      const result = await recheckContext([share, web]);
      expect(result.moved).toEqual([]);
      expect(result.failed).toEqual([
        { item: share, error: `x.txt${NOT_IN_WORKSPACE}` },
        { item: web, error: `a/${NOT_IN_WORKSPACE}` },
      ]);
      expect(fsCalls).toEqual([]);
    });

    it('Edit of a queued message with this check (#194): a file outside the workspace, of another computer or behind a link refuses it and nothing is removed; those that pass come back', async () => {
      const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      store.registerOpenSessions(() => ['ses_q']);
      store.applySnapshot({
        sessions: [{ id: 'ses_q', time: { created: 1, updated: 1 } }],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map([['ses_q', []]]),
        inbox: new Map(),
      });
      const event = (type: string, data: Record<string, unknown>) =>
        store.applyEvent({
          type,
          id: `evt_${type}_${String(data.inboxID)}`,
          created: 2,
          data,
          raw: {},
        });
      const removed: string[] = [];
      const client = {
        cancelInbox: (sessionID: string, inboxID: string) => {
          removed.push(inboxID);
          event('session.inbox.cancelled', { sessionID, inboxID });
          return Promise.resolve();
        },
        inbox: () => Promise.resolve([]),
      } as unknown as ActionClient;
      const runner = new ChatActionRunner({
        store,
        client: () => client,
        log: { debug: () => undefined, warn: () => undefined },
        t: format,
        restore: (items) => recheckContext(items),
      });
      const enqueue = (inboxID: string, files: Record<string, unknown>[]) =>
        event('session.inbox.enqueued', {
          sessionID: 'ses_q',
          inboxID,
          item: { type: 'user', payload: { text: 'Look', files }, delivery: 'queue' },
        });
      const byUri = (uri: string) => ({ source: { type: 'uri', uri } });
      enqueue('msg_q1', [
        byUri(uriOf(file('src', 'a.ts'))),
        byUri(uriOf(path.join(outside, 'secret.txt'))),
      ]);
      enqueue('msg_q2', [byUri('file://host/x')]);
      enqueue('msg_q3', [byUri(uriOf(file('leak.txt')))]);
      enqueue('msg_q4', [
        byUri(uriOf(file('src', 'a.ts'), '?start=2&end=3')),
        { mime: 'application/x-directory', source: { type: 'uri', uri: uriOf(file('src')) } },
      ]);
      for (const id of ['msg_q1', 'msg_q2', 'msg_q3']) {
        expect(await runner.editQueued('ses_q', id)).toMatchObject({
          ok: false,
          error: expect.stringMatching(
            /in the workspace.* The message stays in the queue\.$/,
          ) as string,
          item: id,
        });
      }
      expect(removed).toEqual([]);
      expect(await runner.editQueued('ses_q', 'msg_q4')).toEqual({
        ok: true,
        text: 'Look',
        item: 'msg_q4',
        context: [
          {
            kind: 'selection',
            uri: uriOf(file('src', 'a.ts')),
            label: 'src/a.ts',
            start: 2,
            end: 3,
          },
          { kind: 'folder', uri: uriOf(file('src')), label: 'src/' },
        ],
      });
      expect(removed).toEqual(['msg_q4']);
      runner.dispose();
    });

    it('names the first failure and the count of failures', () => {
      expect(refusedWarning([])).toBeUndefined();
      expect(refusedWarning(['a is gone.'])).toBe('a is gone.');
      expect(refusedWarning(['a is gone.', 'b is gone.', 'c is gone.'])).toBe(
        '3 items were not added. The first: a is gone.',
      );
    });

    it('a /new says the failed chips stay where they were', () => {
      expect(stayedWarning([])).toBeUndefined();
      expect(stayedWarning(['a is gone.'])).toBe('a is gone. It stays in this chat editor.');
      expect(stayedWarning(['a is gone.', 'b is gone.', 'c is gone.'])).toBe(
        '3 items stay in this chat editor. The first: a is gone.',
      );
    });
  });
});

describe('fixText', () => {
  it('0, 1, n and very many diagnostics; a very long message is cut', () => {
    expect(fixText([])).toBe('Fix: ');
    expect(fixText(['a'])).toBe('Fix: a');
    expect(fixText(['a', 'b'])).toBe('Fix:\n- a\n- b');
    const many = Array.from({ length: MAX_FIX_DIAGNOSTICS + 5 }, (_, index) => String(index));
    const text = fixText(many);
    expect(text.split('\n')).toHaveLength(1 + MAX_FIX_DIAGNOSTICS + 1);
    expect(text.endsWith('- and 5 more')).toBe(true);
    expect(fixText(['x'.repeat(100_000)])).toBe(`Fix: ${'x'.repeat(MAX_FIX_MESSAGE_LENGTH)}…`);
  });
});

describe('FixWithOpenCodeProvider', () => {
  const provider = new FixWithOpenCodeProvider();
  const document = (scheme = 'file') => ({ uri: new Uri('/work/a.ts', '', scheme) });
  const provide = (doc: unknown, diagnostics: FakeDiagnostic[]) =>
    provider.provideCodeActions(doc as never, undefined as never, { diagnostics } as never);

  it('offers nothing without a diagnostic or for a file not on disk', () => {
    expect(provide(document(), [])).toEqual([]);
    expect(provide(document('untitled'), [diagnostic(0, 0, 'x')])).toEqual([]);
  });

  it('offers one quick fix for the lines of the diagnostics, with their messages', () => {
    const actions = provide(document(), [diagnostic(4, 4, 'a'), diagnostic(1, 2, 'b')]);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.title).toBe('Fix with OpenCode');
    expect(actions[0]?.command).toEqual({
      command: COMMANDS.fixWithOpenCode,
      title: 'Fix with OpenCode',
      arguments: ['/work/a.ts', 2, 5, ['a', 'b']],
    });
  });
});
