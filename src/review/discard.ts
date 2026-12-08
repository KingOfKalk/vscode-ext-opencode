// Accept and Discard per file (SPEC-CHG-05; FR-CHG-03, FR-CHG-15.2; decisions 7 and 10 of #16):
// what they decide and in which order; the file system and the dialogs come through `DiscardFiles`
// and `DiscardUi` (discardHost.ts is the VS Code side), so the unit tests drive it directly.
//
// - Accept sets the state `accepted` (states.ts); no file changes. Only once the turn has ended,
//   and never for a discarded change.
// - Discard works only on a change the review manager lists (`patches`, never a path of the
//   webview), only while the session and its subagents are idle ("Stop the agent first to
//   discard."). Its file is the change's `file` from the Git root of the session's folder: a
//   confined path (`isConfinedPath`), in a workspace folder by real path, not through a link out of
//   one (files.ts); it is looked up and read again right before the write, and the write goes only
//   if the file is still what was read.
// - What it writes comes only from OpenCode's whole-file patch, parsed and applied within the
//   bounds of OpenCode's 10 MB cap (`OPEN_DIFF_LIMITS`, as Open diff; the refinement of #233):
//   - modified: the reverse of the patch (cut to 3 lines of context, patch.ts) applied to the file
//     now; one edit over the lines that differ, then saved (undoable with Ctrl+Z in its editor);
//   - added: the file is deleted only if the change is `added`, the patch `isNew` and the reverse
//     apply leaves the empty text (the file holds just the agent's lines; review of #256); a file
//     the user changed since is left alone (no modal: when in doubt, nothing is written);
//   - deleted: the file is created again from the "before" side, never over a file that exists;
//   - a conflict (the lines are not there, twice, the work limit; a modified file that is gone; a
//     deleted file that exists again) asks first: "Restore the content before this change
//     (overwrites later changes)" writes the whole "before" side.
// - Refused with "Use Revert to before this message" (decision 10): a binary, truncated or non-UTF-8
//   change (`noBefore`), a symbolic link (git's mode 120000 in the patch, or a link on disk: a write
//   would follow it), a file that is no UTF-8 text now, mixed line ends (VS Code's editor would make
//   them one), a mode-only change (nothing to restore) and a patch that does not parse. An editor
//   with unsaved changes to the file blocks it: "Save or revert your unsaved changes to <name> first."
// - Then one note to the agent per burst, `synthetic {text, resume: false}`, naming the discarded
//   paths (quoted as JSON strings, at most `MAX_NOTE_PATHS`, then "and N more"), and the state
//   `discarded` in one metadata write per burst. A note that fails keeps the state and warns "The
//   agent was not told.".
// - One file goes without a modal (decision 7); a message says how to undo it and has "Undo", which
//   puts back each file as it was right before the discard (the agent's version, and nothing of the
//   user's is lost), if the file is still what the discard left, and sets the states back.
// Logs name session IDs and counts, never a path or a text.
import { isBinary, isConfinedPath, parsePatch, reverseApply, sides } from './patch';
import type { FilePatch } from './patch';
import { plural } from '../plural';
import type { WorkspaceFile } from './files';
import type { ChangePatches } from './manager';
import { OPEN_DIFF_LIMITS } from './sides';
import type { ReviewState } from './states';

/** A note names at most this many paths, then "and N more". */
export const MAX_NOTE_PATHS = 50;

/** The bounds of a patch Discard parses and applies: OpenCode's 10 MB cap, as Open diff's. */
export const DISCARD_LIMITS = OPEN_DIFF_LIMITS;

/** A file of a change, as Discard finds it now. */
export type DiskFile =
  | { state: 'missing' }
  /**
   * Its text (a BOM stays, as U+FEFF; bytes that are no UTF-8 read as U+FFFD); `dirty`: an editor
   * has unsaved changes to it.
   */
  | { state: 'text'; text: string; dirty: boolean }
  | { state: 'link' }
  /** A folder, too large, not readable. */
  | { state: 'unreadable' };

