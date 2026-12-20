// What the uninstall test's runner (uninstall.mjs, outside) and its driver (uninstall-driver.ts, in
// the extension host) share: the files of the run directory (#430), and how the runner reads what
// VS Code has done with the uninstalled extension (#472).

/**
 * The phases: a window without a folder, a session, then VS Code twice more after
 * `code --uninstall-extension` (`after` with the workspace, `again` without a folder).
 */
export const UNINSTALL_PHASES = /** @type {const} */ (['empty', 'session', 'after', 'again']);

/**
 * Files in the run directory. `phase` is written by the runner before each start of VS Code;
 * `ready` by the driver once the session runs (in `after` and `again`: once it has started);
 * `go` by the runner once it has uninstalled the extension (in `after` and `again`: once VS Code's
 * clean-up has settled); `report-<phase>.json` by the driver before it quits VS Code.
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

/** @param {string} text */
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The entries of VS Code's `.obsolete` file (in the extensions folder) that name the extension
 * `id`, sorted. VS Code lists there, as `{"<id>-<version>[-<platform>]": true}`, the extensions it
 * removes at its next start (SPEC-INST-14, #472). Any case; an entry of another extension whose
 * name only starts with `id` does not count. A missing, empty or unreadable file lists none, as
 * for VS Code.
 * @param {string | undefined} raw the file's text; undefined if it does not exist
 * @param {string} id
 * @returns {string[]}
 */
export function markedEntries(raw, id) {
  if (raw === undefined || raw.trim() === '') return [];
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const key = new RegExp(`^${escape(id)}-\\d`, 'i');
  return Object.entries(parsed)
    .filter(([name, value]) => value === true && key.test(name))
    .map(([name]) => name)
    .sort();
}

/** At most this many lines of `cleanupLines`, the last ones. */
export const CLEANUP_LINES_MAX = 20;

/**
 * The lines of a VS Code log that tell how it removes the uninstalled extension `id`: the marking
 * ("Marked extension as removed", 1.95.0: "… as uninstalled"), the removal ("Deleted marked for
 * removal extension from disk", 1.95.0: "Deleted uninstalled extension from disk") and, at log
 * level debug, the clean-up's decision at the start. For the report only; at most
 * `CLEANUP_LINES_MAX`, the last ones.
 * @param {string} log
 * @param {string} id
 * @returns {string[]}
 */
export function cleanupLines(log, id) {
  const lower = id.toLowerCase();
  const lines = log
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(
      (line) =>
        (line.toLowerCase().includes(lower) && /marked|deleted|removing/i.test(line)) ||
        /marked as removed|uninstalled extensions/i.test(line),
    );
  return lines.slice(-CLEANUP_LINES_MAX);
}

/**
 * @typedef {'not marked' | 'marked' | 'removing' | 'removed' | 'unexpected'} CleanupStage
 */

/**
 * Where VS Code's removal of the uninstalled extension stands (SPEC-INST-14 AC-2, #472). VS Code
 * marks an extension that is in no profile any more in `.obsolete`; the clean-up at the start of
 * VS Code's shared process removes a marked extension: first the extension's folder in the
 * `globalStorage` of the default profile, then its folder in the extensions directory, then the
 * mark.
 * - `not marked`: everything is still there and nothing marks it.
 * - `marked`: marked, the folders still there: the next start removes them.
 * - `removing`: marked, a folder already gone: the clean-up runs.
 * - `removed`: both folders and the mark gone.
 * - `unexpected`: a state the clean-up never leaves (a folder gone without a mark, the global
 *   storage left behind the extension's folder).
 * @param {{ marked: boolean, extensionFolder: boolean, globalStorage: boolean }} state
 * @returns {CleanupStage}
 */
export function cleanupStage({ marked, extensionFolder, globalStorage }) {
  if (marked) return extensionFolder && globalStorage ? 'marked' : 'removing';
  if (!extensionFolder) return globalStorage ? 'unexpected' : 'removed';
  return globalStorage ? 'not marked' : 'unexpected';
}

/**
 * The stages the test accepts once VS Code has settled, per start after the uninstall (#472):
 * - `after`, the first start: the extension is marked by then (by the `code --uninstall-extension`
 *   process or at this start), and the clean-up of this start removes it only if the mark was
 *   there before the clean-up read `.obsolete` (a race inside VS Code: either is right).
 * - `again`, the second start: removed.
 * @type {Readonly<Record<'after' | 'again', readonly CleanupStage[]>>}
 */
export const EXPECTED_STAGES = { after: ['marked', 'removed'], again: ['removed'] };
