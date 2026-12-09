// The commands, menus and quick fix that add context chips (SPEC-CHAT-09, SPEC-CHAT-19, FR-CTX-01,
// FR-UI-03; #168): Send to OpenCode for the selection (Ctrl+Alt+O / Cmd+Alt+O) and for files and
// folders (Explorer, editor tab), Fix with OpenCode on a diagnostic, and the `+` of the input box.
// What is checked, and how, is chat/context.ts; this file is the VS Code glue.
//
// The chips go to the chat editor named (the `+`), else to the most recently active one; without one
// a new session opens and gets them (SPEC-CHAT-09 AC-1, AC-2). That chat editor comes to the front
// with the focus in its input box. Nothing is sent: the user sends. Fix with OpenCode puts "Fix: …"
// with the diagnostics' messages into the draft (decision 3.2 of #15).
//
// File names shown in a Quick Pick or a notification go through ui/safeText.ts. Logs name counts,
// never a path or a text.
import { lstat, opendir, stat } from 'node:fs/promises';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS } from '../ids';
import type { Logger } from '../log/logger';
import { pickText } from '../ui/safeText';
import {
  type ContextCandidate,
  type ContextCheck,
  type ContextHost,
  contextItemFor,
  MAX_CONTEXT_FILE_BYTES,
  notInWorkspace,
  pathOfFileUri,
  prepareContext,
  TextTooLargeError,
} from './context';
import { FileResolver, ignoreCheckPaths, type IgnoreStatus, isInside } from './files';
import { plural } from '../plural';
import { type ContextItem, MAX_CONTEXT_ITEMS } from './protocol';

const t = vscode.l10n.t;

/** "Files and Folders..." lists at most this many files of the workspace (`findFiles`). */
export const MAX_PICK_FILES = 10_000;

/** Fix with OpenCode names at most this many diagnostics, each cut after this many characters. */
export const MAX_FIX_DIAGNOSTICS = 20;
export const MAX_FIX_MESSAGE_LENGTH = 1000;

/** How long the ignore check of the Git extension may take before the chips go without it. */
export const IGNORE_CHECK_TIMEOUT_MS = 3000;

/** What the commands need of the chat editors (chat/editors.ts). */
export interface ContextTargets {
  /** The most recently active chat editor's session. */
  readonly recentSessionID: string | undefined;
  /** The active chat editor's session. */
  readonly activeSessionID: string | undefined;
  addContext(sessionID: string, items: readonly ContextItem[], text?: string): boolean;
}

export interface ContextCommandDeps {
  chats: ContextTargets;
  /** Creates a session and opens its chat editor (sessions/commands.ts `sessionCreator`). */
  newSession(): Promise<string | undefined>;
  logger: Pick<Logger, 'debug'>;
}

/** The workspace folders on this computer, as file system paths. */
function workspaceFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => folder.uri.fsPath);
}

