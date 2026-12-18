// What the uninstall test's runner (uninstall.mjs, outside) and its driver (uninstall-driver.ts, in
// the extension host) share: the files of the run directory (#430).

/** The phases: a window without a folder, a session, then VS Code again after `code --uninstall-extension`. */
export const UNINSTALL_PHASES = /** @type {const} */ (['empty', 'session', 'after']);

/**
 * Files in the run directory. `phase` is written by the runner before each start of VS Code;
 * `ready` by the driver once the session runs; `go` by the runner once it has uninstalled the
 * extension; `report-<phase>.json` by the driver before it quits VS Code.
 */
export const UNINSTALL_FILES = {
  phase: 'phase',
  ready: 'ready',
  go: 'go',
  /** @param {string} phase */
  report: (phase) => `report-${phase}.json`,
};

/**
 * @typedef {{
 *   phase: string,
 *   installed: boolean,
 *   extensions: string[],
 *   released?: boolean,
 *   error?: string,
 * }} UninstallReport what the driver saw: whether the extension under test was installed, the
 *   extensions of the publisher it listed, whether the runner released it in time
 */