/** How a write ended: done, refused because the file is no longer what was read, or failed. */
export type WriteOutcome = 'done' | 'changed' | 'lineEnds' | 'failed';

/** One write of a discard (or of its undo). */
export type Step =
  /** Replace the text `expected` (the file now) with `text`: one edit, then save. */
  | { kind: 'edit'; expected: string; text: string }
  /** Create the file with `text`; never over a file that exists. */
  | { kind: 'create'; text: string }
  /** Delete the file, if it still holds `expected`. */
  | { kind: 'delete'; expected: string };

/** Why a change cannot be discarded. */
export type Refusal =
  /** Binary, truncated, not UTF-8, a link, mixed line ends, mode only: Revert does it. */
  | 'useRevert'
  /** An editor has unsaved changes to the file. */
  | 'unsaved'
  /** An added file the user changed since: it is not deleted. */
  | 'changedSince';

/** What a discard of one change would do. */
export type Plan =
  | { kind: 'refused'; reason: Refusal }
  /** The change comes out cleanly; `step` undefined: nothing to write (an added file already gone). */
  | { kind: 'clean'; step?: Step }
  /** The change does not come out on its own: `step` restores the whole "before" side, if asked. */
  | { kind: 'conflict'; step: Step };

/** The file system as Discard needs it (discardHost.ts; files.ts for the lookups). */
export interface DiscardFiles {
  /** The Git root above a folder (where OpenCode's paths start). */
  root(directory: string): Promise<string | undefined>;
  /** The lookup of files.ts: a file of a change in a workspace folder, by real path. */
  resolver(root: string): Promise<(path: string) => Promise<WorkspaceFile | undefined>>;
  /** What is at `file` now; an editor's unsaved text wins (`dirty`). */
  read(file: string): Promise<DiskFile>;
  /** Carries out a step on `file`: `changed` if the file is no longer what the step expects. */
  write(file: string, step: Step): Promise<WriteOutcome>;
}

/** The dialogs and messages (discardHost.ts). */
export interface DiscardUi {
  /** A modal with one action besides Cancel; true if the action was chosen. */
  confirm(message: string, detail: string, action: string): Promise<boolean>;
  /** A message with buttons; resolves to the button chosen, undefined if it was closed. */
  info(message: string, ...actions: string[]): PromiseLike<string | undefined>;
  warn(message: string): void;
}

/** What Discard needs of the review manager (`ReviewManager` has all of it). */
export interface DiscardSource {
  patches(sessionID: string, turn: string, path: string): Promise<ChangePatches | undefined>;
  setStates(
    sessionID: string,
    turn: string,
    files: ReadonlyMap<string, ReviewState>,
  ): Promise<void>;
  stateOf(sessionID: string, turn: string, path: string): ReviewState;
  /** Whether the turn still runs: no Accept or Discard before it ended. */
  running(sessionID: string, turn: string): boolean;
}

export interface ReviewActionsDeps {
  source: DiscardSource;
  store: {
    session(id: string): { directory?: string } | undefined;
    /** The session or a subagent of it works. */
    treeBusy(id: string): boolean;
  };
  /** The client while connected: the note goes through it. */
  client():
    | { synthetic(sessionID: string, body: { text: string; resume: boolean }): Promise<unknown> }
    | undefined;
  files: DiscardFiles;
  ui: DiscardUi;
  log: { info(message: string): void; debug(message: string): void; warn(message: string): void };
  t: (message: string, ...args: (string | number)[]) => string;
  /** The display language (`env.language`), for the plural forms; English if not given. */
  language?: string;
}

/** A change by its turn and path. */
export interface ChangeRef {
  turn: string;
  path: string;
}

