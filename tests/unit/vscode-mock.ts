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

export const mock = {
  logLevel: 3,
  trusted: true,
  settings: new Map<string, unknown>(),
  folders: undefined as { uri: { scheme: string; fsPath: string } }[] | undefined,
  channels: new Map<string, FakeChannel>(),
  notifications: [] as { kind: 'error' | 'warning' | 'info'; message: string; items: string[] }[],
  terminals: [] as unknown[],
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  executed: [] as unknown[][],
  reset(): void {
    mock.logLevel = 3;
    mock.trusted = true;
    mock.settings.clear();
    mock.folders = undefined;
    mock.channels.clear();
    mock.notifications.length = 0;
    mock.terminals.length = 0;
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
  showErrorMessage: notify('error'),
  showWarningMessage: notify('warning'),
  showInformationMessage: notify('info'),
  createTerminal: (options: unknown) => {
    mock.terminals.push(options);
    return { show: () => undefined };
  },
};

export const workspace = {
  get isTrusted() {
    return mock.trusted;
  },
  get workspaceFolders() {
    return mock.folders;
  },
  getConfiguration: () => ({
    get: <T>(key: string, defaultValue: T): T =>
      mock.settings.has(key) ? (mock.settings.get(key) as T) : defaultValue,
  }),
  onDidGrantWorkspaceTrust: () => disposable,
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
