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
