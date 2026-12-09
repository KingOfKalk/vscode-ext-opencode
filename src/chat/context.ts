// Context items on the host (SPEC-CHAT-09, FR-CTX-01, -05, -07; #168): the chips Send to OpenCode,
// the `+` of the input box and Fix with OpenCode add, and the check before a message with chips is
// sent. No VS Code API: the glue is chat/contextCommands.ts, the tests drive this with fakes.
//
// An item names a file, a folder or lines of a file by its `file:` URI, or a subagent by name. The
// host checks an item when it adds it and again when the message is sent: the webview renders model
// output, so the items it sends back are untrusted (overview §3.4), and a file may have changed
// since. A send carries only items the host added to that chat editor itself (chat/contextGrants.ts),
// and those by the host's copy. A file, folder or lines go to OpenCode only if all of this holds:
// 1. Its URI is a `file:` URI of this computer (`fileURLToPath`: no host, no other scheme).
// 2. The resolver of the clickable file paths (chat/files.ts, SPEC-CHAT-12) finds it in a workspace
//    folder: walked one segment at a time from the folder's real path, a link followed only to a
//    target in a workspace folder, no UNC or device path, no Windows device name; a file must be a
//    file, a folder a folder. A workspace folder itself is a folder of the workspace. Nothing here
//    calls `realpath` on the path, and nothing else touches the path before this check. Nothing in
//    a `.git` folder (it may hold tokens, `.git/config`), by its path or by the target a link on
//    the way leads to (`cfg` -> `.git`, #169); the ignore badge looks at that target too.
// 3. A file is at most `MAX_CONTEXT_FILE_BYTES` on disk, lines at most that much as text, a folder at
//    most `MAX_FOLDER_ENTRIES` entries, and the files, lines and folder listings of one message at
//    most `MAX_CONTEXT_BYTES` together (a listing counted by the names of its entries). OpenCode caps
//    none of them: it attaches a file whole (its content in the inbox event and the stored message,
//    which a file past 24 MB makes larger than the event stream takes, api/sse.ts) and a folder as
//    the list of all its entries (contract probes "SPEC-CHAT-09 (#168)").
// 4. Lines are sent as text in the prompt, after the user's text, in a fenced block headed
//    `From <path>:<lines>:`, taken from the file's document (open, or opened; a file not open is
//    opened only up to `MAX_CONTEXT_FILE_BYTES` on disk); a file whose editor has unsaved changes is
//    sent the same way (OpenCode reads the file on disk). Only that text counts for the size cap. A
//    block longer than `MAX_INLINE_LENGTH` (the prompt's cap less room for the user's text) is no
//    chip: it could never be sent. Retry sends the files of the message again by URI
//    (`inline: false`), checked again for confinement and the caps but not against the items the
//    host added (chat/contextGrants.ts): by design, the store has them from a message sent before.
// What is sent is the checked path, as `pathToFileURL` writes it (the probes pin that OpenCode reads
// such URIs with spaces, non-ASCII, `#`, `%` and `?` in names). An error names the item by its label,
// cut and with hidden characters escaped (ui/safeText.ts); so does the header of a block.
//
// Left open (time of check to time of use): OpenCode reads a file by its URI after the check, so a
// path swapped for a link between the two is read where the link points; and a hard link in the
// workspace to a file outside it is a file in the workspace to any path check. Both need write
// access to the workspace folder. SPEC-CHAT-09 says so.
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Translate } from '../instance/messages';
import type { UserFile } from '../store/model';
import { escapeHidden, notifyText } from '../ui/safeText';
import { type CheckedPath, inGitFolder } from './files';
import { type ContextItem, MAX_PROMPT_LENGTH, MAX_VIEW_CHIPS, type ViewChip } from './protocol';
import { isSensitivePath } from './sensitive';

/** A file sent as context is at most this large on disk, or as text (1 MiB). */
export const MAX_CONTEXT_FILE_BYTES = 1024 * 1024;

/** The files, lines and folder listings of one message are at most this large together (4 MiB). */
export const MAX_CONTEXT_BYTES = 4 * 1024 * 1024;

/** A folder sent as context has at most this many entries (OpenCode lists every one). */
export const MAX_FOLDER_ENTRIES = 10_000;

