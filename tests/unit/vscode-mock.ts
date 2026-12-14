// A small stand-in for the `vscode` module, for unit tests of the VS Code side (host.ts). Only
// what host.ts uses; vitest.config.mjs maps `vscode` to this file. Tests read and reset `mock`.

import { readFileSync } from 'node:fs';

export interface FakeChannel {
  name: string;
  /** `[level] message` per call. */
  lines: string[];
  /** vscode.LogLevel: Trace 1, Debug 2, Info 3. */
  logLevel: number;
  shown: number;
  trace(message: string): void;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  show(): void;
  dispose(): void;
}

function channel(name: string): FakeChannel {
  const fake: FakeChannel = {
    name,
    lines: [],
    logLevel: mock.logLevel,
    shown: 0,
    trace: (message) => fake.lines.push(`[trace] ${message}`),
    debug: (message) => fake.lines.push(`[debug] ${message}`),
    info: (message) => fake.lines.push(`[info] ${message}`),
    warn: (message) => fake.lines.push(`[warning] ${message}`),
    error: (message) => fake.lines.push(`[error] ${message}`),
    show: () => fake.shown++,
    dispose: () => undefined,
  };
  return fake;
}

const disposable = { dispose: () => undefined };

export class ThemeColor {
  constructor(readonly id: string) {}
}

export class MarkdownString {
  isTrusted: boolean | { enabledCommands: readonly string[] } | undefined;
  constructor(readonly value: string) {}
}

export class ThemeIcon {
  constructor(
    readonly id: string,
    readonly color?: ThemeColor,
  ) {}
}

export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 } as const;

export class TreeItem {
  id: string | undefined;
  description: string | boolean | undefined;
  iconPath: ThemeIcon | undefined;
  tooltip: MarkdownString | string | undefined;
  accessibilityInformation: { label: string } | undefined;
  contextValue: string | undefined;
  command: { command: string; title: string; arguments?: unknown[] } | undefined;
  constructor(
    readonly label: string,
    readonly collapsibleState?: number,
  ) {}
}