/** Two file system paths name the same file (Windows ignores case). */
function samePath(a: string, b: string): boolean {
  const left = nodePath.resolve(a);
  const right = nodePath.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * The path as the user knows it: relative to its workspace folder with `/`, the folder's name before
 * it in a multi-root workspace; a workspace folder by its name; anything else as it is.
 */
export function relativeLabel(path: string): string {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(
    (folder) => folder.uri.scheme === 'file',
  );
  for (const folder of folders) {
    const relative = nodePath.relative(folder.uri.fsPath, path);
    // The folder itself, or a path in it (`..name` is a name in it, `../x` is outside).
    if (relative !== '' && !isInside(nodePath, folder.uri.fsPath, path)) continue;
    const parts = relative === '' ? [] : relative.split(nodePath.sep);
    if (folders.length > 1 || parts.length === 0) parts.unshift(folder.name);
    return parts.join('/');
  }
  return path;
}

/** The open document of a file on this computer, if there is one. */
function openDocument(path: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find(
    (document) =>
      !document.isClosed && document.uri.scheme === 'file' && samePath(document.uri.fsPath, path),
  );
}

/**
 * The checks of chat/context.ts on this computer: the resolver of the clickable file paths over the
 * workspace folders (one per host, so its caches last one command or one send), `stat`, `opendir`,
 * and the documents. Everything but `check` gets only the paths `check` returned.
 */
export function contextHost(): ContextHost {
  let resolver: FileResolver | undefined;
  return {
    check: (path, kind) => {
      resolver ??= new FileResolver({ folders: workspaceFolders() });
      return resolver.locate(path, kind);
    },
    size: async (path) => (await stat(path)).size,
    entries: async (path, max) => {
      let count = 0;
      let bytes = 0;
      const dir = await opendir(path);
      try {
        for await (const entry of dir) {
          count++;
          if (count > max) break;
          bytes += Buffer.byteLength(entry.name, 'utf8') + 1;
        }
      } finally {
        await dir.close().catch(() => undefined);
      }
      return { count, bytes };
    },
    unsaved: (path) => {
      const document = openDocument(path);
      return document?.isDirty ? document.getText() : undefined;
    },
    text: async (path) => {
      const open = openDocument(path);
      if (open) return open.getText();
      // Not open: VS Code would read all of the file. Past the cap it is not opened.
      if ((await stat(path)).size > MAX_CONTEXT_FILE_BYTES) throw new TextTooLargeError();
      return (await vscode.workspace.openTextDocument(vscode.Uri.file(path))).getText();
    },
    relative: relativeLabel,
    t,
  };
}

/** The check of a send and a Retry (chat/actions.ts `ContextPreparer`). */
export const prepareSend = (
  text: string,
  items: readonly ContextItem[],
  options: { inline: boolean },
) => prepareContext(text, items, contextHost(), options);

/** The parts of the Git extension's API the ignore check uses. */
interface GitRepository {
  /** The folder of the repository (its work tree). */
  readonly rootUri?: vscode.Uri;
  checkIgnore(paths: string[]): Promise<Set<string>>;
}
interface GitApi {
  /** `uninitialized` until the Git extension has looked for the repositories of the workspace. */
  readonly state?: 'uninitialized' | 'initialized';
  readonly onDidChangeState?: vscode.Event<'uninitialized' | 'initialized'>;
  getRepository(uri: vscode.Uri): GitRepository | null;
}
interface GitExtension {
  /** False while Git is off (`git.enabled`) or not found: `getAPI` then throws. */
  readonly enabled?: boolean;
  getAPI(version: 1): GitApi;
}

/** After a path's check failed, Git is not asked about it again for this long (#169). */
export const IGNORE_FAILURE_RETRY_MS = 30_000;

/**
 * One call of `ignoreStatus` asks a repository at most this many times: a batch that fails is
 * asked again by halves, so that one path Git cannot answer does not leave the others unknown.
 */
export const MAX_IGNORE_CHECKS = 16;

/** At most this many failed paths are remembered (then the oldest go). */
export const MAX_IGNORE_FAILURES = 10_000;

/** The paths whose check failed, and until when Git is not asked about them again. */
const failedUntil = new Map<string, number>();

/** The check that runs per repository, and since when: one at a time (#169). */
const running = new WeakMap<GitRepository, { since: number; done: Promise<void> }>();

/**
 * The repositories whose checks failed as a whole (a batch and both its halves) or took longer than
 * `IGNORE_CHECK_TIMEOUT_MS` (`checkOnce`), and until when Git is not asked about any of their paths
 * (`IGNORE_FAILURE_RETRY_MS`).
 */
let failingUntil = new WeakMap<GitRepository, number>();

/** Forgets the failed checks (the tests; a new window starts without them anyway). */
export function forgetIgnoreFailures(): void {
  failedUntil.clear();
  failingUntil = new WeakMap();
}

function failingRecently(repository: GitRepository, now: number): boolean {
  const until = failingUntil.get(repository);
  if (until === undefined) return false;
  if (until > now) return true;
  failingUntil.delete(repository);
  return false;
}

function rememberFailure(path: string, now: number): void {
  failedUntil.delete(path);
  failedUntil.set(path, now + IGNORE_FAILURE_RETRY_MS);
  for (const oldest of failedUntil.keys()) {
    if (failedUntil.size <= MAX_IGNORE_FAILURES) break;
    failedUntil.delete(oldest);
  }
}

function failedRecently(path: string, now: number): boolean {
  const until = failedUntil.get(path);
  if (until === undefined) return false;
  if (until > now) return true;
  failedUntil.delete(path);
  return false;
}

/** The end of one call's wait: what came by then is its answer. */
class Deadline {
  private readonly at = Date.now() + IGNORE_CHECK_TIMEOUT_MS;
  get passed(): boolean {
    return Date.now() >= this.at;
  }
  /** `promise`'s value, or undefined once the deadline (or `until`, if sooner) passed first. */
  async before<T>(promise: Promise<T>, until = this.at): Promise<{ value: T } | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(
        () => resolve(undefined),
        Math.max(0, Math.min(this.at, until) - Date.now()),
      );
    });
    try {
      return await Promise.race([promise.then((value) => ({ value })), late]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * One `checkIgnore` of `repository`, after the one that runs for it: never two `git` processes for
 * one repository at a time, as the Git extension cannot stop one that hangs. A check that has run
 * longer than `IGNORE_CHECK_TIMEOUT_MS` is taken to hang: no other one starts while it runs, and
 * nobody waits for it. One that ends after that long counts as a failure of the repository (a
 * `.gitignore` too costly to read, #169): Git is not asked about its paths for
 * `IGNORE_FAILURE_RETRY_MS`, so a slow repository runs one `git` process per 30 s, not one per
 * query. Undefined if it did not run, or did not end, by the deadline; else its set, `refused` if
 * Git refused a path of it (`PATH_REFUSED`: that path, not the repository), or `failed`.
 */
async function checkOnce(
  repository: GitRepository,
  paths: string[],
  deadline: Deadline,
): Promise<Set<string> | 'refused' | 'failed' | undefined> {
  for (;;) {
    const busy = running.get(repository);
    if (!busy) break;
    const hangs = busy.since + IGNORE_CHECK_TIMEOUT_MS;
    if (Date.now() >= hangs) return undefined;
    await deadline.before(busy.done, hangs);
    if (deadline.passed) return undefined;
  }
  if (deadline.passed) return undefined;
  const check = Promise.resolve().then(() => repository.checkIgnore(paths));
  const ended = () => undefined;
  const entry = { since: Date.now(), done: check.then(ended, ended) };
  running.set(repository, entry);
  void entry.done.then(() => {
    if (running.get(repository) === entry) running.delete(repository);
    const now = Date.now();
    if (now - entry.since >= IGNORE_CHECK_TIMEOUT_MS) {
      failingUntil.set(repository, now + IGNORE_FAILURE_RETRY_MS);
    }
  });
  const outcome = await deadline.before(
    check.then(
      (set) => set,
      (error: unknown) => (refusesPath(error) ? ('refused' as const) : ('failed' as const)),
    ),
  );
  return outcome?.value;
}

/**
 * Whether Git refused one path of a batch rather than the batch (#169): `git check-ignore` exits
 * with 128 for a path in a submodule it has not opened ("is in submodule") or beyond a link ("is
 * beyond a symbolic link"). Such a failure says nothing of the repository.
 */
const PATH_REFUSED = /is in submodule|beyond a symbolic link/i;

function refusesPath(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { message, stderr } = error as { message?: unknown; stderr?: unknown };
  return [message, stderr].some((text) => typeof text === 'string' && PATH_REFUSED.test(text));
}

/**
 * Asks `repository` about `paths` and hands each answer to `answer` as it comes (so a deadline
 * keeps those that came). A batch that fails is asked again by halves, one after the other: if both
 * fail too, and neither because Git refused a path of it (`refusesPath`), the repository is taken
 * to fail as a whole (a broken repository, a `.gitignore` Git refuses) and Git is not asked about
 * any of its paths for `IGNORE_FAILURE_RETRY_MS`; else the half that failed is split again, at most
 * `MAX_IGNORE_CHECKS` checks in all, and none once the repository fails. A path that stays without
 * an answer after its check failed is remembered, and Git is not asked about it again for
 * `IGNORE_FAILURE_RETRY_MS`.
 */
async function askRepository(
  repository: GitRepository,
  paths: string[],
  deadline: Deadline,
  answer: (path: string, ignored: boolean) => void,
): Promise<void> {
  const failed = new Set<string>();
  const answered = new Set<string>();
  let checks = 0;
  /**
   * One check: `answered`, `refused` (a path of it), `failed` (the batch), or undefined if no check
   * is left (the cap, the deadline, the repository failing meanwhile).
   */
  const check = async (batch: string[]): Promise<'answered' | 'refused' | 'failed' | undefined> => {
    if (checks >= MAX_IGNORE_CHECKS || failingRecently(repository, Date.now())) return undefined;
    checks++;
    const result = await checkOnce(repository, batch, deadline);
    if (result === undefined) return undefined;
    if (result === 'failed' || result === 'refused') {
      for (const path of batch) failed.add(path);
      return result;
    }
    const named = [...result];
    for (const path of batch) {
      answered.add(path);
      answer(
        path,
        named.some((each) => samePath(each, path)),
      );
    }
    return 'answered';
  };
  const first = await check(paths);
  const todo = first !== undefined && first !== 'answered' && paths.length > 1 ? [paths] : [];
  split: while (todo.length > 0) {
    const batch = todo.pop() as string[];
    const middle = Math.ceil(batch.length / 2);
    const halves = [batch.slice(0, middle), batch.slice(middle)];
    const results: ('answered' | 'refused' | 'failed')[] = [];
    for (const half of halves) {
      const result = await check(half);
      if (result === undefined) break split;
      results.push(result);
    }
    if (results.every((result) => result === 'failed')) {
      failingUntil.set(repository, Date.now() + IGNORE_FAILURE_RETRY_MS);
      break;
    }
    halves.forEach((half, index) => {
      if (results[index] !== 'answered' && half.length > 1) todo.push(half);
    });
  }
  const now = Date.now();
  for (const path of failed) if (!answered.has(path)) rememberFailure(path, now);
}

/**
 * Whether a `.git` (a folder, or the file of a submodule or a linked work tree) is in `from` or a
 * folder above it, up to `top`: `top` itself too if `withTop`, never above it. `from` outside `top`
 * counts as yes (fails closed). The `lstat`s of one call are kept in `seen`; an error other than
 * "not there" counts as yes.
 */
async function gitInFolders(
  from: string,
  top: string,
  withTop: boolean,
  seen: Map<string, Promise<boolean>>,
): Promise<boolean> {
  if (!samePath(from, top) && !isInside(nodePath, top, from)) return true;
  for (let folder = from; ;) {
    const atTop = samePath(folder, top);
    if (atTop && !withTop) return false;
    let found = seen.get(folder);
    if (!found) {
      found = lstat(nodePath.join(folder, '.git')).then(
        () => true,
        (error: unknown) => {
          const code = (error as { code?: unknown } | null)?.code;
          return code !== 'ENOENT' && code !== 'ENOTDIR';
        },
      );
      seen.set(folder, found);
    }
    if (await found) return true;
    const parent = nodePath.dirname(folder);
    if (atTop || parent === folder) return false;
    folder = parent;
  }
}

/**
 * The status of a path Git has no repository for (no Git extension, Git off, Workspace Trust not
 * given, no repository found): `no-repository` only if no `.git` is in it or any folder above it, up
 * to the file system root, else `unknown` (#169: a repository Git does not open, as a cloned one can
 * make it with `git.enabled`, `git.autoRepositoryDetection` or `git.ignoredRepositories`, or one
 * past `git.repositoryScanMaxDepth`, or one Git finds unsafe; a workspace folder opened inside a
 * repository, whose parent Git does not open by default: `git.openRepositoryInParentFolders`). A
 * path in no workspace folder is `unknown`.
 */
async function withoutRepository(
  path: string,
  seen: Map<string, Promise<boolean>>,
): Promise<IgnoreStatus> {
  const inWorkspace = workspaceFolders().some(
    (folder) => samePath(folder, path) || isInside(nodePath, folder, path),
  );
  if (!inWorkspace) return 'unknown';
  return (await gitInFolders(path, nodePath.parse(path).root, true, seen))
    ? 'unknown'
    : 'no-repository';
}

/**
 * The API of the Git extension once it has looked for the repositories of the workspace; undefined
 * without a Git extension, while Git is off (`git.enabled`, no `git` found: `getAPI` throws) or in
 * Restricted Mode (the Git extension does not open repositories there). It waits for the activation
 * and for the first look (`state`), which the caller's deadline ends.
 */
async function gitApi(deadline: Deadline): Promise<GitApi | 'starting' | undefined> {
  if (!vscode.workspace.isTrusted) return undefined;
  const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!extension) return undefined;
  const exports = extension.isActive ? extension.exports : await extension.activate();
  let api: GitApi;
  try {
    if (exports.enabled === false) return undefined;
    api = exports.getAPI(1);
  } catch {
    return undefined;
  }
  if (api.state !== 'uninitialized') return api;
  let subscription: vscode.Disposable | undefined;
  const initialized = new Promise<void>((resolve) => {
    subscription = api.onDidChangeState?.((state) => {
      if (state === 'initialized') resolve();
    });
  });
  try {
    await deadline.before(initialized);
  } finally {
    subscription?.dispose();
  }
  return api.state === 'uninitialized' ? 'starting' : api;
}

/**
 * What the repository's ignore rules say of `paths` (FR-CTX-07), asked of the built-in Git
 * extension: each path's `IgnoreStatus` (files.ts). `no-repository`: Git has no repository for the
 * path (or there is no Git extension, Git is off, or the workspace is not trusted) and no `.git` is
 * in its folder or any folder above it (`withoutRepository`). `unknown`: a
 * repository, a `.git` Git did not open, a path in a submodule or nested repository Git did not
 * open (a `.git` between the repository's folder and the path: the repository's `git
 * check-ignore` refuses it, so it is not asked), a Git extension still starting, no answer within
 * `IGNORE_CHECK_TIMEOUT_MS` (activating the extension and finding the repositories included), a
 * failed check, or a path or repository that failed lately. No `git` process of our own: the Git
 * extension honours Workspace Trust, and a `git` run in an untrusted repository can run its
 * configured commands.
 *
 * Bounded (#169): one check per repository at a time (`checkOnce`); a failed batch is asked again
 * by halves (`git check-ignore` fails for all when one path is beyond a link), at most
 * `MAX_IGNORE_CHECKS` times, and a repository whose halves fail too (not for a refused path) is not
 * asked again for `IGNORE_FAILURE_RETRY_MS`; a path whose check failed is not asked again for that
 * long either, so a lasting failure starts no `git` process per keystroke. Callers ask about paths
 * without a link above them (files.ts `ignoreCheckPaths`), so this is the exception. A folder is
 * asked by its path as it is: `git check-ignore` looks up whether it is a folder itself, so a rule
 * for folders only (`build/`) matches it.
 */
export async function ignoreStatus(paths: readonly string[]): Promise<Map<string, IgnoreStatus>> {
  const unique = [...new Set(paths)];
  const status = new Map<string, IgnoreStatus>(unique.map((path) => [path, 'unknown']));
  if (unique.length === 0) return status;
  const deadline = new Deadline();
  let open = true;
  const set = (path: string, value: IgnoreStatus) => {
    if (open) status.set(path, value);
  };
  const seen = new Map<string, Promise<boolean>>();
  const ask = async () => {
    const api = await gitApi(deadline);
    if (api === 'starting') return;
    if (!api) {
      for (const path of unique) set(path, await withoutRepository(path, seen));
      return;
    }
    const now = Date.now();
    const byRepository = new Map<GitRepository, string[]>();
    for (const path of unique) {
      const repository = api.getRepository(vscode.Uri.file(path));
      if (!repository) {
        set(path, await withoutRepository(path, seen));
        continue;
      }
      // Failed lately: unknown, and Git is not asked.
      if (failingRecently(repository, now) || failedRecently(path, now)) continue;
      // In a submodule or nested repository Git did not open: unknown, and Git is not asked.
      const root = repository.rootUri?.fsPath;
      if (
        root !== undefined &&
        !samePath(path, root) &&
        (await gitInFolders(nodePath.dirname(path), root, false, seen))
      ) {
        continue;
      }
      const asked = byRepository.get(repository);
      if (asked) asked.push(path);
      else byRepository.set(repository, [path]);
    }
    await Promise.all(
      [...byRepository].map(([repository, asked]) =>
        askRepository(repository, asked, deadline, (path, ignored) =>
          set(path, ignored ? 'ignored' : 'not-ignored'),
        ),
      ),
    );
  };
  try {
    await deadline.before(ask());
  } catch {
    // No answer: the paths not answered yet stay unknown.
  } finally {
    open = false;
  }
  return status;
}

/**
 * The paths the repository's ignore rules match (FR-CTX-07): the chips' badge. One without an
 * answer (`unknown`, `no-repository`) goes without it.
 */
export async function ignoredPaths(paths: readonly string[]): Promise<Set<string>> {
  const status = await ignoreStatus(paths);
  return new Set(paths.filter((path) => status.get(path) === 'ignored'));
}

/**
 * Sets `ignored` on the items whose file or folder the ignore rules match (FR-CTX-07), or whose
 * target does when a link in the path leads elsewhere (#169: `notes.txt` -> `.env`). Git is asked
 * about the paths without a link above them only (files.ts `ignoreCheckPaths`): a path beyond a
 * link (`link/secrets.json`) by its target.
 */
async function markIgnored(
  checked: readonly { item: ContextItem; target?: string }[],
): Promise<ContextItem[]> {
  const asked = checked.map(({ item, target }) => {
    const path = item.kind === 'agent' ? undefined : pathOfFileUri(item.uri);
    return path === undefined ? [] : ignoreCheckPaths({ path, target: target ?? path });
  });
  const ignored = await ignoredPaths([...new Set(asked.flat())]);
  if (ignored.size === 0) return checked.map(({ item }) => item);
  return checked.map(({ item }, index) =>
    item.kind !== 'agent' && (asked[index] ?? []).some((path) => ignored.has(path))
      ? { ...item, ignored: true }
      : item,
  );
}

/**
 * The one check path of a chip (SPEC-CHAT-09): `contextItemFor` for each candidate, then the ignore
 * badge for the ones that passed (`markIgnored`, one ignore check for all of them). The results are
 * in the order of `candidates`.
 */
async function checkCandidates(
  candidates: readonly ContextCandidate[],
  host: ContextHost,
): Promise<ContextCheck[]> {
  const checked = await Promise.all(candidates.map((candidate) => contextItemFor(candidate, host)));
  const passed = checked.flatMap((result, index) => (result.ok ? [{ index, result }] : []));
  const marked = await markIgnored(passed.map(({ result }) => result));
  const results = [...checked];
  passed.forEach(({ index, result }, at) => {
    const item = marked[at];
    if (item !== undefined) results[index] = { ...result, item };
  });
  return results;
}

/**
 * The warning for chips that did not pass a check: the error of one, or the count and the first
 * of several.
 */
export function refusedWarning(errors: readonly string[]): string | undefined {
  const [first] = errors;
  if (first === undefined) return undefined;
  return errors.length === 1
    ? first
    : t('{0} items were not added. The first: {1}', errors.length.toLocaleString(), first);
}

/**
 * The warning for chips of a `/new` that did not pass the check again (#206): they stay in the
 * chat editor they were in. The error of one, or the count and the first of several.
 */
export function stayedWarning(errors: readonly string[]): string | undefined {
  const [first] = errors;
  if (first === undefined) return undefined;
  return errors.length === 1
    ? t('{0} It stays in this chat editor.', first)
    : t(
        '{0} items stay in this chat editor. The first: {1}',
        errors.length.toLocaleString(),
        first,
      );
}

/** What `recheckContext` made of a list of chips. */
export interface ContextRecheck {
  /** The chips that passed, in the order of the input. */
  moved: {
    /** The new copy, as the check of an add makes it (its badges and label as of now). */
    item: ContextItem;
    /** The item of the input it was made from. */
    from: ContextItem;
  }[];
  /** The chips that failed, in the order of the input, with the error that names them. */
  failed: {
    /** The item of the input. */
    item: ContextItem;
    error: string;
  }[];
}

/**
 * Checks chips that are in a chips row already again, as when they are added (SPEC-CHAT-09, #206;
 * #194 reuses it): each file, folder or selection goes through `contextItemFor` and the ignore
 * badge, the same path as `deliver`. A file that is gone, now too large, outside the workspace or in
 * a `.git` folder fails; one that is ignored now gets its badge. An agent chip names no path and
 * passes as it is. A bad item throws nothing: it is in `failed`, with its error. The caller limits the
 * count (a message holds at most `MAX_CONTEXT_ITEMS`).
 */
export async function recheckContext(
  items: readonly ContextItem[],
  host: ContextHost = contextHost(),
): Promise<ContextRecheck> {
  const candidates: ContextCandidate[] = [];
  // For each input index: its place among the candidates, or why it has none.
  const place = new Map<number, number | string>();
  items.forEach((item, index) => {
    if (item.kind === 'agent') return;
    const path = pathOfFileUri(item.uri);
    if (path === undefined) {
      place.set(index, notInWorkspace(item, host.t));
      return;
    }
    place.set(index, candidates.length);
    candidates.push(
      item.kind === 'selection'
        ? { kind: 'selection', path, start: item.start, end: item.end }
        : { kind: item.kind, path },
    );
  });
  const results = await checkCandidates(candidates, host);
  const recheck: ContextRecheck = { moved: [], failed: [] };
  items.forEach((item, index) => {
    const found = place.get(index);
    if (typeof found === 'string') {
      recheck.failed.push({ item, error: found });
      return;
    }
    const checked = found === undefined ? undefined : results[found];
    if (checked === undefined) recheck.moved.push({ item, from: item });
    else if (checked.ok) recheck.moved.push({ item: checked.item, from: item });
    else recheck.failed.push({ item, error: checked.error });
  });
  return recheck;
}

/**
 * Checks the candidates and adds the chips (and `text`) to the chat editor of `target`, else the most
 * recently active one, else a new session's. At most `MAX_CONTEXT_ITEMS` are checked; a refused one
 * is named in a warning, the first of several with their number.
 */
async function deliver(
  deps: ContextCommandDeps,
  candidates: readonly ContextCandidate[],
  options: { target?: string; text?: string; host?: ContextHost } = {},
): Promise<void> {
  const host = options.host ?? contextHost();
  const checked = await checkCandidates(candidates.slice(0, MAX_CONTEXT_ITEMS), host);
  const items = checked.flatMap((result) => (result.ok ? [result.item] : []));
  const errors = checked.flatMap((result) => (result.ok ? [] : [result.error]));
  const cut = Math.max(0, candidates.length - MAX_CONTEXT_ITEMS);
  deps.logger.debug(
    `Context: ${String(items.length)} added, ${String(errors.length)} refused, ${String(cut)} past the limit`,
  );
  const warning = refusedWarning(errors);
  if (warning !== undefined) void vscode.window.showWarningMessage(warning);
  if (cut > 0) {
    void vscode.window.showWarningMessage(
      plural(
        cut,
        {
          one: t(
            'At most {0} context items go with one message; {1} was not added.',
            MAX_CONTEXT_ITEMS.toLocaleString(),
            cut.toLocaleString(),
          ),
          other: t(
            'At most {0} context items go with one message; {1} were not added.',
            MAX_CONTEXT_ITEMS.toLocaleString(),
            cut.toLocaleString(),
          ),
        },
        vscode.env.language,
      ),
    );
  }
  if (items.length === 0 && options.text === undefined) return;
  const { chats } = deps;
  if (options.target !== undefined) {
    chats.addContext(options.target, items, options.text);
    return;
  }
  const recent = chats.recentSessionID;
  if (recent !== undefined && chats.addContext(recent, items, options.text)) return;
  const created = await deps.newSession();
  if (created !== undefined) chats.addContext(created, items, options.text);
}

/**
 * An @-mention picked in the chat editor of `sessionID` (SPEC-CHAT-09, #169): the file or folder
 * the host offered there, through the same checks as the `+` (`deliver`), as a chip of that chat
 * editor. The path comes from the host's own answer (chat/mentions.ts), never from the webview.
 * First the checks of `@` run again (`stillOffered`, security review 1 of #242): a pick that `@`
 * would not offer now (a hidden folder with an ignored entry since, a link turned to a Git
 * directory) is not added, with a warning.
 */
export async function addMentioned(
  deps: ContextCommandDeps,
  sessionID: string,
  candidate: ContextCandidate,
  stillOffered: (candidate: ContextCandidate) => Promise<boolean>,
): Promise<void> {
  if (!(await stillOffered(candidate).catch(() => false))) {
    deps.logger.debug('Context: a picked @-mention no longer passed the checks of @');
    void vscode.window.showWarningMessage(
      t(
        '{0} is no longer offered by @ (hidden, ignored or in a Git folder now). It was not added.',
        relativeLabel(candidate.path),
      ),
    );
    return;
  }
  await deliver(deps, [candidate], { target: sessionID });
}

/** The lines of a selection, from 1; one that ends at the start of a line leaves that line out. */
function selectionLines(selection: vscode.Selection): { start: number; end: number } {
  const start = selection.start.line + 1;
  let end = selection.end.line + 1;
  if (end > start && selection.end.character === 0) end--;
  return { start, end };
}

/** The non-empty selections of an editor as candidates; without one, its file. */
function editorCandidates(editor: vscode.TextEditor): ContextCandidate[] {
  const path = editor.document.uri.fsPath;
  const selections = editor.selections.filter((selection) => !selection.isEmpty);
  if (selections.length === 0) return [{ kind: 'file', path }];
  return selections.map((selection) => ({ kind: 'selection', path, ...selectionLines(selection) }));
}

/** A file on this computer, or a warning that says it is none. */
function isFileDocument(uri: vscode.Uri): boolean {
  if (uri.scheme === 'file') return true;
  void vscode.window.showWarningMessage(
    t('Only files on disk can be sent to OpenCode. Save this one first.'),
  );
  return false;
}

/** SPEC-CHAT-09 (FR-CTX-01): the selections of the active text editor, else its file. */
async function sendSelection(deps: ContextCommandDeps): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage(t('Open a file to send it to OpenCode.'));
    return;
  }
  if (!isFileDocument(editor.document.uri)) return;
  await deliver(deps, editorCandidates(editor));
}