/**
 * Room left in the prompt for the user's text when lines or an unsaved file are added as text: a
 * block longer than `MAX_INLINE_LENGTH` could never be sent, so no chip is made of it.
 */
export const INLINE_MARGIN = 1024;

/** The longest block of lines or of an unsaved file a chip is made of (characters). */
export const MAX_INLINE_LENGTH = MAX_PROMPT_LENGTH - INLINE_MARGIN;

/**
 * `ContextHost.text` of a file that is not open and larger than `MAX_CONTEXT_FILE_BYTES` on disk:
 * it is not opened as a document (VS Code would read all of it).
 */
export class TextTooLargeError extends Error {
  constructor() {
    super('The file is too large to open as a document');
    this.name = 'TextTooLargeError';
  }
}

/** OpenCode's type of a folder attachment (contract probe "SPEC-CHAT-09: attaches folders"). */
export const FOLDER_MIME = 'application/x-directory';

/** What a folder lists: its entries, counted up to `max + 1`, and the UTF-8 bytes of their names. */
export interface FolderListing {
  count: number;
  /** The names of the entries counted, each with a line break: an estimate of the listing. */
  bytes: number;
}

/** What the checks need of the file system: the resolver of chat/files.ts, `stat`, `opendir`. */
export interface ContextFileSystem {
  /**
   * The checked path of `path` if it is a file (or a folder) in a workspace folder (rule 2), with
   * the target its links lead to (chat/files.ts `locate`), else undefined. Never throws.
   */
  check(path: string, kind: 'file' | 'folder'): Promise<CheckedPath | undefined>;
  /** The size of a file in bytes. Only for a checked path. */
  size(path: string): Promise<number>;
  /** The entries of a folder, counted up to `max + 1` at most. Only for a checked path. */
  entries(path: string, max: number): Promise<FolderListing>;
}

/** What the checks need of VS Code. */
export interface ContextHost extends ContextFileSystem {
  /** The text of the editor of the file at `path` if it has unsaved changes, else undefined. */
  unsaved(path: string): string | undefined;
  /**
   * The text of the file's document: the open one, else the file opened as a document; undefined
   * if it cannot be read as text. A file that is not open and larger than `MAX_CONTEXT_FILE_BYTES` on
   * disk is not opened: `TextTooLargeError`. Only for a checked path.
   */
  text(path: string): Promise<string | undefined>;
  /** The path as the user knows it: relative to its workspace folder (with its name in a multi-root). */
  relative(path: string): string;
  t: Translate;
}

/** What is added as a chip, before it is checked. */
export interface ContextCandidate {
  kind: 'file' | 'folder' | 'selection';
  /** The file system path (VS Code's `fsPath`). */
  path: string;
  /** Of a selection: the first and last line, from 1. */
  start?: number;
  end?: number;
}

/**
 * A checked item: the chip, or why it is none. `target` is the file or folder a link in the path led
 * to, when it is another one (#169): the ignore check badges the chip by it too.
 */
export type ContextCheck =
  { ok: true; item: ContextItem; target?: string } | { ok: false; error: string };

/** What a message with chips sends: the text with unsaved files appended, the files, the agents. */
export type PreparedContext =
  | { ok: true; text: string; files: { uri: string }[]; agents: { name: string }[] }
  | { ok: false; error: string };

/** The path of a `file:` URI on this computer; undefined for anything else (rule 1). */
export function pathOfFileUri(uri: string): string | undefined {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'file:') return undefined;
  url.search = '';
  url.hash = '';
  try {
    return fileURLToPath(url);
  } catch {
    // A host on POSIX, an encoded `/`, a relative path on Windows.
    return undefined;
  }
}

/** The URI OpenCode gets for a checked path, with the lines of a selection. */
export function contextUri(path: string, lines?: { start: number; end: number }): string {
  const uri = pathToFileURL(path).href;
  return lines ? `${uri}?start=${String(lines.start)}&end=${String(lines.end)}` : uri;
}

/** How an item is named in an error: its label, cut and with hidden characters escaped. */
const named = (item: { label: string }) => notifyText(item.label);

/** Megabytes in an error. */
const megabytes = (bytes: number) => String(bytes / (1024 * 1024));

type Sized = { ok: true; bytes: number } | { ok: false; error: string };