export class EventEmitter<T> {
  private readonly listeners = new Set<(value: T) => void>();
  readonly event = (listener: (value: T) => void) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  /** How many listeners are subscribed. */
  get listenerCount(): number {
    return this.listeners.size;
  }
  fire(value: T): void {
    for (const listener of [...this.listeners]) listener(value);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export interface FakeTreeView {
  id: string;
  provider: {
    getChildren(element?: never): unknown[];
    getTreeItem(element: never): TreeItem;
    onDidChangeTreeData: (listener: () => void) => { dispose(): void };
    getParent?(element: never): unknown;
  };
  /** The selected elements; `reveal` with `select` sets it, like the user's click. */
  selection: { id: string }[];
  /** Every `reveal(element, options)` call. */
  revealed: { element: { id: string }; options: unknown }[];
  /** `reveal` rejects, as it does when the tree changed meanwhile. */
  revealFails: boolean;
  reveal(
    element: { id: string },
    options?: { select?: boolean; focus?: boolean; expand?: boolean | number },
  ): Promise<void>;
  /**
   * The IDs of the rows `reveal` expanded, as VS Code does: the parents of the element, found by
   * `getParent`, and the element itself with `expand`.
   */
  expanded: Set<string>;
  /** The user selects rows (a click): sets `selection` and fires `onDidChangeSelection`. */
  select(...elements: { id: string }[]): void;
  onDidChangeSelection: (listener: (e: { selection: { id: string }[] }) => void) => {
    dispose(): void;
  };
  visible: boolean;
  message: string | undefined;
  description: string | undefined;
  /** `TreeView.badge`: undefined removes it. */
  badge: { value: number; tooltip: string } | undefined;
  disposed: boolean;
  /** Shows or hides the view, as VS Code does when the user opens or closes its container. */
  setVisible(visible: boolean): void;
  /** How many listeners of `onDidChangeVisibility` are subscribed. */
  readonly visibilityListeners: number;
  onDidChangeVisibility: (listener: (e: { visible: boolean }) => void) => { dispose(): void };
  dispose(): void;
}

export type FakeFolders = { name?: string; uri: { scheme: string; fsPath: string } }[] | undefined;

export interface FakeTerminal {
  /** What `createTerminal` got. */
  options: unknown;
  shown: number;
  show(): void;
}

export const StatusBarAlignment = { Left: 1, Right: 2 } as const;

export interface FakeStatusBarItem {
  alignment: number;
  priority: number | undefined;
  name: string | undefined;
  text: string;
  tooltip: MarkdownString | string | undefined;
  accessibilityInformation: { label: string } | undefined;
  backgroundColor: ThemeColor | undefined;
  command: string | undefined;
  visible: boolean;
  show(): void;
  dispose(): void;
}

export interface InputBoxOptions {
  title?: string;
  prompt?: string;
  value?: string;
  valueSelection?: [number, number];
  validateInput?: (value: string) => string | undefined | Promise<string | undefined>;
}

export const mock = {
  logLevel: 3,
  trusted: true,
  settings: new Map<string, unknown>(),
  folders: undefined as FakeFolders,
  /** `vscode.env.language`. */
  language: 'en',
  channels: new Map<string, FakeChannel>(),
  statusBarItems: [] as FakeStatusBarItem[],
  treeViews: [] as FakeTreeView[],
  /** Whether a tree view is visible when it is created (a restored window with the view open). */
  viewVisible: false,
  /** `window.state.focused`: whether the window has the focus. */
  windowFocused: true,
  /** The button the user clicks in a Notification: given the message and its buttons, the one to click. */
  answer: undefined as
    | ((message: string, items: string[]) => string | undefined | Promise<string | undefined>)
    | undefined,
  /** What the user picks in `showQuickPick`: given the items, the one to pick. */
  pick: undefined as ((items: unknown[]) => unknown) | undefined,
  /** The options and items of every `showQuickPick`. */
  quickPicks: [] as { items: unknown[]; options: unknown }[],
  /** What the user types in `showInputBox`: given its options, the text, or undefined for Escape. */
  input: undefined as ((options: InputBoxOptions) => string | undefined) | undefined,
  /** The options of every `showInputBox`. */
  inputBoxes: [] as InputBoxOptions[],
  /** Every `createQuickPick`, in order. */
  quickPickWidgets: [] as FakeQuickPick<unknown>[],
  /** Every `withProgress`, in order. */
  progress: [] as FakeProgress[],
  notifications: [] as { kind: 'error' | 'warning' | 'info'; message: string; items: string[] }[],
  terminals: [] as FakeTerminal[],
  /** Listeners of `workspace.onDidGrantWorkspaceTrust` (#242). */
  trustGranted: new EventEmitter<void>(),
  /** The user trusts the workspace: Restricted Mode ends. */
  grantTrust(): void {
    mock.trusted = true;
    mock.trustGranted.fire();
  },
  /** Listeners of `workspace.onDidChangeConfiguration` (#242). */
  configurationChanged: new EventEmitter<{ affectsConfiguration(section: string): boolean }>(),
  /** Settings changed: the event affects `sections` and the settings below them. */
  changeConfiguration(...sections: string[]): void {
    mock.configurationChanged.fire({
      affectsConfiguration: (section) =>
        sections.some((each) => each === section || each.startsWith(`${section}.`)),
    });
  },
  /** Listeners of `workspace.onDidChangeWorkspaceFolders`. */
  foldersChanged: new EventEmitter<unknown>(),
  /** Listeners of `workspace.onDidSaveTextDocument`: the tests fire it with `{uri}`. */
  documentSaved: new EventEmitter<{ uri: Uri }>(),
  /** The user adds, removes or reorders workspace folders. */
  changeFolders(folders: FakeFolders): void {
    mock.folders = folders;
    mock.foldersChanged.fire({});
  },
  /** Listeners of `window.onDidCloseTerminal`. */
  terminalClosed: new EventEmitter<FakeTerminal>(),
  /** The user (or the process) closes a terminal. */
  closeTerminal(terminal: FakeTerminal): void {
    mock.terminalClosed.fire(terminal);
  },
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  executed: [] as unknown[][],
  /** Every webview panel created or restored, in order. */
  panels: [] as FakeWebviewPanel[],
  /** `registerWebviewPanelSerializer` by view type. */
  serializers: new Map<
    string,
    { deserializeWebviewPanel(panel: FakeWebviewPanel, state: unknown): Promise<void> }
  >(),
  /** VS Code restores a panel of a view type with its saved state, as after a reload. */
  async restorePanel(viewType: string, state: unknown): Promise<FakeWebviewPanel> {
    const serializer = mock.serializers.get(viewType);
    if (!serializer) throw new Error(`no serializer for ${viewType}`);
    const panel = webviewPanel(viewType, 'restored', undefined, undefined);
    await serializer.deserializeWebviewPanel(panel, state);
    return panel;
  },
  /** The untitled documents `workspace.openTextDocument` made, and those `showTextDocument` showed. */
  documents: [] as { language?: string; content?: string }[],
  shownDocuments: [] as { language?: string; content?: string }[],
  /** `env.openExternal` calls, as strings. */
  external: [] as string[],
  clipboard: '',
  /** `window.activeColorTheme.kind`. */
  themeKind: 2 as number,
  /** Listeners of `window.onDidChangeActiveColorTheme`. */
  themeChanged: new EventEmitter<{ kind: number }>(),
  changeTheme(kind: number): void {
    mock.themeKind = kind;
    mock.themeChanged.fire({ kind });
  },
  /** The view columns of the editor groups (`window.tabGroups.all`). */
  groups: [1] as number[],
  /** Send to OpenCode (#168): the text editors, documents, diagnostics, tabs and files. */
  activeTextEditor: undefined as FakeTextEditor | undefined,
  visibleTextEditors: [] as FakeTextEditor[],
  textDocuments: [] as FakeTextDocument[],
  /** The open notebooks (`workspace.notebookDocuments`): their URI and whether they are dirty. */
  notebookDocuments: [] as { uri: Uri; isDirty: boolean }[],
  diagnostics: new Map<string, FakeDiagnostic[]>(),
  /** The URIs of the text tabs, all in the first group. */
  tabs: [] as Uri[],
  /** The watchers of `workspace.createFileSystemWatcher` (#169). */
  watchers: [] as FakeWatcher[],
  /** What `workspace.findFiles` finds (whatever its globs). */
  files: [] as Uri[],
  /** The globs and caps `workspace.findFiles` was called with (#220). */
  findFilesCalls: [] as { include: string; exclude: unknown; max?: number }[],
  /** The folders `workspace.fs.stat` knows by their path; anything else is a file. */
  directories: new Set<string>(),
  /** The sizes `workspace.fs.stat` gives by path (#228); anything else is 0 bytes. */
  sizes: new Map<string, number>(),
  /** The paths `workspace.fs.stat` was asked for, in order (#228). */
  statted: [] as string[],
  /** What the Git extension's `checkIgnore` says; undefined: no Git extension. */
  gitIgnored: undefined as Set<string> | undefined,
  /** The Git extension finds no repository for any path (#169: not opened yet). */
  gitNoRepository: false,
  /** `checkIgnore` fails (#169). */
  gitFails: false,
  /** The paths `checkIgnore` was asked, one list per call. */
  gitAsked: [] as string[][],
  /**
   * `checkIgnore` fails for a batch with a path this says yes to, as `git check-ignore` does for a
   * path beyond a symbolic link (#169).
   */
  gitRefuses: undefined as ((path: string) => boolean) | undefined,
  /** The stderr `checkIgnore` fails with for a path `gitRefuses` names. */
  gitRefusal: 'fatal: pathspec is beyond a symbolic link',
  /** The folder of the stand-in's repository (`rootUri`); undefined: none given. */
  gitRoot: undefined as string | undefined,
  /** `checkIgnore` never ends (#169: a `git` process that hangs). */
  gitCheckHangs: false,
  /** How many `checkIgnore` calls run now, and the most that ran at once (#169). */
  gitRunning: 0,
  gitMostAtOnce: 0,
  /** How long a `checkIgnore` takes (#169: a `.gitignore` too costly to read), in ms. */
  gitCheckMs: 1,
  /** Git is off (`git.enabled`, no `git` found): `enabled` is false and `getAPI` throws. */
  gitOff: false,
  /** The API's `state`: `uninitialized` until the Git extension has looked for repositories. */
  gitState: 'initialized' as 'uninitialized' | 'initialized',
  /** The Git extension is not active and its activation never ends (#168: the 3 s cap). */
  gitHangs: false,
  /** The files `workspace.openTextDocument` opened by URI (#168: lines of a file not open). */
  openedFiles: [] as string[],
  codeActionProviders: [] as { selector: unknown; provider: unknown; metadata: unknown }[],
  /** `workspace.registerTextDocumentContentProvider` by scheme (#394). */
  contentProviders: new Map<
    string,
    {
      provideTextDocumentContent(uri: Uri): string | Promise<string>;
      onDidChange?: (listener: (uri: Uri) => void) => { dispose(): void };
    }
  >(),
  /** `workspace.registerFileSystemProvider` (#393): the providers by scheme. */
  fileSystems: new Map<string, unknown>(),
  /** `languages.registerCodeLensProvider` (#393, #394). */
  codeLensProviders: [] as { selector: unknown; provider: unknown }[],
  /** Listeners of `window.onDidChangeActiveTextEditor`. */
  activeEditorChanged: new EventEmitter<{ viewColumn?: number } | undefined>(),
  /** A text editor in this column becomes the active one (undefined: none is). */
  activateEditor(viewColumn: number | undefined): void {
    mock.activeEditorChanged.fire(viewColumn === undefined ? undefined : { viewColumn });
  },
  reset(): void {
    mock.activeTextEditor = undefined;
    mock.visibleTextEditors = [];
    mock.textDocuments = [];
    mock.notebookDocuments = [];
    mock.diagnostics.clear();
    mock.tabs = [];
    mock.files = [];
    mock.findFilesCalls = [];
    mock.watchers = [];
    mock.directories.clear();
    mock.sizes.clear();
    mock.statted.length = 0;
    mock.gitIgnored = undefined;
    mock.gitHangs = false;
    mock.gitNoRepository = false;
    mock.gitFails = false;
    mock.gitAsked = [];
    mock.gitRefuses = undefined;
    mock.gitCheckHangs = false;
    mock.gitRefusal = 'fatal: pathspec is beyond a symbolic link';
    mock.gitRoot = undefined;
    mock.gitCheckMs = 1;
    mock.gitOff = false;
    mock.gitState = 'initialized';
    mock.gitRunning = 0;
    mock.gitMostAtOnce = 0;
    gitRepository = undefined;
    gitStateListeners.clear();
    mock.openedFiles = [];
    mock.codeActionProviders.length = 0;
    mock.contentProviders.clear();
    mock.fileSystems.clear();
    mock.codeLensProviders.length = 0;
    mock.groups = [1];
    mock.activeEditorChanged.dispose();
    mock.panels.length = 0;
    mock.serializers.clear();
    mock.external.length = 0;
    mock.clipboard = '';
    mock.themeKind = 2;
    mock.windowFocused = true;
    mock.themeChanged.dispose();
    mock.logLevel = 3;
    mock.trusted = true;
    mock.settings.clear();
    mock.folders = undefined;
    mock.language = 'en';
    mock.channels.clear();
    mock.statusBarItems.length = 0;
    mock.treeViews.length = 0;
    mock.viewVisible = false;
    mock.pick = undefined;
    mock.answer = undefined;
    mock.quickPicks.length = 0;
    mock.input = undefined;
    mock.inputBoxes.length = 0;
    mock.quickPickWidgets.length = 0;
    mock.progress.length = 0;
    mock.notifications.length = 0;
    mock.terminals.length = 0;
    mock.terminalClosed.dispose();
    mock.foldersChanged.dispose();
    mock.documentSaved.dispose();
    mock.commands.clear();
    mock.executed.length = 0;
    mock.documents.length = 0;
    mock.shownDocuments.length = 0;
  },
  /** All text of a channel. */
  text(name: string): string {
    return mock.channels.get(name)?.lines.join('\n') ?? '';
  },
};

function notify(kind: 'error' | 'warning' | 'info') {
  return (message: string, ...items: string[]) => {
    mock.notifications.push({ kind, message, items });
    return Promise.resolve(mock.answer?.(message, items));
  };
}

export const window = {
  createOutputChannel: (name: string) => {
    const created = channel(name);
    mock.channels.set(name, created);
    return created;
  },
  createStatusBarItem: (alignment: number, priority?: number) => {
    const item: FakeStatusBarItem = {
      alignment,
      priority,
      name: undefined,
      text: '',
      tooltip: undefined,
      accessibilityInformation: undefined,
      backgroundColor: undefined,
      command: undefined,
      visible: false,
      show: () => {
        item.visible = true;
      },
      dispose: () => {
        item.visible = false;
      },
    };
    mock.statusBarItems.push(item);
    return item;
  },
  createTreeView: (
    id: string,
    options: { treeDataProvider: FakeTreeView['provider'] },
  ): FakeTreeView => {
    const visibility = new EventEmitter<{ visible: boolean }>();
    const selection = new EventEmitter<{ selection: { id: string }[] }>();
    const view: FakeTreeView = {
      id,
      provider: options.treeDataProvider,
      selection: [],
      revealed: [],
      revealFails: false,
      expanded: new Set<string>(),
      reveal: (element, revealOptions) => {
        view.revealed.push({ element, options: revealOptions });
        if (view.revealFails) return Promise.reject(new Error('Cannot resolve tree item'));
        // VS Code expands the parents of the element, found by `getParent`, and the element
        // itself if asked to.
        const seen = new Set<string>([element.id]);
        let above = view.provider.getParent?.(element as never) as { id: string } | undefined;
        while (above && !seen.has(above.id)) {
          seen.add(above.id);
          view.expanded.add(above.id);
          above = view.provider.getParent?.(above as never) as { id: string } | undefined;
        }
        if (revealOptions?.expand) view.expanded.add(element.id);
        if (revealOptions?.select) {
          view.selection = [element];
          selection.fire({ selection: view.selection });
        }
        return Promise.resolve();
      },
      select: (...elements) => {
        view.selection = elements;
        selection.fire({ selection: elements });
      },
      onDidChangeSelection: selection.event,
      visible: mock.viewVisible,
      message: undefined,
      description: undefined,
      badge: undefined,
      disposed: false,
      setVisible: (visible) => {
        view.visible = visible;
        visibility.fire({ visible });
      },
      onDidChangeVisibility: visibility.event,
      get visibilityListeners() {
        return visibility.listenerCount;
      },
      dispose: () => {
        view.disposed = true;
      },
    };
    mock.treeViews.push(view);
    return view;
  },
  showQuickPick: (items: unknown[], options: unknown) => {
    mock.quickPicks.push({ items, options });
    return Promise.resolve(mock.pick?.(items));
  },
  showInputBox: (options: InputBoxOptions) => {
    mock.inputBoxes.push(options);
    return Promise.resolve(mock.input?.(options));
  },
  createQuickPick: () => {
    const pick = new FakeQuickPick<unknown>();
    mock.quickPickWidgets.push(pick);
    return pick;
  },
  withProgress: <R>(
    options: unknown,
    task: (
      progress: { report(value: { message?: string; increment?: number }): void },
      token: FakeProgress['token'],
    ) => Promise<R>,
  ): Promise<R> => {
    const listeners = new Set<() => void>();
    const progress: FakeProgress = {
      options,
      reports: [],
      token: {
        isCancellationRequested: false,
        onCancellationRequested: (listener?: () => void) => {
          if (!listener) return disposable;
          listeners.add(listener);
          return {
            dispose: () => {
              listeners.delete(listener);
            },
          };
        },
      },
      cancel: () => {
        progress.token.isCancellationRequested = true;
        for (const listener of listeners) listener();
      },
    };
    mock.progress.push(progress);
    return task({ report: (value) => progress.reports.push(value) }, progress.token);
  },
  showTextDocument: (document: { language?: string; content?: string }) => {
    mock.shownDocuments.push(document);
    return Promise.resolve(document);
  },
  showErrorMessage: notify('error'),
  showWarningMessage: notify('warning'),
  showInformationMessage: notify('info'),
  createTerminal: (options: unknown) => {
    const terminal: FakeTerminal = { options, shown: 0, show: () => terminal.shown++ };
    mock.terminals.push(terminal);
    return terminal;
  },
  onDidCloseTerminal: (listener: (terminal: FakeTerminal) => void) => {
    return mock.terminalClosed.event(listener);
  },
  createWebviewPanel: (viewType: string, title: string, showOptions: unknown, options: unknown) =>
    webviewPanel(viewType, title, showOptions, options),
  registerWebviewPanelSerializer: (
    viewType: string,
    serializer: {
      deserializeWebviewPanel(panel: FakeWebviewPanel, state: unknown): Promise<void>;
    },
  ) => {
    mock.serializers.set(viewType, serializer);
    return { dispose: () => mock.serializers.delete(viewType) };
  },
  get state() {
    return { focused: mock.windowFocused };
  },
  get activeColorTheme() {
    return { kind: mock.themeKind };
  },
  onDidChangeActiveColorTheme: (listener: (theme: { kind: number }) => void) =>
    mock.themeChanged.event(listener),
  /** The editor groups, by their view columns (`mock.groups`). */
  tabGroups: {
    get all() {
      return mock.groups.map((viewColumn, index) => ({
        viewColumn,
        tabs: index === 0 ? mock.tabs.map((uri) => ({ input: new TabInputText(uri) })) : [],
      }));
    },
  },
  get activeTextEditor() {
    return mock.activeTextEditor;
  },
  get visibleTextEditors() {
    return mock.visibleTextEditors;
  },
  onDidChangeActiveTextEditor: (listener: (editor: { viewColumn?: number } | undefined) => void) =>
    mock.activeEditorChanged.event(listener),
};

export const workspace = {
  get isTrusted() {
    return mock.trusted;
  },
  get workspaceFolders() {
    return mock.folders?.map((folder) => ({
      ...folder,
      name: folder.name ?? folder.uri.fsPath.split('/').pop() ?? '',
    }));
  },
  getConfiguration: (section?: string) => ({
    get: <T>(key: string, defaultValue: T): T =>
      section !== undefined && mock.settings.has(`${section}.${key}`)
        ? (mock.settings.get(`${section}.${key}`) as T)
        : mock.settings.has(key)
          ? (mock.settings.get(key) as T)
          : defaultValue,
  }),
  openTextDocument: (options: { language?: string; content?: string } | Uri) => {
    if (options instanceof Uri) {
      // A document of a scheme with a content provider: its text comes from the provider (#394).
      const provider = mock.contentProviders.get(options.scheme);
      if (provider) {
        return Promise.resolve(provider.provideTextDocumentContent(options)).then((text) => ({
          uri: options,
          isDirty: false,
          isClosed: false,
          getText: () => text,
        }));
      }
      // A file by its URI: read from disk, as VS Code does; one that is missing fails.
      mock.openedFiles.push(options.fsPath);
      try {
        const text = readFileSync(options.fsPath, 'utf8');
        return Promise.resolve({
          uri: options,
          isDirty: false,
          isClosed: false,
          getText: () => text,
        });
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
    mock.documents.push(options);
    return Promise.resolve(options);
  },
  registerTextDocumentContentProvider: (
    scheme: string,
    provider: {
      provideTextDocumentContent(uri: Uri): string | Promise<string>;
      onDidChange?: (listener: (uri: Uri) => void) => { dispose(): void };
    },
  ) => {
    mock.contentProviders.set(scheme, provider);
    return { dispose: () => mock.contentProviders.delete(scheme) };
  },
  onDidGrantWorkspaceTrust: mock.trustGranted.event,
  onDidChangeWorkspaceFolders: mock.foldersChanged.event,
  onDidSaveTextDocument: mock.documentSaved.event,
  onDidChangeConfiguration: mock.configurationChanged.event,
  registerFileSystemProvider: (scheme: string, provider: unknown) => {
    mock.fileSystems.set(scheme, provider);
    return { dispose: () => mock.fileSystems.delete(scheme) };
  },
  createFileSystemWatcher: (glob: string) => {
    const watcher: FakeWatcher = {
      glob,
      created: new EventEmitter<Uri>(),
      deleted: new EventEmitter<Uri>(),
      changed: new EventEmitter<Uri>(),
      disposed: false,
    };
    mock.watchers.push(watcher);
    return {
      onDidCreate: watcher.created.event,
      onDidDelete: watcher.deleted.event,
      onDidChange: watcher.changed.event,
      dispose: () => {
        watcher.disposed = true;
      },
    };
  },
  get textDocuments() {
    return mock.textDocuments;
  },
  get notebookDocuments() {
    return mock.notebookDocuments;
  },
  findFiles: (include: string, exclude: unknown, max?: number) => {
    mock.findFilesCalls.push({ include, exclude, max });
    return Promise.resolve(mock.files.slice(0, max));
  },
  fs: {
    stat: (uri: Uri) => {
      mock.statted.push(uri.fsPath);
      return Promise.resolve({
        type: mock.directories.has(uri.fsPath) ? FileType.Directory : FileType.File,
        size: mock.sizes.get(uri.fsPath) ?? 0,
      });
    },
  },
};

export const languages = {
  registerCodeLensProvider: (selector: unknown, provider: unknown) => {
    const entry = { selector, provider };
    mock.codeLensProviders.push(entry);
    return {
      dispose: () => mock.codeLensProviders.splice(mock.codeLensProviders.indexOf(entry), 1),
    };
  },
  getDiagnostics: (uri: Uri) => mock.diagnostics.get(uri.fsPath) ?? [],
  registerCodeActionsProvider: (selector: unknown, provider: unknown, metadata: unknown) => {
    const entry = { selector, provider, metadata };
    mock.codeActionProviders.push(entry);
    return {
      dispose: () => mock.codeActionProviders.splice(mock.codeActionProviders.indexOf(entry), 1),
    };
  },
};

/** The repository of the Git extension's stand-in, until `mock.reset`. */
let gitRepository:
  | { readonly rootUri: Uri | undefined; checkIgnore(paths: string[]): Promise<Set<string>> }
  | undefined;

/** Who listens to the stand-in's `onDidChangeState`. */
const gitStateListeners = new Set<(state: 'uninitialized' | 'initialized') => void>();

/** The Git extension's stand-in is done looking for repositories (`state` becomes `initialized`). */
export function gitInitialized(): void {
  mock.gitState = 'initialized';
  for (const listener of [...gitStateListeners]) listener('initialized');
}

/** How many listen to the stand-in's `onDidChangeState` (none is left behind after a wait). */
export const gitStateListenerCount = () => gitStateListeners.size;

export const extensions = {
  getExtension: (id: string) => {
    const ignored = mock.gitIgnored;
    if (id === 'vscode.git' && mock.gitHangs) {
      return { isActive: false, exports: undefined, activate: () => new Promise(() => undefined) };
    }
    if (id !== 'vscode.git' || !ignored) return undefined;
    // One repository, as the Git extension keeps one per folder.
    gitRepository ??= {
      get rootUri() {
        return mock.gitRoot === undefined ? undefined : Uri.file(mock.gitRoot);
      },
      checkIgnore: async (paths: string[]) => {
        mock.gitAsked.push([...paths]);
        mock.gitRunning++;
        mock.gitMostAtOnce = Math.max(mock.gitMostAtOnce, mock.gitRunning);
        try {
          if (mock.gitCheckHangs) await new Promise(() => undefined);
          // A `git` process takes a moment: two checks at once overlap.
          await new Promise((resolve) => setTimeout(resolve, mock.gitCheckMs));
          if (mock.gitFails) throw new Error('git failed');
          const refuses = mock.gitRefuses;
          if (refuses && paths.some((path) => refuses(path))) {
            throw Object.assign(new Error('Failed to execute git'), { stderr: mock.gitRefusal });
          }
          const now = mock.gitIgnored ?? new Set<string>();
          return new Set(paths.filter((path) => now.has(path)));
        } finally {
          mock.gitRunning--;
        }
      },
    };
    const repository = gitRepository;
    return {
      isActive: true,
      exports: {
        enabled: !mock.gitOff,
        getAPI: () => {
          if (mock.gitOff) throw new Error('Git model not found');
          return {
            get state() {
              return mock.gitState;
            },
            onDidChangeState: (listener: (state: 'uninitialized' | 'initialized') => void) => {
              gitStateListeners.add(listener);
              return { dispose: () => gitStateListeners.delete(listener) };
            },
            getRepository: () => (mock.gitNoRepository ? null : repository),
          };
        },
      },
      activate: () => Promise.resolve(undefined),
    };
  },
};

export const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 } as const;

export const FileChangeType = { Changed: 1, Created: 2, Deleted: 3 } as const;

export const FilePermission = { Readonly: 1 } as const;

/** `vscode.FileSystemError` (#393): its code, and the message or URI it was made with. */
export class FileSystemError extends Error {
  constructor(
    messageOrUri: string | Uri | undefined,
    readonly code = 'Unknown',
  ) {
    super(typeof messageOrUri === 'string' ? messageOrUri : (messageOrUri?.toString() ?? ''));
  }
  static NoPermissions(messageOrUri?: string | Uri): FileSystemError {
    return new FileSystemError(messageOrUri, 'NoPermissions');
  }
  static FileNotFound(messageOrUri?: string | Uri): FileSystemError {
    return new FileSystemError(messageOrUri, 'FileNotFound');
  }
  static Unavailable(messageOrUri?: string | Uri): FileSystemError {
    return new FileSystemError(messageOrUri, 'Unavailable');
  }
}

/** `vscode.CodeLens` (#393). */
export class CodeLens {
  constructor(
    readonly range: Range,
    readonly command?: { title: string; command: string; arguments?: unknown[]; tooltip?: string },
  ) {}
}

export class TabInputText {
  constructor(readonly uri: Uri) {}
}

export const CodeActionKind = { QuickFix: 'quickfix' } as const;

export class CodeAction {
  diagnostics: unknown[] | undefined;
  command: { command: string; title: string; arguments?: unknown[] } | undefined;
  constructor(
    readonly title: string,
    readonly kind: string,
  ) {}
}

export interface FakeTextDocument {
  uri: Uri;
  isDirty: boolean;
  isClosed: boolean;
  getText(): string;
}

export interface FakeSelection {
  start: { line: number; character: number };
  end: { line: number; character: number };
  isEmpty: boolean;
}

export interface FakeTextEditor {
  document: FakeTextDocument;
  selection: FakeSelection;
  selections: FakeSelection[];
  viewColumn?: number;
}

export interface FakeDiagnostic {
  range: { start: { line: number }; end: { line: number } };
  message: string;
}

export const commands = {
  registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
    mock.commands.set(id, handler);
    return { dispose: () => mock.commands.delete(id) };
  },
  executeCommand: (...args: unknown[]) => {
    mock.executed.push(args);
    return Promise.resolve(undefined);
  },
};

export const env = {
  get language() {
    return mock.language;
  },
  openExternal: (uri: Uri) => {
    mock.external.push(uri.toString());
    return Promise.resolve(true);
  },
  clipboard: {
    writeText: (text: string) => {
      mock.clipboard = text;
      return Promise.resolve();
    },
  },
};

export const l10n = {
  t: (message: string, ...args: unknown[]) =>
    message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
};

export class Uri {
  /** The path and query of a URI made with `from` (another scheme than `file`, #232). */
  path = '';
  query = '';

  constructor(
    readonly fsPath: string,
    readonly fragment = '',
    readonly scheme = 'file',
  ) {
    this.path = fsPath;
  }

  static file(path: string): Uri {
    return new Uri(path);
  }

  /**
   * The stand-in keeps the parts as they are; `toString` joins them, unencoded. Like VS Code's, it
   * throws for a path that begins with `//` (no authority; the smoke suite checks VS Code's).
   */
  static from(parts: { scheme: string; path?: string; query?: string }): Uri {
    const path = parts.path ?? '';
    const query = parts.query ?? '';
    if (path.startsWith('//')) {
      throw new Error(
        '[UriError]: If a URI does not contain an authority component, then the path cannot begin with two slash characters ("//")',
      );
    }
    const uri = new Uri(
      `${parts.scheme}:${path}${query === '' ? '' : `?${query}`}`,
      '',
      parts.scheme,
    );
    uri.path = path;
    uri.query = query;
    return uri;
  }

  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri([base.fsPath, ...parts].join('/'));
  }

  with(change: { fragment?: string }): Uri {
    return new Uri(this.fsPath, change.fragment ?? this.fragment, this.scheme);
  }

  /** The stand-in keeps a parsed URI as it is. */
  static parse(value: string): Uri {
    return new Uri(value, '', /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1] ?? 'file');
  }