/**
 * SPEC-CHAT-19: the URIs of the Explorer (the clicked one and a multi-selection) or of an editor
 * tab, as files and folders; without them, the active editor's file.
 */
async function sendResources(deps: ContextCommandDeps, uri: unknown, uris: unknown): Promise<void> {
  const given = Array.isArray(uris)
    ? (uris as unknown[]).filter((each): each is vscode.Uri => each instanceof vscode.Uri)
    : [];
  const chosen =
    given.length > 0 ? given : uri instanceof vscode.Uri ? [uri] : activeDocumentUris();
  if (chosen.length === 0) {
    void vscode.window.showInformationMessage(t('Open a file to send it to OpenCode.'));
    return;
  }
  const files = chosen.filter((each) => each.scheme === 'file');
  if (files.length < chosen.length) {
    void vscode.window.showWarningMessage(
      t('Only files on disk can be sent to OpenCode. Save this one first.'),
    );
  }
  if (files.length === 0) return;
  // Folder or file, as the resolver finds it: nothing is asked of the file system for a path
  // before the resolver walked it, so a path outside the workspace (a UNC path, a link to a share)
  // is never touched. One that is neither is checked as a file, which refuses it.
  const host = contextHost();
  const candidates = await Promise.all(
    files.slice(0, MAX_CONTEXT_ITEMS).map(async (each): Promise<ContextCandidate> => {
      const path = each.fsPath;
      const isFile = (await host.check(path, 'file')) !== undefined;
      const isFolder = !isFile && (await host.check(path, 'folder')) !== undefined;
      return { kind: isFolder ? 'folder' : 'file', path };
    }),
  );
  // Past the limit they are only counted (deliver says how many did not go).
  const rest = files
    .slice(MAX_CONTEXT_ITEMS)
    .map((each) => ({ kind: 'file' as const, path: each.fsPath }));
  await deliver(deps, [...candidates, ...rest], { host });
}