/** A file's name, the last segment of OpenCode's path. */
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const BOM = '\uFEFF';
export const withoutBom = (text: string) => (text.startsWith(BOM) ? text.slice(1) : text);

/** The kinds of line ends in a text: LF, CRLF and a lone CR. */
export function lineEnds(text: string): { lf: number; crlf: number; cr: number } {
  const ends = { lf: 0, crlf: 0, cr: 0 };
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 10) ends.lf++;
    else if (code === 13) {
      if (text.charCodeAt(at + 1) === 10) {
        ends.crlf++;
        at++;
      } else ends.cr++;
    }
  }
  return ends;
}

/**
 * Whether a text has line ends VS Code's editor would change: LF and CRLF mixed, or a lone CR
 * (the editor keeps one kind per document).
 */
export function mixedLineEnds(text: string): boolean {
  const { lf, crlf, cr } = lineEnds(text);
  return cr > 0 || (lf > 0 && crlf > 0);
}

/** The one kind of line end of a text, if it has any. */
export function lineEndOf(text: string): '\n' | '\r\n' | undefined {
  const { lf, crlf } = lineEnds(text);
  return crlf > 0 ? '\r\n' : lf > 0 ? '\n' : undefined;
}

/**
 * The one edit that turns `from` into `to`, over whole lines: the lines both start with and end
 * with stay; `start` and `end` are offsets in `from` (at line starts, or its end), `insert` the
 * text that replaces them. Undefined if the texts are equal.
 */
export function lineEdit(
  from: string,
  to: string,
): { start: number; end: number; insert: string } | undefined {
  if (from === to) return undefined;
  const shortest = Math.min(from.length, to.length);
  let prefix = 0;
  while (prefix < shortest && from.charCodeAt(prefix) === to.charCodeAt(prefix)) prefix++;
  // Back to the start of the line the texts first differ in.
  const start = prefix === 0 ? 0 : from.lastIndexOf('\n', prefix - 1) + 1;
  let suffix = 0;
  const room = shortest - start;
  while (
    suffix < room &&
    from.charCodeAt(from.length - 1 - suffix) === to.charCodeAt(to.length - 1 - suffix)
  ) {
    suffix++;
  }
  // On to the start of a line: the kept end begins right after a line break (or is empty).
  let end = from.length - suffix;
  while (end < from.length && end > start && from.charCodeAt(end - 1) !== 10) end++;
  const kept = from.length - end;
  return { start, end, insert: to.slice(start, to.length - kept) };
}

/** git's mode of a symbolic link in a patch's header (before its first hunk). */
function isLinkPatch(patch: string): boolean {
  const hunk = patch.search(/^@@/m);
  const header = hunk < 0 ? patch : patch.slice(0, hunk);
  return /^(?:new file |deleted file |old |new )?mode 120000\s*$/m.test(header);
}

/** A text that is no UTF-8 text now: a NUL near its start, or U+FFFD for bytes that are no UTF-8. */
const notText = (text: string) => isBinary(text) || text.includes('\uFFFD');

/**
 * What a discard of a change would do with its file as it is now (SPEC-CHG-05): pure, from
 * OpenCode's whole-file patch and the file. A step's texts keep a BOM as the patch and the file
 * have it; the host keeps the file's own BOM.
 */