  toString(): string {
    return this.fsPath;
  }
}

export const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2 } as const;

export class Range {
  constructor(
    readonly startLine: number,
    readonly startCharacter: number,
    readonly endLine: number,
    readonly endCharacter: number,
  ) {}
}

export const ColorThemeKind = { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 } as const;

export interface FakeWebviewPanel {
  viewType: string;
  title: string;
  /** What `createWebviewPanel` got as show options and options; undefined for a restored one. */
  showOptions: unknown;
  options: unknown;
  iconPath: unknown;
  active: boolean;
  visible: boolean;
  disposed: boolean;
  revealed: unknown[][];
  webview: {
    html: string;
    options: unknown;
    cspSource: string;
    /** Everything the host posted, in order. */
    posted: unknown[];
    asWebviewUri(uri: Uri): Uri;
    postMessage(message: unknown): Promise<boolean>;
    onDidReceiveMessage: (listener: (message: unknown) => void) => { dispose(): void };
  };
  /** The webview sends a message to the host. */
  receive(message: unknown): void;
  /** VS Code shows, hides, activates or deactivates the panel. */
  setState(state: { active?: boolean; visible?: boolean }): void;
  reveal(...args: unknown[]): void;
  onDidChangeViewState: (listener: (e: unknown) => void) => { dispose(): void };
  onDidDispose: (listener: () => void) => { dispose(): void };
  dispose(): void;
}

