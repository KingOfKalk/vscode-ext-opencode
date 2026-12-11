// SPEC-CHG-08: the VS Code side of the guard of open editors (openEditorsHost.ts). Above all its
// revert (review 1 of #246, blocker 1): `workbench.action.files.revert` takes no document and runs
// in the renderer on whatever is active there, so the host runs it only if the document is the
// active editor and the active tab, with the version the user confirmed, and names every other
// document that lost its unsaved changes meanwhile. A stand-in of the `vscode` API of this file.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vscodeOpenEditorsHost, watchWorkspaceFiles } from '../../src/review/openEditorsHost';

const fake = vi.hoisted(() => {
  class Uri {
    constructor(
      readonly fsPath: string,
      readonly scheme = 'file',
    ) {}
    get path(): string {
      return this.fsPath;
    }
    toString(): string {
      return `${this.scheme}://${this.fsPath}`;
    }
    static file(path: string): Uri {
      return new Uri(path);
    }
  }
  class TabInputText {
    constructor(readonly uri: Uri) {}
  }
  interface Doc {
    uri: Uri;
    isDirty: boolean;
    version: number;
  }
  interface Group {
    viewColumn: number;
    tabs: { input: TabInputText }[];
    activeTab: { input: TabInputText } | undefined;
  }
  function emitter<T>() {
    const listeners = new Set<(value: T) => void>();
    return {
      listeners,
      event: (listener: (value: T) => void) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
      fire: (value: T) => {
        for (const listener of [...listeners]) listener(value);
      },
    };
  }
  const state = {
    docs: [] as Doc[],
    groups: [] as Group[],
    activeColumn: 1,
    activeEditor: undefined as { document: Doc } | undefined,
    /** The host's view lags the renderer: showTextDocument changes nothing it sees. */
    lagEditor: false,
    /** The active tab the host sees stays as it was. */
    lagTab: false,
    /** The user types in the document while it is being shown. */
    typesWhileShown: false,
    /** What the renderer reverts when the command runs (default: the active group's active tab). */
    onRevert: undefined as (() => void) | undefined,
    executed: [] as unknown[][],
    shown: [] as { path: string; options: unknown }[],
    warnings: [] as { message: string; args: unknown[] }[],
    answer: undefined as string | undefined,
    picked: undefined as unknown,
    watchers: [] as {
      args: unknown[];
      created: ReturnType<typeof emitter<Uri>>;
      changed: ReturnType<typeof emitter<Uri>>;
      deleted: ReturnType<typeof emitter<Uri>>;
      disposed: number;
    }[],
    opened: emitter<Doc>(),
    closed: emitter<Doc>(),
    saved: emitter<Doc>(),
    changed: emitter<{ document: Doc }>(),
  };
  const docOf = (uri: Uri) => state.docs.find((doc) => doc.uri.toString() === uri.toString());
  const activeGroup = () => state.groups.find((group) => group.viewColumn === state.activeColumn);
  const vscode = {
    Uri,
    TabInputText,
    window: {
      tabGroups: {
        get all() {
          return state.groups;
        },
        get activeTabGroup() {
          return activeGroup();
        },
      },
      get activeTextEditor() {
        return state.activeEditor;
      },
      showTextDocument: (document: Doc, options: { viewColumn?: number }) => {
        state.shown.push({ path: document.uri.fsPath, options });
        if (state.typesWhileShown) document.version++;
        if (!state.lagEditor) state.activeEditor = { document };
        const column = options.viewColumn ?? state.activeColumn;
        let group = state.groups.find((candidate) => candidate.viewColumn === column);
        if (!group) {
          group = { viewColumn: column, tabs: [], activeTab: undefined };
          state.groups.push(group);
        }
        let tab = group.tabs.find((candidate) => candidate.input.uri === document.uri);
        if (!tab) {
          tab = { input: new TabInputText(document.uri) };
          group.tabs.push(tab);
        }
        if (!state.lagTab) {
          group.activeTab = tab;
          state.activeColumn = column;
        }
        return Promise.resolve(state.activeEditor);
      },
      showWarningMessage: (message: string, ...args: unknown[]) => {
        state.warnings.push({ message, args });
        return Promise.resolve(state.answer);
      },
      showInformationMessage: () => Promise.resolve(undefined),
      showQuickPick: () => Promise.resolve(state.picked),
    },
    workspace: {
      get textDocuments() {
        return state.docs;
      },
      workspaceFolders: [{ uri: new Uri('/ws') }, { uri: new Uri('/remote', 'vscode-remote') }],
      onDidOpenTextDocument: state.opened.event,
      onDidCloseTextDocument: state.closed.event,
      onDidSaveTextDocument: state.saved.event,
      onDidChangeTextDocument: state.changed.event,
      onDidChangeWorkspaceFolders: () => ({ dispose: () => undefined }),
      createFileSystemWatcher: (...args: unknown[]) => {
        const watcher = {
          args,
          created: emitter<Uri>(),
          changed: emitter<Uri>(),
          deleted: emitter<Uri>(),
          disposed: 0,
        };
        state.watchers.push(watcher);
        return {
          onDidCreate: watcher.created.event,
          onDidChange: watcher.changed.event,
          onDidDelete: watcher.deleted.event,
          dispose: () => {
            watcher.disposed++;
          },
        };
      },
      asRelativePath: (path: string) => path.replace(/^\/ws\//, ''),
    },
    commands: {
      executeCommand: (...args: unknown[]) => {
        state.executed.push(args);
        if (args[0] === 'workbench.action.files.revert') {
          if (state.onRevert) state.onRevert();
          else {
            const tab = activeGroup()?.activeTab;
            const doc = tab ? docOf(tab.input.uri) : undefined;
            if (doc) doc.isDirty = false;
          }
        }
        return Promise.resolve(undefined);
      },
    },
  };
  return { state, vscode, Uri };
});

vi.mock('vscode', () => fake.vscode);

const { state } = fake;

type Doc = (typeof state.docs)[number];
const REVERT = 'workbench.action.files.revert';

/** A document of a file, open in the editor group `column` (unsaved changes if `dirty`). */
function doc(path: string, dirty: boolean, column?: number, scheme = 'file'): Doc {
  const document: Doc = { uri: new fake.Uri(path, scheme), isDirty: dirty, version: 1 };
  state.docs.push(document);
  if (column !== undefined) {
    let group = state.groups.find((candidate) => candidate.viewColumn === column);
    if (!group) {
      group = { viewColumn: column, tabs: [], activeTab: undefined };
      state.groups.push(group);
    }
    const tab = { input: new fake.vscode.TabInputText(document.uri) };
    group.tabs.push(tab);
    group.activeTab = tab;
  }
  return document;
}

/** The document in its group becomes the active editor, with the focus. */
function activate(document: Doc, column: number): void {
  state.activeColumn = column;
  state.activeEditor = { document };
  const group = state.groups.find((candidate) => candidate.viewColumn === column);
  if (group) {
    group.activeTab = group.tabs.find((tab) => tab.input.uri === document.uri);
  }
}

const reverts = () => state.executed.filter(([command]) => command === REVERT).length;

let host: ReturnType<typeof vscodeOpenEditorsHost>;

beforeEach(() => {
  state.docs = [];
  state.groups = [];
  state.activeColumn = 1;
  state.activeEditor = undefined;
  state.lagEditor = false;
  state.lagTab = false;
  state.typesWhileShown = false;
  state.onRevert = undefined;
  state.executed = [];
  state.shown = [];
  state.warnings = [];
  state.answer = undefined;
  state.picked = undefined;
  state.watchers = [];
  host = vscodeOpenEditorsHost();
});

afterEach(() => {
  host.dispose();
});

describe('revert: only the document the user chose (review 1, blocker 1)', () => {
  it('the target in group 2, another unsaved document active in group 1: the target only', async () => {
    const target = doc('/ws/target.ts', true, 2);
    const other = doc('/ws/other.ts', true, 1);
    activate(other, 1);
    const result = await host.revert(target.uri.fsPath, 1);
    expect(result).toEqual({ outcome: 'reverted', others: [] });
    expect(state.shown).toEqual([
      { path: '/ws/target.ts', options: { viewColumn: 2, preview: false, preserveFocus: false } },
    ]);
    expect(target.isDirty).toBe(false);
    expect(other.isDirty).toBe(true);
  });

  it('the host does not see the target as the active editor yet: the command does not run', async () => {
    const target = doc('/ws/target.ts', true, 2);
    const other = doc('/ws/other.ts', true, 1);
    activate(other, 1);
    state.lagEditor = true;
    state.lagTab = true;
    expect(await host.revert(target.uri.fsPath, 1)).toEqual({ outcome: 'notActive', others: [] });
    expect(reverts()).toBe(0);
    expect([target.isDirty, other.isDirty]).toEqual([true, true]);
  });

  it('(a) the active editor is the target, but the active tab is another: the command does not run', async () => {
    const target = doc('/ws/target.ts', true, 2);
    const other = doc('/ws/other.ts', true, 1);
    activate(other, 1);
    state.lagTab = true;
    expect(await host.revert(target.uri.fsPath, 1)).toEqual({ outcome: 'notActive', others: [] });
    expect(reverts()).toBe(0);
    expect(other.isDirty).toBe(true);
  });

  it('a version other than the one confirmed: nothing is shown or reverted', async () => {
    const target = doc('/ws/target.ts', true, 1);
    target.version = 3;
    expect(await host.revert(target.uri.fsPath, 2)).toEqual({ outcome: 'changed', others: [] });
    expect(state.shown).toEqual([]);
    expect(reverts()).toBe(0);
  });

  it('typed in while it was being shown: not reverted', async () => {
    const target = doc('/ws/target.ts', true, 1);
    state.typesWhileShown = true;
    expect(await host.revert(target.uri.fsPath, 1)).toEqual({ outcome: 'changed', others: [] });
    expect(reverts()).toBe(0);
    expect(target.isDirty).toBe(true);
  });

  it('not open: failed; without unsaved changes: nothing to do', async () => {
    expect(await host.revert('/ws/gone.ts', 1)).toEqual({ outcome: 'failed', others: [] });
    const clean = doc('/ws/clean.ts', false, 1);
    expect(await host.revert(clean.uri.fsPath, 1)).toEqual({ outcome: 'reverted', others: [] });
    expect(reverts()).toBe(0);
  });

  it('(b) the renderer reverted another document instead: still dirty, and that one is named', async () => {
    const target = doc('/ws/target.ts', true, 2);
    const other = doc('/ws/other.ts', true, 1);
    state.onRevert = () => {
      other.isDirty = false;
    };
    expect(await host.revert(target.uri.fsPath, 1)).toEqual({
      outcome: 'stillDirty',
      others: ['/ws/other.ts'],
    });
  });

  it('N3: the command ran and the target is still dirty: stillDirty, not failed (failed is: not open)', async () => {
    const target = doc('/ws/target.ts', true, 1);
    state.onRevert = () => undefined;
    expect(await host.revert(target.uri.fsPath, 1)).toEqual({ outcome: 'stillDirty', others: [] });
    expect(reverts()).toBe(1);
    expect(await host.revert('/ws/gone.ts', 1)).toEqual({ outcome: 'failed', others: [] });
  });

  it('N1: another document saved while the command ran is not named (0, 1, 30, 1,000 saved)', async () => {
    for (const saved of [0, 1, 30, 1_000]) {
      state.docs = [];
      state.groups = [];
      const target = doc('/ws/target.ts', true, 1);
      const others = Array.from({ length: saved }, (_, i) => doc(`/ws/s${String(i)}.ts`, true));
      state.onRevert = () => {
        target.isDirty = false;
        for (const other of others) {
          other.isDirty = false;
          state.saved.fire(other);
        }
      };
      expect(await host.revert(target.uri.fsPath, 1), `${String(saved)} saved`).toEqual({
        outcome: 'reverted',
        others: [],
      });
    }
  });

  it('N1: one saved and one reverted during the command: only the reverted one is named', async () => {
    const target = doc('/ws/target.ts', true, 1);
    const saved = doc('/ws/saved.ts', true);
    const lost = doc('/ws/lost.ts', true);
    state.onRevert = () => {
      target.isDirty = false;
      saved.isDirty = false;
      state.saved.fire(saved);
      lost.isDirty = false;
    };
    expect(await host.revert(target.uri.fsPath, 1)).toEqual({
      outcome: 'reverted',
      others: ['/ws/lost.ts'],
    });
  });

  it('N1: a save before the command changes nothing; the listener ends with the call', async () => {
    const target = doc('/ws/target.ts', true, 1);
    const other = doc('/ws/other.ts', true);
    state.saved.fire(other);
    expect(await host.revert(target.uri.fsPath, 1)).toEqual({ outcome: 'reverted', others: [] });
    expect(state.saved.listeners.size).toBe(0);
    target.isDirty = true;
    state.onRevert = () => {
      target.isDirty = false;
      other.isDirty = false;
    };
    expect(await host.revert(target.uri.fsPath, 1)).toEqual({
      outcome: 'reverted',
      others: ['/ws/other.ts'],
    });
    expect(state.saved.listeners.size).toBe(0);
  });

  it('(b) 30 others reverted with it (an Open Editors selection): all 30 named, an untitled one by its name', async () => {
    const target = doc('/ws/target.ts', true, 1);
    const others = Array.from({ length: 29 }, (_, i) => doc(`/ws/o${String(i)}.ts`, true));
    const untitled = doc('Untitled-1', true, undefined, 'untitled');
    state.onRevert = () => {
      for (const document of [target, ...others, untitled]) document.isDirty = false;
    };
    const result = await host.revert(target.uri.fsPath, 1);
    expect(result.outcome).toBe('reverted');
    expect(result.others).toEqual([...others.map(({ uri }) => uri.fsPath), 'Untitled-1']);
  });

  it('(b) 1,000 other unsaved documents, none touched: none named', async () => {
    const target = doc('/ws/target.ts', true, 1);
    const others = Array.from({ length: 1_000 }, (_, i) => doc(`/ws/o${String(i)}.ts`, true));
    const result = await host.revert(target.uri.fsPath, 1);
    expect(result).toEqual({ outcome: 'reverted', others: [] });
    expect(others.every(({ isDirty }) => isDirty)).toBe(true);
  });
});

describe('documents, files and dialogs', () => {
  it('lists the documents of files only, with their versions', () => {
    const file = doc('/ws/a.ts', true);
    file.version = 7;
    doc('Untitled-1', true, undefined, 'untitled');
    expect(host.documents()).toEqual([{ path: '/ws/a.ts', dirty: true }]);
    expect(host.version('/ws/a.ts')).toBe(7);
    expect(host.version('/ws/none.ts')).toBeUndefined();
    expect(host.workspaceFolders()).toEqual(['/ws']);
  });

  it('subscribes to nothing before the guard asks (SPEC-INST-02)', () => {
    expect(state.opened.listeners.size + state.changed.listeners.size).toBe(0);
    expect(state.watchers).toEqual([]);
  });

  it('reports opening, a change of the unsaved state, a save and closing; not every edit', () => {
    const changes: unknown[] = [];
    const subscription = host.onDidChangeDocument((change) => changes.push(change));
    const document: Doc = { uri: new fake.Uri('/ws/a.ts'), isDirty: false, version: 1 };
    state.docs.push(document);
    state.opened.fire(document);
    document.isDirty = true;
    state.changed.fire({ document });
    state.changed.fire({ document });
    document.isDirty = false;
    state.saved.fire(document);
    state.closed.fire(document);
    state.opened.fire({ uri: new fake.Uri('x', 'untitled'), isDirty: true, version: 1 });
    expect(changes).toEqual([
      { path: '/ws/a.ts', dirty: false, open: true },
      { path: '/ws/a.ts', dirty: true, open: true },
      { path: '/ws/a.ts', dirty: false, open: true, saved: true },
      { path: '/ws/a.ts', dirty: false, open: false },
    ]);
    subscription.dispose();
    state.opened.fire(document);
    expect(changes).toHaveLength(4);
  });

  it('watches the workspace for changes and creations, not deletions, once', () => {
    const paths: string[] = [];
    host.onDidChangeFile((path) => paths.push(path));
    host.onDidChangeFile(() => undefined);
    expect(state.watchers.map(({ args }) => args)).toEqual([['**/*', false, false, true]]);
    state.watchers[0]?.created.fire(new fake.Uri('/ws/new.ts'));
    state.watchers[0]?.changed.fire(new fake.Uri('/ws/a.ts'));
    state.watchers[0]?.changed.fire(new fake.Uri('/x', 'vscode-remote'));
    expect(paths).toEqual(['/ws/new.ts', '/ws/a.ts']);
  });

  it('#339: the watch of the task results hears writes, creates and deletes of `file` URIs, and its dispose ends the watcher and its listeners', () => {
    const paths: string[] = [];
    const watch = watchWorkspaceFiles((path) => paths.push(path));
    expect(state.watchers.map(({ args }) => args)).toEqual([['**/*']]);
    const [watcher] = state.watchers;
    watcher?.created.fire(new fake.Uri('/ws/new.ts'));
    watcher?.changed.fire(new fake.Uri('/ws/a.ts'));
    watcher?.deleted.fire(new fake.Uri('/ws/src'));
    watcher?.changed.fire(new fake.Uri('/x', 'vscode-remote'));
    expect(paths).toEqual(['/ws/new.ts', '/ws/a.ts', '/ws/src']);
    watch.dispose();
    expect(watcher?.disposed).toBe(1);
    expect(watcher?.created.listeners.size).toBe(0);
    expect(watcher?.changed.listeners.size).toBe(0);
    expect(watcher?.deleted.listeners.size).toBe(0);
  });

  it('compares with the file on disk by its URI; the modal and the Quick Pick answer', async () => {
    await host.compare('/ws/a.ts');
    expect(state.executed).toEqual([
      ['workbench.files.action.compareWithSaved', new fake.Uri('/ws/a.ts')],
    ]);
    state.answer = 'Use';
    expect(await host.confirm('Sure?', 'Use')).toBe(true);
    expect(state.warnings.at(-1)).toEqual({ message: 'Sure?', args: [{ modal: true }, 'Use'] });
    state.answer = undefined;
    expect(await host.confirm('Sure?', 'Use')).toBe(false);
    state.picked = { label: 'a.ts', description: 'a.ts', path: '/ws/a.ts' };
    expect(await host.pick([], 'Pick')).toBe('/ws/a.ts');
    expect(host.relativePath('/ws/b/c.ts')).toBe('b/c.ts');
  });
});