function activeDocumentUris(): vscode.Uri[] {
  const editor = vscode.window.activeTextEditor;
  return editor ? [editor.document.uri] : [];
}

/** A line number from 1 that a caller passed. */
const isLine = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** One line of a message in the draft: cut after `MAX_FIX_MESSAGE_LENGTH` characters. */
function fixMessage(message: string): string {
  return message.length > MAX_FIX_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_FIX_MESSAGE_LENGTH)}…`
    : message;
}

/**
 * The draft of Fix with OpenCode: "Fix: <message>" for one diagnostic, a list for several (at most
 * `MAX_FIX_DIAGNOSTICS`, then how many more), "Fix: " without one. English, as the prompt goes to
 * the model (as "Continue where you left off.", SPEC-INST-07); the user edits it before sending.
 */
export function fixText(messages: readonly string[]): string {
  if (messages.length === 0) return 'Fix: ';
  if (messages.length === 1) return `Fix: ${fixMessage(messages[0] ?? '')}`;
  const shown = messages.slice(0, MAX_FIX_DIAGNOSTICS).map((message) => `- ${fixMessage(message)}`);
  const more = messages.length - MAX_FIX_DIAGNOSTICS;
  if (more > 0) shown.push(`- and ${String(more)} more`);
  return `Fix:\n${shown.join('\n')}`;
}

/**
 * SPEC-CHAT-19 "Fix with OpenCode": the lines as a chip and "Fix: …" in the draft, not sent (decision
 * 3.2). The quick fix passes the file's URI, the lines and the messages; any other caller's
 * arguments are checked the same way. Without them, the active editor's selection (or the line of
 * the cursor) and the diagnostics on it.
 */
async function fixWithOpenCode(
  deps: ContextCommandDeps,
  uri: unknown,
  start: unknown,
  end: unknown,
  messages: unknown,
): Promise<void> {
  if (typeof uri === 'string' && isLine(start) && isLine(end) && end >= start) {
    let parsed: vscode.Uri;
    try {
      parsed = vscode.Uri.parse(uri, true);
    } catch {
      return;
    }
    if (!isFileDocument(parsed)) return;
    const list = Array.isArray(messages)
      ? (messages as unknown[]).filter((each): each is string => typeof each === 'string')
      : [];
    await deliver(deps, [{ kind: 'selection', path: parsed.fsPath, start, end }], {
      text: fixText(list),
    });
    return;
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage(t('Open a file to send it to OpenCode.'));
    return;
  }
  if (!isFileDocument(editor.document.uri)) return;
  const selection = selectionLines(editor.selection);
  // The diagnostics on the lines of the selection (lines from 0 in VS Code).
  const diagnostics = vscode.languages
    .getDiagnostics(editor.document.uri)
    .filter(
      (diagnostic) =>
        diagnostic.range.start.line <= selection.end - 1 &&
        diagnostic.range.end.line >= selection.start - 1,
    );
  const lines = diagnostics.length > 0 ? diagnosticLines(diagnostics) : selection;
  await deliver(deps, [{ kind: 'selection', path: editor.document.uri.fsPath, ...lines }], {
    text: fixText(diagnostics.map((diagnostic) => diagnostic.message)),
  });
}

/** The lines the diagnostics cover, from 1. */
function diagnosticLines(diagnostics: readonly vscode.Diagnostic[]): {
  start: number;
  end: number;
} {
  const start = Math.min(...diagnostics.map((diagnostic) => diagnostic.range.start.line)) + 1;
  const end = Math.max(...diagnostics.map((diagnostic) => diagnostic.range.end.line)) + 1;
  return { start, end };
}

/** SPEC-CHAT-19: "Fix with OpenCode" on the diagnostics under the cursor or the selection. */
export class FixWithOpenCodeProvider implements vscode.CodeActionProvider {
  static readonly kinds = [vscode.CodeActionKind.QuickFix];

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    if (document.uri.scheme !== 'file' || context.diagnostics.length === 0) return [];
    const title = t('Fix with OpenCode');
    const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
    action.diagnostics = [...context.diagnostics];
    const { start, end } = diagnosticLines(context.diagnostics);
    action.command = {
      command: COMMANDS.fixWithOpenCode,
      title,
      arguments: [
        document.uri.toString(),
        start,
        end,
        context.diagnostics.map((diagnostic) => diagnostic.message),
      ],
    };
    return [action];
  }
}

/** The text editor last active, for "Selection" of the `+` (a chat editor is active then). */
class LastEditor {
  private editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;

  seen(editor: vscode.TextEditor | undefined): void {
    if (editor) this.editor = editor;
  }

  /** The editor, if it is still shown, with its selections. */
  get current(): vscode.TextEditor | undefined {
    const editor = this.editor;
    if (!editor || editor.document.isClosed) return undefined;
    return vscode.window.visibleTextEditors.includes(editor) ? editor : undefined;
  }
}

interface PickEntry extends vscode.QuickPickItem {
  id: 'files' | 'selection' | 'editors';
}

/** How a selection is named in the Quick Pick: `src/a.ts:3-10`, and how many more. */
function selectionLabel(editor: vscode.TextEditor): string | undefined {
  const selections = editor.selections.filter((selection) => !selection.isEmpty);
  const [first] = selections;
  if (!first) return undefined;
  const { start, end } = selectionLines(first);
  const lines = start === end ? String(start) : `${String(start)}-${String(end)}`;
  const label = `${relativeLabel(editor.document.uri.fsPath)}:${lines}`;
  return selections.length > 1
    ? t('{0} and {1} more', label, (selections.length - 1).toLocaleString())
    : label;
}

/**
 * The `+` of a chat editor's input box (SPEC-CHAT-09, decision 3.1 of #15): a Quick Pick of "Files
 * and Folders...", "Selection" (of the text editor last active, when it has one) and "Open
 * Editors...". The chips go to that chat editor.
 */
async function addFromPick(
  deps: ContextCommandDeps,
  last: LastEditor,
  sessionID: unknown,
): Promise<void> {
  const target = typeof sessionID === 'string' ? sessionID : deps.chats.activeSessionID;
  if (target === undefined) {
    void vscode.window.showInformationMessage(t('Open a chat editor to add context to it.'));
    return;
  }
  const editor = last.current;
  const selection =
    editor && editor.document.uri.scheme === 'file' ? selectionLabel(editor) : undefined;
  const entries: PickEntry[] = [
    { id: 'files', label: `$(files) ${t('Files and Folders...')}` },
    ...(selection === undefined || !editor
      ? []
      : [
          {
            id: 'selection' as const,
            label: `$(list-selection) ${t('Selection')}`,
            description: pickText(selection, 200).text,
          },
        ]),
    { id: 'editors', label: `$(multiple-windows) ${t('Open Editors...')}` },
  ];
  const picked = await vscode.window.showQuickPick(entries, {
    placeHolder: t('Add context to the message'),
  });
  if (!picked) return;
  const candidates =
    picked.id === 'files'
      ? await pickFiles()
      : picked.id === 'editors'
        ? await pickEditors()
        : editor
          ? editorCandidates(editor)
          : [];
  if (candidates.length > 0) await deliver(deps, candidates, { target });
}

interface PathEntry extends vscode.QuickPickItem {
  candidate: ContextCandidate;
}

/** An entry of a file or folder: its path relative to the workspace, as text. */
function pathEntry(candidate: ContextCandidate): PathEntry {
  const label = relativeLabel(candidate.path);
  const icon = candidate.kind === 'folder' ? 'folder' : 'file';
  return {
    label: `$(${icon}) ${pickText(candidate.kind === 'folder' ? `${label}/` : label, 500).text}`,
    candidate,
  };
}

/**
 * "Files and Folders...": the files of the workspace that `files.exclude` does not hide (at most
 * `MAX_PICK_FILES`), and the folders they are in, in one list with several picks.
 */
async function pickFiles(): Promise<ContextCandidate[]> {
  const found = await vscode.workspace.findFiles('**/*', undefined, MAX_PICK_FILES + 1);
  const files = found.filter((uri) => uri.scheme === 'file').slice(0, MAX_PICK_FILES);
  // 0 files (an empty workspace, or none open): no empty Quick Pick.
  if (files.length === 0) {
    void vscode.window.showInformationMessage(t('The workspace has no files to add.'));
    return [];
  }
  const roots = workspaceFolders();
  const folders = new Set<string>();
  for (const file of files) {
    let dir = nodePath.dirname(file.fsPath);
    while (!folders.has(dir)) {
      const root = roots.some((each) => samePath(each, dir));
      if (!root && !roots.some((each) => isInside(nodePath, each, dir))) break;
      folders.add(dir);
      if (root) break;
      dir = nodePath.dirname(dir);
    }
  }
  const entries = [
    ...[...folders].map((path) => pathEntry({ kind: 'folder', path })),
    ...files.map((uri) => pathEntry({ kind: 'file', path: uri.fsPath })),
  ].sort((a, b) => a.label.localeCompare(b.label));
  const picked = await vscode.window.showQuickPick(entries, {
    canPickMany: true,
    placeHolder:
      found.length > MAX_PICK_FILES
        ? t(
            'The first {0} files of the workspace. Send others from the Explorer.',
            MAX_PICK_FILES.toLocaleString(),
          )
        : t('Select files and folders to add'),
  });
  return (picked ?? []).map((entry) => entry.candidate);
}

/** "Open Editors...": the files open in an editor tab, in one list with several picks. */
async function pickEditors(): Promise<ContextCandidate[]> {
  const seen = new Set<string>();
  const entries: PathEntry[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (!(input instanceof vscode.TabInputText) || input.uri.scheme !== 'file') continue;
      const key = input.uri.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(pathEntry({ kind: 'file', path: input.uri.fsPath }));
    }
  }
  if (entries.length === 0) {
    void vscode.window.showInformationMessage(t('No file is open in an editor.'));
    return [];
  }
  const picked = await vscode.window.showQuickPick(entries, {
    canPickMany: true,
    placeHolder: t('Select open editors to add'),
  });
  return (picked ?? []).map((entry) => entry.candidate);
}

/** Registers the commands and the quick fix. */
export function registerContextCommands(deps: ContextCommandDeps): vscode.Disposable[] {
  const last = new LastEditor();
  return [
    vscode.window.onDidChangeActiveTextEditor((editor) => last.seen(editor)),
    vscode.commands.registerCommand(COMMANDS.sendSelection, () => sendSelection(deps)),
    vscode.commands.registerCommand(COMMANDS.sendToOpenCode, (uri?: unknown, uris?: unknown) =>
      sendResources(deps, uri, uris),
    ),
    vscode.commands.registerCommand(
      COMMANDS.fixWithOpenCode,
      (uri?: unknown, start?: unknown, end?: unknown, messages?: unknown) =>
        fixWithOpenCode(deps, uri, start, end, messages),
    ),
    vscode.commands.registerCommand(COMMANDS.chatAddContext, (sessionID?: unknown) =>
      addFromPick(deps, last, sessionID),
    ),
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      new FixWithOpenCodeProvider(),
      {
        providedCodeActionKinds: FixWithOpenCodeProvider.kinds,
      },
    ),
  ];
}
