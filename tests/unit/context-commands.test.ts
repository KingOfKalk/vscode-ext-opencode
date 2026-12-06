// SPEC-CHAT-09, SPEC-CHAT-19 (#168): Send to OpenCode, Fix with OpenCode and the `+` of the input
// box, with the stand-in `vscode` over a real workspace folder on disk (the resolver of
// chat/files.ts checks every path).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import {
  type ContextTargets,
  FixWithOpenCodeProvider,
  fixText,
  IGNORE_CHECK_TIMEOUT_MS,
  MAX_FIX_DIAGNOSTICS,
  MAX_FIX_MESSAGE_LENGTH,
  registerContextCommands,
  relativeLabel,
} from '../../src/chat/contextCommands';
import type { ContextItem } from '../../src/chat/protocol';
import { COMMANDS } from '../../src/ids';
import {
  type FakeDiagnostic,
  type FakeSelection,
  type FakeTextEditor,
  mock,
  Uri,
  workspace as vscodeWorkspace,
} from './vscode-mock';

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
        [{ kind: 'file', uri: uriOf(file('.env')), label: '.env' }],
        [
          { kind: 'file', uri: uriOf(file('.env')), label: '.env', ignored: true },
          { kind: 'file', uri: uriOf(file('src', 'a.ts')), label: 'src/a.ts' },
        ],
      ]);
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
    it('takes file or folder from the resolver, never from a stat of the URI: UNC paths and links to a share are refused untouched', async () => {
      const stat = vi.spyOn(vscodeWorkspace.fs, 'stat');
      symlinkSync('//server/share/notes', file('share-link'));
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
    });

    it('measures a selection by its lines: lines 3 to 10 of a 2 MB saved file are added', async () => {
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
      // Not open: VS Code opens the checked file as a document.
      mock.textDocuments = [];
      await run(COMMANDS.sendSelection);
      expect(mock.openedFiles).toEqual([big]);
      expect(added()).toHaveLength(2);
      // The whole file is still refused.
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