/** The error of an item that is no file or folder of the workspace. */
export const notInWorkspace = (item: { label: string }, t: Translate) =>
  t('{0} is no file or folder in the workspace. Only those can be sent to OpenCode.', named(item));

/** The error of an item past `MAX_CONTEXT_FILE_BYTES`. */
const tooLarge = (item: { label: string }, t: Translate) =>
  t(
    '{0} is larger than {1} MB. Send some lines of it instead.',
    named(item),
    megabytes(MAX_CONTEXT_FILE_BYTES),
  );

/** The error of lines of a file past `MAX_CONTEXT_FILE_BYTES` that is not open in an editor. */
const tooLargeToOpen = (item: { label: string }, t: Translate) =>
  t(
    '{0} is larger than {1} MB and not open in an editor. Open it to send lines of it.',
    named(item),
    megabytes(MAX_CONTEXT_FILE_BYTES),
  );

/** The error of a message, or of lines or an unsaved file, past `MAX_PROMPT_LENGTH` as text. */
const tooLong = (t: Translate) =>
  t(
    'The message with the lines and unsaved files as text is too long: {0} characters at most.',
    MAX_PROMPT_LENGTH,
  );

/** The error of an item in a `.git` folder, or behind a link to one (rule 2). */
const inGit = (item: { label: string }, t: Translate) =>
  t('{0} is in the .git folder of a repository. It is not sent to OpenCode.', named(item));

/**
 * The checked path of an item's file or folder and the target its links lead to, or why there is
 * none (rules 1 and 2). `sensitive`: the name of the path or of the target, relative to its
 * workspace folder, says it may hold secrets (#196).
 */
async function checkedPath(
  item: { kind: 'file' | 'folder' | 'selection'; uri: string; label: string },
  host: ContextHost,
): Promise<
  { ok: true; path: string; target: string; sensitive: boolean } | { ok: false; error: string }
> {
  const path = pathOfFileUri(item.uri);
  const checked =
    path === undefined
      ? undefined
      : await host.check(path, item.kind === 'folder' ? 'folder' : 'file').catch(() => undefined);
  if (checked === undefined) return { ok: false, error: notInWorkspace(item, host.t) };
  if (inGitFolder(checked.relative) || inGitFolder(checked.targetRelative)) {
    return { ok: false, error: inGit(item, host.t) };
  }
  return {
    ok: true,
    path: checked.path,
    target: checked.target,
    sensitive: isSensitivePath(checked.relative) || isSensitivePath(checked.targetRelative),
  };
}

/** Rule 3 for a file: its size, or why it is too large. */
async function fileSize(path: string, item: { label: string }, host: ContextHost): Promise<Sized> {
  let bytes: number;
  try {
    bytes = await host.size(path);
  } catch {
    return { ok: false, error: notInWorkspace(item, host.t) };
  }
  if (bytes > MAX_CONTEXT_FILE_BYTES) return { ok: false, error: tooLarge(item, host.t) };
  return { ok: true, bytes };
}

/** Rule 3 for a folder: at most `MAX_FOLDER_ENTRIES` entries; `bytes` estimates its listing. */
async function folderSize(
  path: string,
  item: { label: string },
  host: ContextHost,
): Promise<Sized> {
  const { t } = host;
  let listing: FolderListing;
  try {
    listing = await host.entries(path, MAX_FOLDER_ENTRIES);
  } catch {
    return { ok: false, error: notInWorkspace(item, t) };
  }
  if (listing.count > MAX_FOLDER_ENTRIES) {
    return {
      ok: false,
      error: t(
        '{0} has more than {1} entries. Send a folder inside it instead.',
        named(item),
        MAX_FOLDER_ENTRIES.toLocaleString('en'),
      ),
    };
  }
  return { ok: true, bytes: listing.bytes };
}

/** The lines `start` to `end` (from 1) of a text; the whole text without them. */
function linesOf(text: string, lines?: { start: number; end: number }): string {
  if (!lines) return text;
  return text
    .split('\n')
    .slice(lines.start - 1, lines.end)
    .join('\n');
}

/** Rule 3 for text: its UTF-8 size. */
function textSize(text: string, item: { label: string }, host: ContextHost): Sized {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_CONTEXT_FILE_BYTES) return { ok: false, error: tooLarge(item, host.t) };
  return { ok: true, bytes };
}

