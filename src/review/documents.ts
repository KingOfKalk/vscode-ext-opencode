// The native diff editor (SPEC-CHG-04, FR-CHG-02, -11): "Open diff" shows a changed file's content
// before the agent's change against the file now, "Open all" a turn's changed files in the
// multi-file diff editor.
//
// - The "before" side is a document of the scheme `opencode-before`:
//   `opencode-before:/<path>?session=<id>&turn=<id>&side=before|empty`, made with `Uri.from`; its
//   path ends in the file's name, so VS Code picks the file's language. A `TextDocumentContentProvider`
//   serves it from OpenCode's whole-file patch (sides.ts), only for a change the review manager
//   lists (`hasChange`, then `patches`): it never reads a file and trusts no part of the URI. Any
//   other URI (another extension's, a typed one), a dropped turn or a "before" side that cannot be
//   rebuilt (binary, truncated, not UTF-8) reads "This change is no longer available.". `empty` is
//   the empty side of an added file (left) or a deleted one (right), for a listed change only too.
//   When the manager reports a turn changed (a later step of a running turn, a revert), the open
//   documents of that turn are read again (`onDidChange`).
// - The file side is the real file, so the user can edit it there: OpenCode's path from the Git
//   root of the session's folder (files.ts), only in a workspace folder by real path, never through
//   a link out of one; else the diff does not open and a message says why.
// - Open all: `vscode.changes` with `[file, before, after]` per file, at most `MAX_OPEN_ALL`; files
//   that have no "before" side (binary, `noBefore`) or are outside the workspace folders are left
//   out; "Opened N of M files." says how many went.
// `task=` (a task's range, #235) and `opencode-after:` (held changes, v0.7.0) come later. Logs name
// session IDs and counts, never a path.
import * as vscode from 'vscode';
import { isId, SESSION_ID } from '../chat/checks';
import { plural } from '../plural';
import type { ChangeFiles, WorkspaceFile } from './files';
import type { Change, ChangePatches } from './manager';
import { fileSides, OPEN_DIFF_LIMITS } from './sides';

const t = vscode.l10n.t;

/** Finds the files of one session's changes (`ChangeFiles.resolver` from its Git root). */
type Resolve = (path: string) => Promise<WorkspaceFile | undefined>;

/** The scheme of the "before" side of a change (SPEC-CHG-04). */
export const BEFORE_SCHEME = 'opencode-before';

/** Open all opens at most this many files of a turn at once. */
export const MAX_OPEN_ALL = 500;

/** The longest path of a change a URI may name: as long as a `diffQuery`'s (`MAX_PATH_LENGTH`). */
export const MAX_URI_PATH = 4096;

/** At most this many files of an Open all are looked up at once. */
const RESOLVE_AT_ONCE = 8;

/** Which side a URI names: the content before the change, or no file (an empty side). */
export type BeforeSide = 'before' | 'empty';

/** What an `opencode-before:` URI names. */
export interface BeforeRef {
  sessionID: string;
  turn: string;
  /** OpenCode's path, from the Git root (`/` between segments). */
  path: string;
  side: BeforeSide;
}

/** The parts of a URI, as `Uri.from` takes them and a `Uri` has them. */
export interface UriParts {
  scheme: string;
  path: string;
  query: string;
}

/** The parts of the URI of a change's side: its path ends in the file's name (language mode). */
export function beforeParts(ref: BeforeRef): UriParts {
  const query = new URLSearchParams({ session: ref.sessionID, turn: ref.turn, side: ref.side });
  return { scheme: BEFORE_SCHEME, path: `/${ref.path}`, query: query.toString() };
}

/**
 * What an `opencode-before:` URI names, if it is one this extension could have made: the scheme,
 * a session ID, a turn ID and a side, a path of 1 to `MAX_URI_PATH` characters. Its shape only: the
 * review manager decides whether it lists the change.
 */
export function parseBefore(uri: UriParts): BeforeRef | undefined {
  if (uri.scheme !== BEFORE_SCHEME || !uri.path.startsWith('/')) return undefined;
  const path = uri.path.slice(1);
  if (path === '' || path.length > MAX_URI_PATH) return undefined;
  const query = new URLSearchParams(uri.query);
  const sessionID = query.get('session');
  const turn = query.get('turn');
  const side = query.get('side');
  if (sessionID === null || !SESSION_ID.test(sessionID) || !isId(turn)) return undefined;
  if (side !== 'before' && side !== 'empty') return undefined;
  return { sessionID, turn, path, side };
}

/** What the documents need of the review manager (`ReviewManager` has all of it). */
export interface BeforeSource {
  hasChange(sessionID: string, turn: string, path: string): boolean;
  patches(sessionID: string, turn: string, path: string): Promise<ChangePatches | undefined>;
  onDidChange(listener: (sessionID: string, turn: string) => void): { dispose(): void };
}