export function planDiscard(patches: ChangePatches, now: DiskFile): Plan {
  const refused = (reason: Refusal): Plan => ({ kind: 'refused', reason });
  const { change, whole } = patches;
  if (change.binary || change.truncated || change.noBefore === true || !whole) {
    return refused('useRevert');
  }
  if (isLinkPatch(whole.patch)) return refused('useRevert');
  const parsed = parsePatch(whole.patch, DISCARD_LIMITS);
  const file: FilePatch | undefined =
    parsed.ok && parsed.value.length === 1 ? parsed.value[0] : undefined;
  if (!file || file.binary) return refused('useRevert');
  // The patch must say what the change says (git's headers: OpenCode's patches have them, P1).
  if (change.kind === 'added' ? !file.isNew : file.isNew) return refused('useRevert');
  if (change.kind === 'deleted' ? !file.isDeleted : file.isDeleted) return refused('useRevert');
  // A mode-only change: nothing to restore.
  if (change.kind === 'modified' && file.hunks.length === 0) return refused('useRevert');
  if (now.state === 'link' || now.state === 'unreadable') return refused('useRevert');
  if (now.state === 'text') {
    if (now.dirty) return refused('unsaved');
    if (notText(now.text) || mixedLineEnds(now.text)) return refused('useRevert');
  }
  const current = now.state === 'text' ? now.text : '';
  const applied = reverseApply(current, file, DISCARD_LIMITS);
  if (applied.status === 'error') return refused('useRevert');
  /** The modal's restore: the whole "before" side over the file, or as a new file if it is gone. */
  const restore = (): Plan => {
    const text = beforeSide(file);
    if (text === undefined) return refused('useRevert');
    if (now.state === 'missing') return { kind: 'conflict', step: { kind: 'create', text } };
    return checked({ kind: 'conflict', step: { kind: 'edit', expected: current, text } });
  };
  switch (change.kind) {
    case 'added':
      if (now.state === 'missing') return { kind: 'clean' };
      // Deleted only as a whole: the file holds just the agent's lines (review of #256).
      if (applied.status === 'applied' && applied.text === '' && file.isNew) {
        return { kind: 'clean', step: { kind: 'delete', expected: current } };
      }
      return refused('changedSince');
    case 'deleted':
      if (now.state === 'missing' && applied.status === 'applied') {
        return { kind: 'clean', step: { kind: 'create', text: applied.text } };
      }
      return restore();
    case 'modified':
      if (now.state === 'missing') return restore();
      if (applied.status === 'applied') {
        return checked({
          kind: 'clean',
          step: { kind: 'edit', expected: current, text: applied.text },
        });
      }
      return restore();
  }
}

/** An edit whose new text VS Code's editor would change (mixed line ends) goes to Revert. */
function checked(plan: Plan): Plan {
  if (plan.kind === 'refused' || plan.step?.kind !== 'edit') return plan;
  const { expected, text } = plan.step;
  if (notText(text) || mixedLineEnds(text) || mixedLineEnds(expected + text)) {
    return { kind: 'refused', reason: 'useRevert' };
  }
  return plan;
}

/**
 * The note to the agent (SPEC-CHG-05): the discarded paths, each as a JSON string (a quote or a
 * line break in a path stays inside it), at most `MAX_NOTE_PATHS`, then "and N more". English: it
 * is for the model. Undefined for no path.
 */
export function discardNote(paths: readonly string[]): string | undefined {
  if (paths.length === 0) return undefined;
  const shown = paths.slice(0, MAX_NOTE_PATHS).map((path) => JSON.stringify(path));
  const more = paths.length - shown.length;
  const list = more > 0 ? `${shown.join(', ')} and ${String(more)} more` : shown.join(', ');
  return paths.length === 1
    ? `The user discarded your changes to ${list}; the file is back to its content before your change.`
    : `The user discarded your changes to ${String(paths.length)} files: ${list}; the files are back to their content before your changes.`;
}

/** A file one discard wrote, and what puts it back. */
interface Discarded {
  turn: string;
  path: string;
  file: string;
  /** The state before the discard, set again by Undo. */
  state: ReviewState;
  /** The step that puts the file back as it was before the discard; none: nothing was written. */
  undo?: Step;
}

/** The step that undoes `step`, from what the file was before it. */
function undoOf(step: Step, was: DiskFile): Step | undefined {
  switch (step.kind) {
    case 'edit':
      return { kind: 'edit', expected: step.text, text: step.expected };
    case 'create':
      // The file the discard created (a deleted one) goes again, if it is still as created.
      return { kind: 'delete', expected: step.text };
    case 'delete':
      return was.state === 'text' ? { kind: 'create', text: was.text } : undefined;
  }
}