/**
 * Rules 3 and 4 for lines: their text, from the editor with unsaved changes, else from the file's
 * document; only those lines count, whatever the size of the file. A file that is not open is opened
 * only up to `MAX_CONTEXT_FILE_BYTES` on disk.
 */
async function linesText(
  path: string,
  lines: { start: number; end: number },
  item: { label: string },
  host: ContextHost,
): Promise<
  { ok: true; text: string; bytes: number; unsaved: boolean } | { ok: false; error: string }
> {
  const unsaved = host.unsaved(path);
  let whole = unsaved;
  if (whole === undefined) {
    try {
      whole = await host.text(path);
    } catch (error) {
      if (error instanceof TextTooLargeError)
        return { ok: false, error: tooLargeToOpen(item, host.t) };
      whole = undefined;
    }
  }
  if (whole === undefined) {
    return { ok: false, error: host.t('{0} cannot be read as text.', named(item)) };
  }
  const text = linesOf(whole, lines);
  const size = textSize(text, item, host);
  if (!size.ok) return size;
  return { ok: true, text, bytes: size.bytes, unsaved: unsaved !== undefined };
}

/** The first and last line of a candidate, from 1, the last never before the first. */
function candidateLines(candidate: ContextCandidate): { start: number; end: number } {
  const start = Math.max(1, candidate.start ?? 1);
  return { start, end: Math.max(start, candidate.end ?? start) };
}

/**
 * The chip of a file, folder or selection being added (rules 1 to 3): its label is the path
 * relative to its workspace folder (a folder's ends with `/`), `unsaved` set while its editor has
 * unsaved changes. A selection is measured by its lines, never by the file.
 */
export async function contextItemFor(
  candidate: ContextCandidate,
  host: ContextHost,
): Promise<ContextCheck> {
  const { kind } = candidate;
  const shown = host.relative(candidate.path);
  const probe = {
    kind,
    uri: contextUri(candidate.path),
    label: kind === 'folder' ? `${shown}/` : shown,
  };
  const found = await checkedPath(probe, host);
  if (!found.ok) return found;
  // The ignore check badges the chip by the target of a link too (contextCommands.ts).
  const linked = found.target === found.path ? {} : { target: found.target };
  // The name-based badge, with or without Git (#196): by the path and by the target of a link.
  const mark = found.sensitive ? { sensitive: true as const } : {};
  const label = host.relative(found.path);
  const uri = contextUri(found.path);
  if (kind === 'folder') {
    const size = await folderSize(found.path, probe, host);
    if (!size.ok) return size;
    return {
      ok: true,
      item: { kind, uri, label: label.endsWith('/') ? label : `${label}/`, ...mark },
      ...linked,
    };
  }
  if (kind === 'selection') {
    const lines = candidateLines(candidate);
    const text = await linesText(found.path, lines, probe, host);
    if (!text.ok) return text;
    // Sent as a block after the user's text: one that can never fit is no chip.
    if (textBlock(label, text.text, { lines, unsaved: text.unsaved }).length > MAX_INLINE_LENGTH) {
      return { ok: false, error: tooLong(host.t) };
    }
    const badge = text.unsaved ? { unsaved: true as const } : {};
    return { ok: true, item: { kind, uri, label, ...lines, ...badge, ...mark }, ...linked };
  }
  const unsaved = host.unsaved(found.path);
  const size =
    unsaved === undefined
      ? await fileSize(found.path, probe, host)
      : textSize(unsaved, probe, host);
  if (!size.ok) return size;
  if (
    unsaved !== undefined &&
    textBlock(label, unsaved, { unsaved: true }).length > MAX_INLINE_LENGTH
  ) {
    return { ok: false, error: tooLong(host.t) };
  }
  return {
    ok: true,
    item: {
      kind,
      uri,
      label,
      ...(unsaved === undefined ? {} : { unsaved: true as const }),
      ...mark,
    },
    ...linked,
  };
}