/**
 * The text of a side, or undefined if there is none to show: a URI of another shape, a change the
 * manager does not list, a binary change, or a "before" side that cannot be rebuilt (no whole-file
 * read, truncated, not UTF-8, past `OPEN_DIFF_LIMITS`). An added file's "before" is empty.
 */
export async function sideText(source: BeforeSource, uri: UriParts): Promise<string | undefined> {
  const ref = parseBefore(uri);
  if (!ref || !source.hasChange(ref.sessionID, ref.turn, ref.path)) return undefined;
  const patches = await source.patches(ref.sessionID, ref.turn, ref.path);
  if (!patches || patches.change.binary) return undefined;
  if (ref.side === 'empty') return '';
  if (!patches.whole) return undefined;
  const before = fileSides(patches.whole, OPEN_DIFF_LIMITS).before;
  if (!before.known) return undefined;
  return before.text ?? '';
}

/** The content provider of `opencode-before:` (SPEC-CHG-04). */
export class BeforeDocuments implements vscode.TextDocumentContentProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly subscription: { dispose(): void };

  constructor(
    private readonly source: BeforeSource,
    /** The URIs of the open text documents (`workspace.textDocuments`). */
    private readonly open: () => readonly vscode.Uri[] = () =>
      vscode.workspace.textDocuments.map((document) => document.uri),
  ) {
    this.subscription = source.onDidChange((sessionID, turn) => this.changed(sessionID, turn));
  }

  dispose(): void {
    this.subscription.dispose();
    this.emitter.dispose();
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    try {
      const text = await sideText(this.source, uri);
      if (text !== undefined) return text;
    } catch {
      // A read that throws shows the same note: the change is not there to show.
    }
    return t('This change is no longer available.');
  }

  /** The turn's changes changed: its open documents are read again. */
  private changed(sessionID: string, turn: string): void {
    for (const uri of this.open()) {
      if (uri.scheme !== BEFORE_SCHEME) continue;
      const ref = parseBefore(uri);
      if (ref?.sessionID === sessionID && ref.turn === turn) this.emitter.fire(uri);
    }
  }
}

/** What the opener needs of the review manager (`ReviewManager` has both). */
export interface ChangeSource {
  patches(sessionID: string, turn: string, path: string): Promise<ChangePatches | undefined>;
  wholeChanges(sessionID: string, turn: string): Promise<readonly Change[] | undefined>;
}

export interface DiffOpenerDeps {
  source: ChangeSource;
  /** The folder of a session (`SessionStore` has it). */
  directory(sessionID: string): string | undefined;
  files: Pick<ChangeFiles, 'root' | 'resolver'>;
  log: { debug(message: string): void };
  /** `vscode.commands.executeCommand`, for the tests. */
  execute?: (command: string, ...args: unknown[]) => Thenable<unknown>;
}

/** The URI of a side of a change. */
const sideUri = (ref: BeforeRef) => vscode.Uri.from(beforeParts(ref));

/** A file's name, the last segment of OpenCode's path. */
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Open diff and Open all (SPEC-CHG-04): what the commands of the chat editors run. */
export class DiffOpener {
  private readonly execute: (command: string, ...args: unknown[]) => Thenable<unknown>;

  constructor(private readonly deps: DiffOpenerDeps) {
    this.execute =
      deps.execute ?? ((command, ...args) => vscode.commands.executeCommand(command, ...args));
  }

  /**
   * Open diff (FR-CHG-02): the content before the change (an added file: empty) against the file
   * now (a file that is gone: empty). Refused with a message: a change the manager does not list, a
   * binary one, one whose "before" side cannot be rebuilt, a file outside every workspace folder.
   */
  async openDiff(
    sessionID: string,
    turn: string,
    path: string,
    viewColumn?: vscode.ViewColumn,
  ): Promise<void> {
    const patches = await this.deps.source.patches(sessionID, turn, path);
    if (!patches) {
      void vscode.window.showInformationMessage(t('This change is no longer available.'));
      return;
    }
    const { change } = patches;
    if (change.binary) {
      void vscode.window.showInformationMessage(t('Binary file: no diff.'));
      return;
    }
    if (change.kind !== 'added' && (change.noBefore === true || !patches.whole)) {
      void vscode.window.showInformationMessage(
        t('The content before this change is not available.'),
      );
      return;
    }
    const resolve = await this.resolverOf(sessionID);
    const file = resolve ? await resolve(path) : undefined;
    const sides = file ? this.sidesOf(sessionID, turn, change, file) : undefined;
    if (!sides) {
      this.deps.log.debug(`Open diff of session ${sessionID}: the file is in no workspace folder`);
      void vscode.window.showWarningMessage(
        t('This file is not in a workspace folder, so its diff does not open.'),
      );
      return;
    }
    const [left, right] = sides;
    const options: vscode.TextDocumentShowOptions = { preview: true };
    if (viewColumn !== undefined) options.viewColumn = viewColumn;
    await this.execute(
      'vscode.diff',
      left,
      right,
      t('{0} (before agent change) ↔ current', nameOf(path)),
      options,
    );
  }