function webviewPanel(viewType: string, title: string, showOptions: unknown, options: unknown) {
  const received = new EventEmitter<unknown>();
  const viewState = new EventEmitter<unknown>();
  const disposed = new EventEmitter<void>();
  const panel: FakeWebviewPanel = {
    viewType,
    title,
    showOptions,
    options,
    iconPath: undefined,
    active: true,
    visible: true,
    disposed: false,
    revealed: [],
    webview: {
      html: '',
      options,
      cspSource: 'https://webview.test',
      posted: [],
      asWebviewUri: (uri) => new Uri(`https://webview.test${uri.fsPath}`, '', 'https'),
      postMessage: (message) => {
        // Like VS Code: a message to a disposed panel goes nowhere.
        if (!panel.disposed) panel.webview.posted.push(message);
        return Promise.resolve(!panel.disposed);
      },
      onDidReceiveMessage: received.event,
    },
    receive: (message) => received.fire(message),
    setState: (state) => {
      panel.active = state.active ?? panel.active;
      panel.visible = state.visible ?? panel.visible;
      viewState.fire({ webviewPanel: panel });
    },
    reveal: (...args) => {
      panel.revealed.push(args);
      panel.active = true;
      panel.visible = true;
      viewState.fire({ webviewPanel: panel });
    },
    onDidChangeViewState: viewState.event,
    onDidDispose: disposed.event,
    dispose: () => {
      if (panel.disposed) return;
      panel.disposed = true;
      disposed.fire();
    },
  };
  mock.panels.push(panel);
  return panel;
}