/** Accept and Discard (SPEC-CHG-05): what the chat editors and the commands run. */
export class ReviewActions {
  /** One discard (or undo) at a time per session. */
  private readonly running = new Set<string>();

  constructor(private readonly deps: ReviewActionsDeps) {}

  /**
   * Accept (FR-CHG-03): the state `accepted` for the changes of an ended turn that are not
   * discarded, in one metadata write per burst. A failed write warns.
   */
  async accept(sessionID: string, changes: readonly ChangeRef[]): Promise<void> {
    const { source, log, ui } = this.deps;
    const t = this.deps.t;
    const byTurn = new Map<string, Map<string, ReviewState>>();
    for (const { turn, path } of changes) {
      if (source.running(sessionID, turn)) continue;
      if (source.stateOf(sessionID, turn, path) !== 'unreviewed') continue;
      let files = byTurn.get(turn);
      if (!files) {
        files = new Map();
        byTurn.set(turn, files);
      }
      files.set(path, 'accepted');
    }
    if (byTurn.size === 0) return;
    try {
      await Promise.all(
        [...byTurn].map(([turn, files]) => source.setStates(sessionID, turn, files)),
      );
    } catch (error) {
      log.warn(
        `Could not accept changes of session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`,
      );
      ui.warn(t('The review state could not be saved.'));
    }
  }

  /**
   * Discard (SPEC-CHG-05) of 1..n changes of a session, one after the other: each refused, asked
   * or written as `planDiscard` says, checked again right before its write; then one note and one
   * metadata write for those written, and a message with Undo.
   */
  async discard(sessionID: string, changes: readonly ChangeRef[]): Promise<void> {
    const { ui } = this.deps;
    const t = this.deps.t;
    if (changes.length === 0) return;
    if (this.running.has(sessionID)) {
      ui.warn(t('A discard in this session is already on its way.'));
      return;
    }
    this.running.add(sessionID);
    try {
      const done = await this.discardAll(sessionID, changes);
      if (done.length > 0) await this.finish(sessionID, done);
    } finally {
      this.running.delete(sessionID);
    }
  }

  /** Busy or not connected: nothing is read or written. */
  private refusal(sessionID: string): string | undefined {
    const t = this.deps.t;
    if (this.deps.store.treeBusy(sessionID)) return t('Stop the agent first to discard.');
    if (!this.deps.client()) return t('Not connected to OpenCode.');
    return undefined;
  }

  /** The lookup of the session's files, from the Git root of its folder; undefined: none. */
  private async lookup(
    sessionID: string,
  ): Promise<((path: string) => Promise<WorkspaceFile | undefined>) | undefined> {
    const { files, store } = this.deps;
    const directory = store.session(sessionID)?.directory;
    if (directory === undefined) return undefined;
    try {
      const root = await files.root(directory);
      if (root === undefined) return undefined;
      const resolve = await files.resolver(root);
      return async (path) => {
        // The write target is the change's own path, and only a confined one (#256).
        if (!isConfinedPath(path)) return undefined;
        try {
          return await resolve(path);
        } catch {
          return undefined;
        }
      };
    } catch {
      return undefined;
    }
  }