/** A fence one backtick longer than the longest run of backticks in `text`, at least three. */
function fenceFor(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * The block of a file or lines sent as text: a header line `From <path>:` (with the lines, and
 * "(unsaved)" for a file with unsaved changes), then a fenced block. The header starts with a fixed
 * word, so a name that starts with backticks or tildes ("```x", "~~~x") cannot open a fence of its
 * own; hidden characters in the path are escaped, so a name cannot break the line.
 */
export function textBlock(
  path: string,
  text: string,
  options: { lines?: { start: number; end: number }; unsaved: boolean },
): string {
  const { lines, unsaved } = options;
  const shown = [...path].map(escapeHidden).join('');
  const where = lines ? `${shown}:${String(lines.start)}-${String(lines.end)}` : shown;
  const fence = fenceFor(text);
  return `From ${unsaved ? `${where} (unsaved)` : where}:\n${fence}\n${text}\n${fence}`;
}

/** The error of a message past `MAX_CONTEXT_BYTES`. */
const tooMuch = (t: Translate) =>
  t(
    'The files of this message are larger than {0} MB together. Remove some of them.',
    megabytes(MAX_CONTEXT_BYTES),
  );

/**
 * The prompt of a message with context items (rules 1 to 4): every item checked again, the files by
 * their checked URIs, the agents by name, and with `inline` the lines and the files with unsaved
 * changes as text after `text`. The first item that fails ends it: nothing is sent, the error says
 * why.
 */
export async function prepareContext(
  text: string,
  items: readonly ContextItem[],
  host: ContextHost,
  options: { inline: boolean },
): Promise<PreparedContext> {
  const { t } = host;
  const files: { uri: string }[] = [];
  const agents: { name: string }[] = [];
  const blocks: string[] = [];
  let total = 0;
  for (const item of items) {
    if (item.kind === 'agent') {
      agents.push({ name: item.name });
      continue;
    }
    const found = await checkedPath(item, host);
    if (!found.ok) return found;
    const where = host.relative(found.path);
    if (item.kind === 'folder') {
      const size = await folderSize(found.path, item, host);
      if (!size.ok) return size;
      total += size.bytes;
      if (total > MAX_CONTEXT_BYTES) return { ok: false, error: tooMuch(t) };
      files.push({ uri: contextUri(found.path) });
      continue;
    }
    const lines = item.kind === 'selection' ? { start: item.start, end: item.end } : undefined;
    if (lines && options.inline) {
      const sent = await linesText(found.path, lines, item, host);
      if (!sent.ok) return sent;
      total += sent.bytes;
      if (total > MAX_CONTEXT_BYTES) return { ok: false, error: tooMuch(t) };
      blocks.push(textBlock(where, sent.text, { lines, unsaved: sent.unsaved }));
      continue;
    }
    const unsaved = options.inline ? host.unsaved(found.path) : undefined;
    const size =
      unsaved === undefined
        ? await fileSize(found.path, item, host)
        : textSize(unsaved, item, host);
    if (!size.ok) return size;
    total += size.bytes;
    if (total > MAX_CONTEXT_BYTES) return { ok: false, error: tooMuch(t) };
    if (unsaved === undefined) files.push({ uri: contextUri(found.path, lines) });
    else blocks.push(textBlock(where, unsaved, { unsaved: true }));
  }
  const sent = blocks.length === 0 ? text : `${text}\n\n${blocks.join('\n\n')}`;
  if (sent.length > MAX_PROMPT_LENGTH) return { ok: false, error: tooLong(t) };
  return { ok: true, text: sent, files, agents };
}

/** A line of a stored URI's `start` or `end`, if it is one. */
function lineParam(value: string | null): number | undefined {
  if (value === null || !/^[1-9][0-9]{0,8}$/.test(value)) return undefined;
  return Number(value);
}

/**
 * The context items of a stored user message (F11), for Retry (SPEC-CHAT-16): each file by its URI
 * (a folder by its type, lines by `?start=&end=`), each agent by name. A URI that is no `file:` URI
 * stays one that the check refuses, so Retry says why instead of sending less.
 */
export function storedContextItems(
  files: readonly UserFile[] = [],
  agents: readonly string[] = [],
): ContextItem[] {
  const items: ContextItem[] = [];
  for (const file of files) {
    let url: URL | undefined;
    try {
      url = new URL(file.uri);
    } catch {
      url = undefined;
    }
    const start = lineParam(url?.searchParams.get('start') ?? null);
    const end = lineParam(url?.searchParams.get('end') ?? null);
    let uri = file.uri;
    if (url) {
      url.search = '';
      url.hash = '';
      uri = url.href;
    }
    const label = file.name ?? file.uri;
    if (file.mime === FOLDER_MIME) items.push({ kind: 'folder', uri, label });
    else if (start !== undefined && end !== undefined && end >= start) {
      items.push({ kind: 'selection', uri, label, start, end });
    } else items.push({ kind: 'file', uri, label });
  }
  for (const name of agents) items.push({ kind: 'agent', name, label: name });
  return items;
}

/** The longest label of a history chip, as the webview takes it (`MAX_CONTEXT_FIELD_LENGTH`). */
const MAX_CHIP_LABEL = 4096;

/**
 * `label` as a history chip says it: every hidden character (control, bidi, zero-width, tag) as an
 * escape (`escapeHidden`: a stored name is another client's text, and a file name may hold any
 * of them), then the whole of it, or cut with "…" to the longest label, never inside a surrogate
 * pair.
 */
function chipLabel(label: string): string {
  const shown = [...label].map(escapeHidden).join('');
  if (shown.length <= MAX_CHIP_LABEL) return shown;
  let cut = shown.slice(0, MAX_CHIP_LABEL - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * What a file chip says when its path cannot be shown: OpenCode's name for it, else its URI without
 * credentials, query and fragment (a pre-signed link keeps its secret in them; so does a line
 * range, which the chip shows as lines).
 */
function fallbackLabel(file: UserFile | undefined, uri: string): string {
  if (file?.name !== undefined && file.name !== '') return file.name;
  try {
    const url = new URL(uri);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return uri.split(/[?#]/, 1)[0] ?? uri;
  }
}

/** A `file:` URI of this computer: no host, or `localhost`; any other host is another computer's. */
function isLocalFileUri(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.protocol === 'file:' && (url.host === '' || url.host === 'localhost');
  } catch {
    return false;
  }
}

/**
 * The chips a sent user message shows in the history (SPEC-CHAT-09, FR-CTX-05, issue 195), display
 * only: its stored files, then its agents, one chip each (`storedContextItems`: a folder by its
 * type, lines by `?start=&end=`), at most `MAX_VIEW_CHIPS`; none for a message with neither. A
 * `file:` URI of this computer is labelled with its path as `relative` says it (relative to its
 * workspace folder, a path outside it as it is); a folder's label ends with a separator. Any
 * other URI (a file of another client, a `file:` URI of another computer, also on Windows, where
 * it would become a UNC path) keeps OpenCode's name, else the URI without credentials, query and
 * fragment (`fallbackLabel`). No URI is a field of a chip; hidden characters show as escapes
 * (`chipLabel`). A file whose name says it may hold secrets (`isSensitivePath` of its label, #196)
 * has `sensitive`: the badge of the input row, without Git's answer and without a link's target.
 */
export function historyChips(
  files: readonly UserFile[] | undefined,
  agents: readonly string[] | undefined,
  relative: (path: string) => string,
): ViewChip[] {
  const chips: ViewChip[] = [];
  const items = storedContextItems(files, agents);
  items.forEach((item, index) => {
    if (chips.length >= MAX_VIEW_CHIPS) return;
    if (item.kind === 'agent') {
      chips.push({ kind: 'agent', label: chipLabel(item.name) });
      return;
    }
    let label = fallbackLabel(files?.[index], item.uri);
    if (isLocalFileUri(item.uri)) {
      try {
        const shown = relative(fileURLToPath(item.uri));
        if (shown !== '') label = shown;
      } catch {
        // A path this computer cannot name: the name, else the URI, as above.
      }
    }
    if (item.kind === 'folder' && !/[\\/]$/.test(label)) {
      // The platform's own separator: `C:\x\y\` for a folder outside the workspace on Windows.
      label += label.includes('\\') && !label.includes('/') ? '\\' : '/';
    }
    const chip: ViewChip = { kind: item.kind, label: chipLabel(label) };
    // The badge of the input row, by the name as the chip says it (no link to follow here).
    if (isSensitivePath(label)) chip.sensitive = true;
    if (item.kind === 'selection') {
      chip.start = item.start;
      chip.end = item.end;
    }
    chips.push(chip);
  });
  return chips;
}