export const QuickPickItemKind = { Separator: -1, Default: 0 } as const;

export const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 } as const;

/** `window.createQuickPick`: the properties the code sets, and the user's actions as methods. */
export class FakeQuickPick<T> {
  title: string | undefined;
  placeholder: string | undefined;
  canSelectMany = false;
  matchOnDescription = false;
  matchOnDetail = false;
  buttons: readonly unknown[] = [];
  items: readonly T[] = [];
  selectedItems: readonly T[] = [];
  visible = false;
  disposed = false;
  private readonly accepted = new EventEmitter<void>();
  private readonly hidden = new EventEmitter<void>();
  private readonly button = new EventEmitter<unknown>();
  private readonly itemButton = new EventEmitter<{ item: T; button: unknown }>();
  readonly onDidAccept = this.accepted.event;
  readonly onDidHide = this.hidden.event;
  readonly onDidTriggerButton = this.button.event;
  readonly onDidTriggerItemButton = this.itemButton.event;
  show(): void {
    this.visible = true;
  }
  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.hidden.fire();
  }
  dispose(): void {
    this.disposed = true;
    this.hide();
  }
  /** The user presses Enter with the selected items. */
  accept(): void {
    this.accepted.fire();
  }
  /** The user clicks a button of the title bar. */
  triggerButton(button: unknown): void {
    this.button.fire(button);
  }
  /** The user clicks a button of an item. */
  triggerItemButton(item: T, button: unknown): void {
    this.itemButton.fire({ item, button });
  }
}

/** `window.withProgress`: its options, what the task reported, and a token the test cancels. */
export interface FakeProgress {
  options: unknown;
  reports: { message?: string; increment?: number }[];
  token: {
    isCancellationRequested: boolean;
    onCancellationRequested: (listener?: () => void) => { dispose(): void };
  };
  /** The user presses Cancel: the token's listeners run. */
  cancel(): void;
}

/** A watcher of `workspace.createFileSystemWatcher`: the tests fire its events. */
export interface FakeWatcher {
  glob: string;
  created: EventEmitter<Uri>;
  deleted: EventEmitter<Uri>;
  changed: EventEmitter<Uri>;
  disposed: boolean;
}