  private async discardAll(sessionID: string, changes: readonly ChangeRef[]): Promise<Discarded[]> {
    const { source, files, ui, log } = this.deps;
    const t = this.deps.t;
    const done: Discarded[] = [];
    const refused = this.refusal(sessionID);
    if (refused !== undefined) {
      ui.warn(refused);
      return done;
    }
    const resolve = await this.lookup(sessionID);
    for (const { turn, path } of changes) {
      const name = nameOf(path);
      const stop = this.refusal(sessionID);
      if (stop !== undefined) {
        ui.warn(stop);
        break;
      }
      if (source.running(sessionID, turn)) continue;
      const state = source.stateOf(sessionID, turn, path);
      if (state === 'discarded') continue;
      const patches = await source.patches(sessionID, turn, path);
      if (!patches) {
        ui.warn(t('This change is no longer available.'));
        continue;
      }
      const found = resolve ? await resolve(path) : undefined;
      if (!found) {
        ui.warn(t('{0} is not in a workspace folder, so it is not discarded.', name));
        continue;
      }
      const plan = planDiscard(patches, await files.read(found.file));
      if (plan.kind === 'refused') {
        ui.warn(this.refusalText(plan.reason, name));
        continue;
      }
      if (plan.kind === 'conflict') {
        const go = t('Restore the content before this change (overwrites later changes)');
        const asked = await ui.confirm(
          t('The change to {0} cannot be taken out on its own: the file changed since.', name),
          t('Restoring writes the whole file as it was before this change.'),
          go,
        );
        if (!asked) continue;
      }
      // Checked again right before the write: still idle, the same file, still what was read.
      const again = this.refusal(sessionID);
      if (again !== undefined) {
        ui.warn(again);
        break;
      }
      const recheck = resolve ? await resolve(path) : undefined;
      if (recheck?.file !== found.file) {
        ui.warn(t('{0} is not in a workspace folder, so it is not discarded.', name));
        continue;
      }
      const was = await files.read(found.file);
      // The write goes only as planned (and, for a conflict, as the user agreed to).
      if (!sameStep(plan, planDiscard(patches, was))) {
        ui.warn(t('{0} changed while it was discarded. Nothing was written.', name));
        continue;
      }
      const { step } = plan;
      if (step) {
        const outcome = await this.write(found.file, step);
        if (outcome !== 'done') {
          ui.warn(this.writeText(outcome, name));
          continue;
        }
      }
      const discarded: Discarded = { turn, path, file: found.file, state };
      const undo = step ? undoOf(step, was) : undefined;
      if (undo) discarded.undo = undo;
      done.push(discarded);
    }
    log.debug(
      `Discard in session ${sessionID}: ${String(done.length)} of ${String(changes.length)} files`,
    );
    return done;
  }

  private async write(file: string, step: Step): Promise<WriteOutcome> {
    try {
      return await this.deps.files.write(file, step);
    } catch {
      return 'failed';
    }
  }

  /** The states, the note, and the message with Undo, for the files a discard wrote. */
  private async finish(sessionID: string, done: readonly Discarded[]): Promise<void> {
    const { source, ui, log } = this.deps;
    const t = this.deps.t;
    const language = this.deps.language ?? 'en';
    const byTurn = new Map<string, Map<string, ReviewState>>();
    for (const { turn, path } of done) {
      let files = byTurn.get(turn);
      if (!files) {
        files = new Map();
        byTurn.set(turn, files);
      }
      files.set(path, 'discarded');
    }
    const note = discardNote(done.map((each) => each.path));
    const [states, told] = await Promise.allSettled([
      Promise.all([...byTurn].map(([turn, files]) => source.setStates(sessionID, turn, files))),
      (async () => {
        const api = this.deps.client();
        if (!api || note === undefined) throw new Error('not connected');
        await api.synthetic(sessionID, { text: note, resume: false });
      })(),
    ]);
    log.info(`Discarded ${String(done.length)} files of a session`);
    if (states.status === 'rejected') {
      log.warn(`Could not save the review states of session ${sessionID}`);
      ui.warn(t('The review state could not be saved.'));
    }
    if (told.status === 'rejected') {
      log.warn(`Could not tell the agent of session ${sessionID} about a discard`);
      ui.warn(t('The agent was not told.'));
    }
    const undo = t('Undo');
    const first = done[0];
    const message =
      done.length === 1 && first
        ? t(
            'Discarded the changes to {0}. Undo, or Ctrl+Z in its editor, puts them back.',
            nameOf(first.path),
          )
        : plural(
            done.length,
            {
              one: t('Discarded the changes to {0} file. Undo puts them back.', done.length),
              other: t('Discarded the changes to {0} files. Undo puts them back.', done.length),
            },
            language,
          );
    // Not awaited: the message stays while the user works on.
    void Promise.resolve(ui.info(message, undo)).then(async (chosen) => {
      if (chosen === undo) await this.undo(sessionID, done);
    });
  }