  /**
   * Open all (FR-CHG-11): the turn's files in the multi-file diff editor, at most `MAX_OPEN_ALL`,
   * in OpenCode's order. A file without a "before" side (binary, `noBefore`, no whole-file read)
   * or outside every workspace folder is left out; "Opened N of M files." says so when any is. The
   * Git root and the workspace folders are looked up once, not per file.
   *
   * `more` (#303): the sets of a task's subagents, each read in its own session, after the main
   * session's. A file is shown once, from the first set that has it (the main session's change
   * first, then the subagents' by start); "M" counts each file once.
   */
  async openAll(
    sessionID: string,
    turn: string,
    more: readonly { sessionID: string; key: string }[] = [],
  ): Promise<void> {
    const groups = [{ sessionID, key: turn }, ...more];
    const read = await Promise.all(
      groups.map((group) => this.deps.source.wholeChanges(group.sessionID, group.key)),
    );
    if (read.every((changes) => changes === undefined)) {
      void vscode.window.showInformationMessage(t('These changes are no longer available.'));
      return;
    }
    const seen = new Set<string>();
    const opened: [vscode.Uri, vscode.Uri, vscode.Uri][] = [];
    for (const [index, group] of groups.entries()) {
      const changes = (read[index] ?? []).filter((change) => !seen.has(change.path));
      for (const change of changes) seen.add(change.path);
      if (opened.length >= MAX_OPEN_ALL) continue;
      const candidates = changes.filter(
        (change) => !change.binary && (change.kind === 'added' || change.noBefore !== true),
      );
      const resolve = candidates.length > 0 ? await this.resolverOf(group.sessionID) : undefined;
      // A few at a time, in order, and no more once `MAX_OPEN_ALL` are found.
      for (
        let at = 0;
        resolve && at < candidates.length && opened.length < MAX_OPEN_ALL;
        at += RESOLVE_AT_ONCE
      ) {
        const batch = candidates.slice(at, at + RESOLVE_AT_ONCE);
        const files = await Promise.all(batch.map((change) => resolve(change.path)));
        batch.forEach((change, position) => {
          const file = files[position];
          if (!file || opened.length >= MAX_OPEN_ALL) return;
          // A file whose URI cannot be made is left out; the others still open.
          const sides = this.sidesOf(group.sessionID, group.key, change, file);
          if (sides) opened.push([vscode.Uri.file(file.file), ...sides]);
        });
      }
    }
    const total = seen.size;
    this.deps.log.debug(
      `Open all of session ${sessionID}: ${String(opened.length)} of ${String(total)} files`,
    );
    if (opened.length === 0) {
      void vscode.window.showInformationMessage(
        t('None of these files can be shown in a diff editor.'),
      );
      return;
    }
    await this.execute('vscode.changes', t('Changes by the agent'), opened);
    if (opened.length < total) {
      const [count, of] = [opened.length.toLocaleString(), total.toLocaleString()];
      void vscode.window.showInformationMessage(
        plural(
          total,
          {
            one: t('Opened {0} of {1} file.', count, of),
            other: t('Opened {0} of {1} files.', count, of),
          },
          vscode.env.language,
        ),
      );
    }
  }

  /**
   * Finds the files of a session's changes in the workspace folders, from the Git root of its
   * folder; undefined without a folder or a Git root. A lookup that throws finds no file.
   */
  private async resolverOf(sessionID: string): Promise<Resolve | undefined> {
    const directory = this.deps.directory(sessionID);
    if (directory === undefined) return undefined;
    try {
      const root = await this.deps.files.root(directory);
      if (root === undefined) return undefined;
      const resolve = await this.deps.files.resolver(root);
      return async (path) => {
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

  /**
   * The left and right side of a change: before (or empty) and the file (or empty). Undefined if
   * a URI cannot be made of its path (one that starts with `/`).
   */
  private sidesOf(
    sessionID: string,
    turn: string,
    change: Change,
    file: WorkspaceFile,
  ): [vscode.Uri, vscode.Uri] | undefined {
    const ref = { sessionID, turn, path: change.path };
    try {
      const left = sideUri({ ...ref, side: change.kind === 'added' ? 'empty' : 'before' });
      // A deleted file, or one that is gone since: an empty right side; a deleted file that exists
      // again: the file.
      const right = file.exists ? vscode.Uri.file(file.file) : sideUri({ ...ref, side: 'empty' });
      return [left, right];
    } catch {
      return undefined;
    }
  }
}
