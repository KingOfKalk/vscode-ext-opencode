// A small stand-in for the `vscode` module, for unit tests of the VS Code side (host.ts). Only
// what host.ts uses; vitest.config.mjs maps `vscode` to this file. Tests read and reset `mock`.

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
    getChildren(): unknown[];
    getTreeItem(element: never): TreeItem;
    onDidChangeTreeData: (listener: () => void) => { dispose(): void };
  };
  visible: boolean;
  message: string | undefined;
  description: string | undefined;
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
  /** What the user picks in `showQuickPick`: given the items, the one to pick. */
  pick: undefined as ((items: unknown[]) => unknown) | undefined,
  /** The options and items of every `showQuickPick`. */
  quickPicks: [] as { items: unknown[]; options: unknown }[],
  notifications: [] as { kind: 'error' | 'warning' | 'info'; message: string; items: string[] }[],
  terminals: [] as FakeTerminal[],
  /** Listeners of `workspace.onDidChangeWorkspaceFolders`. */
  foldersChanged: new EventEmitter<unknown>(),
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
  reset(): void {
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
    mock.quickPicks.length = 0;
    mock.notifications.length = 0;
    mock.terminals.length = 0;
    mock.terminalClosed.dispose();
    mock.foldersChanged.dispose();
    mock.commands.clear();
    mock.executed.length = 0;
  },
  /** All text of a channel. */
  text(name: string): string {
    return mock.channels.get(name)?.lines.join('\n') ?? '';
  },
};

function notify(kind: 'error' | 'warning' | 'info') {
  return (message: string, ...items: string[]) => {
    mock.notifications.push({ kind, message, items });
    return Promise.resolve(undefined);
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
    const view: FakeTreeView = {
      id,
      provider: options.treeDataProvider,
      visible: mock.viewVisible,
      message: undefined,
      description: undefined,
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
  getConfiguration: () => ({
    get: <T>(key: string, defaultValue: T): T =>
      mock.settings.has(key) ? (mock.settings.get(key) as T) : defaultValue,
  }),
  onDidGrantWorkspaceTrust: () => disposable,
  onDidChangeWorkspaceFolders: mock.foldersChanged.event,
};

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
};

export const l10n = {
  t: (message: string, ...args: unknown[]) =>
    message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
};

export class Uri {
  constructor(
    readonly fsPath: string,
    readonly fragment = '',
    readonly scheme = 'file',
  ) {}

  static file(path: string): Uri {
    return new Uri(path);
  }

  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri([base.fsPath, ...parts].join('/'));
  }

  with(change: { fragment?: string }): Uri {
    return new Uri(this.fsPath, change.fragment ?? this.fragment, this.scheme);
  }
}