  /**
   * Undo of a discard: each file back as it was right before it, if it is still what the discard
   * left (else it says so and leaves it), and the states as they were. No note: the agent's version
   * is back.
   */
  private async undo(sessionID: string, done: readonly Discarded[]): Promise<void> {
    const { source, ui, log } = this.deps;
    const t = this.deps.t;
    if (this.running.has(sessionID)) {
      ui.warn(t('A discard in this session is already on its way.'));
      return;
    }
    this.running.add(sessionID);
    try {
      const back = new Map<string, Map<string, ReviewState>>();
      for (const each of done) {
        const name = nameOf(each.path);
        if (each.undo) {
          const outcome = await this.write(each.file, each.undo);
          if (outcome !== 'done') {
            ui.warn(
              outcome === 'changed'
                ? t('{0} changed since the discard, so Undo did not put it back.', name)
                : this.writeText(outcome, name),
            );
            continue;
          }
        }
        let files = back.get(each.turn);
        if (!files) {
          files = new Map();
          back.set(each.turn, files);
        }
        files.set(each.path, each.state);
      }
      try {
        await Promise.all(
          [...back].map(([turn, states]) => source.setStates(sessionID, turn, states)),
        );
      } catch {
        ui.warn(t('The review state could not be saved.'));
      }
      log.info(`Undid a discard of ${String(done.length)} files of a session`);
    } finally {
      this.running.delete(sessionID);
    }
  }

  private refusalText(reason: Refusal, name: string): string {
    const t = this.deps.t;
    switch (reason) {
      case 'useRevert':
        return t('{0} cannot be discarded on its own. Use Revert to before this message.', name);
      case 'unsaved':
        return t('Save or revert your unsaved changes to {0} first.', name);
      case 'changedSince':
        return t(
          '{0} changed since the agent created it, so it is not deleted. Use Revert to before this message.',
          name,
        );
    }
  }

  private writeText(outcome: Exclude<WriteOutcome, 'done'>, name: string): string {
    const t = this.deps.t;
    switch (outcome) {
      case 'changed':
        return t('{0} changed while it was discarded. Nothing was written.', name);
      case 'lineEnds':
        return t('{0} cannot be discarded on its own. Use Revert to before this message.', name);
      case 'failed':
        return t('Could not write {0}.', name);
    }
  }
}

/** Whether two plans write the same: the check right before the write. */
function sameStep(a: Plan, b: Plan): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'refused' || b.kind === 'refused') return false;
  const x = a.step;
  const y = b.step;
  if (x === undefined || y === undefined) return x === y;
  if (x.kind !== y.kind) return false;
  if (x.kind === 'edit' && y.kind === 'edit') return x.expected === y.expected && x.text === y.text;
  if (x.kind === 'create' && y.kind === 'create') return x.text === y.text;
  if (x.kind === 'delete' && y.kind === 'delete') return x.expected === y.expected;
  return false;
}

/**
 * The whole "before" side of a full-context patch (`sides` of patch.ts); undefined if it does not
 * rebuild, or holds U+FFFD (OpenCode's stand-in for bytes that are no UTF-8: nothing to restore).
 */
export function beforeSide(file: FilePatch): string | undefined {
  const both = sides(file, { fullContext: true });
  if (!both.ok || both.value.before.includes('\uFFFD')) return undefined;
  return both.value.before;
}
