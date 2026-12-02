/** The extension ID, publisher and name of package.json. */
export const EXTENSION_ID = 'KingOfKalk.vscode-ext-opencode';

/** Command IDs; every one is also in `contributes.commands` of package.json. */
export const COMMANDS = {
  showVersion: 'opencode.showVersion',
  /** SPEC-PLAT-04 */
  showLog: 'opencode.logs.show',
  /** SPEC-PLAT-04, SPEC-INST-13 */
  showServerLog: 'opencode.logs.showServer',
  /** SPEC-INST-06: "Restart" and "Retry" after a failure. */
  retry: 'opencode.instance.retry',
  /** OS-5: a terminal with `opencode auth login --server <url>` against the own instance. */
  login: 'opencode.auth.login',
  /** SPEC-SES-02, SPEC-SES-06: `POST /api/session`, then the chat editor opens. */
  sessionNew: 'opencode.session.new',
  /** SPEC-SES-02, SPEC-SES-06: a row click, or a Quick Pick without a session ID. */
  sessionOpen: 'opencode.session.open',
  /** Welcome content of the Sessions view: opens a section of the user guide (argument: its anchor). */
  guideOpen: 'opencode.guide.open',
  /**
   * SPEC-CHAT-01, SPEC-SES-06: closes the chat editor of a session (argument: its ID), else the
   * active one. The "Close" button of a deleted session runs it.
   */
  chatClose: 'opencode.chat.close',
} as const;

/** The webview panels (SPEC-CHAT-01). */
export const VIEW_TYPES = {
  chat: 'opencode.chat',
} as const;

/** The view container and views (SPEC-SES-01). */
export const VIEWS = {
  container: 'opencode',
  sessions: 'opencode.sessions',
} as const;

/** Context keys the `when` clauses of the contributions read. */
export const CONTEXT = {
  /** Which welcome content the Sessions view shows (SPEC-SES-01), see `welcomeState`. */
  sessionsWelcome: 'opencode.sessions.welcome',
} as const;

/** Anchors of docs/user-guide.md that the extension opens. */
export const GUIDE_SECTIONS = {
  install: 'install',
  setUp: 'set-up-opencode',
  providerLogin: 'provider-login',
} as const;

/** Settings; every one is also in `contributes.configuration` of package.json. */
export const SETTINGS = {
  /** SPEC-INST-01, SPEC-INST-11 */
  binaryPath: 'opencode.binaryPath',
} as const;

/** Keys in `globalState`. */
export const STATE = {
  /** The versions above the tested range that were warned about once (SPEC-INST-01 AC-3). */
  warnedVersions: 'opencode.warnedVersions',
} as const;

/** The user guide in the .vsix (SPEC-DIST-03). */
export const USER_GUIDE = 'docs/user-guide.md';

/** Commands of VS Code itself. */
export const BUILTIN_COMMANDS = {
  markdownPreview: 'markdown.showPreview',
  openSettings: 'workbench.action.openSettings',
  manageTrust: 'workbench.trust.manage',
} as const;
