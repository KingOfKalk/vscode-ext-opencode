// What the block of a tool call shows (SPEC-CHAT-04): its icon, its target per the table of the
// spec, its input and output as text, and its duration. Tools the table does not name, and tool
// names OpenCode adds later, use the generic rule (SPEC-API-08 AC-2); `subagent` uses it too until
// its own block comes (v0.6.0). A `subagent` row already shows the status and duration of its
// child session (SPEC-SUB-02, v0.2.0). A `question` row is the form block of SPEC-PERM-05: it
// waits while its form is pending, and shows the questions and then the answers below it.
// No VS Code API here.
import { isRecord, str } from '../api/json';
import type { Translate } from '../instance/messages';
import {
  type PermissionNote,
  subagentChild,
  type ToolPart,
  type TurnOutcome,
} from '../store/model';
import type { DisplayStatus } from '../store/status';
import { viewQuestions } from './forms';
import { isPathLike } from './paths';
import {
  MAX_VIEW_CHANGES,
  type ViewSubagentStatus,
  type ViewTool,
  type ViewToolFile,
} from './protocol';
import { shownPath, toolFiles } from './toolDiffs';

/**
 * What a `subagent` row and the permission note of a call need of the session store
 * (`SessionStore` has all of it).
 */
export interface SubagentSource {
  session(
    id: string,
  ): { outcome?: TurnOutcome; time: { busy?: number; idle?: number } } | undefined;
  displayStatus(id: string): DisplayStatus;
  /** The note of a call whose permission request went without an answer from here (SPEC-PERM-08). */
  permissionNote?(messageID: string, toolID: string): PermissionNote | undefined;
  /** The latest such note of a child session: its `subagent` row shows it (SPEC-SUB-03). */
  subagentNote?(childID: string): PermissionNote | undefined;
  /** Whether a permission request of this call is pending: the row says "Waiting for you" (#94). */
  permissionPending?(messageID: string, toolID: string): boolean;
  /** Whether the form of this `question` call is pending: the row waits too (SPEC-PERM-05). */
  formPending?(messageID: string, toolID: string): boolean;
}

/** The codicon per tool; any other tool has `tools`. */
const ICONS: Readonly<Record<string, string>> = {
  read: 'file',
  edit: 'edit',
  write: 'new-file',
  list: 'list-tree',
  patch: 'diff',
  shell: 'terminal',
  bash: 'terminal',
  grep: 'search',
  glob: 'search',
  webfetch: 'globe',
  websearch: 'search',
  skill: 'lightbulb',
  todowrite: 'checklist',
  question: 'comment-discussion',
};

/** The fields of the generic rule: the first of these in the input is the target. */
const GENERIC_FIELDS = new Set(['path', 'file', 'url', 'command', 'query']);

export function toolIcon(name: string): string {
  return Object.hasOwn(ICONS, name) ? (ICONS[name] ?? 'tools') : 'tools';
}

const firstLine = (text: string): string => text.split(/\r?\n/, 1)[0] ?? '';

/** The first of `keys` that is a string field of `input`. */
function field(input: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = str(input[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * The files a `patch` call changes: a `files` list, or the `*** Add File:`, `*** Update File:` and
 * `*** Delete File:` lines of its patch text.
 */
export function patchFiles(input: Record<string, unknown>): string[] {
  if (Array.isArray(input.files)) {
    return input.files
      .map((file: unknown) => (isRecord(file) ? field(file, 'path', 'file') : str(file)))
      .filter((file): file is string => file !== undefined);
  }
  const text = field(input, 'patchText', 'patch', 'input');
  if (text === undefined) return [];
  return [...text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) =>
    (match[1] ?? '').trim(),
  );
}

/**
 * The file a call works on, for its file link (SPEC-CHAT-12): the path of `read`, `edit` and
 * `write`, the first file of `patch`; undefined for other tools (`list` names a folder). As the
 * input names it: whether it is a file in a workspace folder, the host decides when the webview
 * asks (chat/files.ts).
 */
export function toolFile(name: string, input: unknown): string | undefined {
  const fields = isRecord(input) ? input : {};
  switch (name) {
    case 'read':
    case 'edit':
    case 'write':
      return field(fields, 'path', 'filePath', 'file');
    case 'patch':
      return patchFiles(fields)[0];
    default:
      return undefined;
  }
}

/** What a call works on, per the table of SPEC-CHAT-04; undefined for none. */
export function toolTarget(name: string, input: unknown, t: Translate): string | undefined {
  const fields = isRecord(input) ? input : {};
  switch (name) {
    case 'read':
    case 'edit':
    case 'write':
    case 'list':
      return field(fields, 'path', 'filePath', 'file');
    case 'patch': {
      const [first, ...rest] = patchFiles(fields);
      if (first === undefined) return undefined;
      return rest.length === 0 ? first : t('{0} and {1} more', first, String(rest.length));
    }
    case 'shell':
    case 'bash': {
      const command = field(fields, 'command');
      return command === undefined ? undefined : firstLine(command);
    }
    case 'grep':
    case 'glob': {
      const pattern = field(fields, 'pattern');
      const path = field(fields, 'path');
      if (pattern === undefined) return path;
      return path === undefined ? pattern : t('{0} in {1}', pattern, path);
    }
    case 'webfetch':
      return field(fields, 'url');
    case 'websearch':
      return field(fields, 'query');
    case 'skill':
      return field(fields, 'name', 'skill');
    case 'todowrite':
      return t('Todo list updated');
    default:
      for (const [key, value] of Object.entries(fields)) {
        if (GENERIC_FIELDS.has(key) && typeof value === 'string') return firstLine(value);
      }
      return undefined;
  }
}

/** JSON for the eye: indented; a string stays as it is. */
export function displayJson(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2) ?? '';
}

/**
 * The result of a call as text: its text items, and a line per file (name and type; never the
 * content of a `data:` URI).
 */
export function toolOutput(content: unknown): string | undefined {
  if (content === undefined || content === null) return undefined;
  if (!Array.isArray(content)) return displayJson(content);
  return content
    .map((item: unknown) => {
      if (!isRecord(item)) return displayJson(item);
      if (item.type === 'text') return str(item.text) ?? '';
      if (item.type === 'file') {
        const uri = str(item.uri);
        return [str(item.name), str(item.mime), uri?.startsWith('data:') ? undefined : uri]
          .filter((entry): entry is string => entry !== undefined && entry !== '')
          .join(' ');
      }
      return displayJson(item);
    })
    .join('\n');
}

/**
 * The status and duration of a subagent's child session for its `subagent` row (SPEC-SUB-02):
 * from the child's display status, and once it ended from its outcome and its busy and idle
 * times. Live events and a resync's session record both set these (2.4.1–2.4.3, contract test
 * `probes-session` "SPEC-SUB-02: ..."). Undefined while the store does not know the child, or the
 * child has not run yet: the row then shows the call's own status, as before.
 */
export function viewSubagent(
  source: SubagentSource,
  childID: string,
): { status: ViewSubagentStatus; duration?: number } | undefined {
  const record = source.session(childID);
  if (!record) return undefined;
  let status: ViewSubagentStatus;
  switch (source.displayStatus(childID)) {
    case 'waiting-permission':
    case 'waiting-answer':
    case 'waiting-review':
      status = 'waiting';
      break;
    case 'working':
      status = 'working';
      break;
    case 'error':
      status = 'failed';
      break;
    case 'cancelled':
      status = 'cancelled';
      break;
    case 'interrupted':
      status = 'interrupted';
      break;
    case 'done':
    case 'idle':
      if (record.outcome !== 'succeeded') return undefined;
      status = 'done';
  }
  const { busy, idle } = record.time;
  if (status === 'working' || status === 'waiting' || busy === undefined || idle === undefined) {
    return { status };
  }
  // An idle time before the busy one is that of an earlier run: no duration.
  return idle >= busy ? { status, duration: idle - busy } : { status };
}

/**
 * What the row of a call shows besides its own block (`ViewTool.files`, `moreFiles`, `changed`,
 * `reveal`; SPEC-CHAT-04, decision 8 of issue 16): the files of an `edit` or `patch` call with
 * their counts (at most `MAX_VIEW_CHANGES`, the sums over all of them), or the link to the file's
 * row in the answer's list for a `write` and a call without a diff of its own.
 */
export function viewToolFiles(
  part: ToolPart,
  directory: string | undefined,
): Pick<ViewTool, 'files' | 'moreFiles' | 'changed' | 'reveal'> {
  if (part.status !== 'completed') return {};
  const files = toolFiles(part);
  if (files) {
    let added = 0;
    let removed = 0;
    for (const file of files) {
      added += file.added;
      removed += file.removed;
    }
    const shown: ViewToolFile[] = files.slice(0, MAX_VIEW_CHANGES).map((file) => ({
      path: shownPath(directory, file.path),
      kind: file.kind,
      added: file.added,
      removed: file.removed,
    }));
    return {
      files: shown,
      ...(files.length > shown.length ? { moreFiles: files.length - shown.length } : {}),
      changed: { added, removed },
    };
  }
  const writes = part.name === 'write' || part.name === 'edit' || part.name === 'patch';
  return writes && toolFile(part.name, part.input) !== undefined ? { reveal: true } : {};
}

/**
 * The view of a tool call. `children`: the store, for the child session of a `subagent` call;
 * without it the row shows the call's own status. `directory`: the session's folder, which the
 * paths of an `edit` or `patch` call are shown relative to.
 */
export function viewTool(
  part: ToolPart,
  t: Translate,
  children?: SubagentSource,
  messageID?: string,
  directory?: string,
): ViewTool {
  // A call the instance never ended stays so: interrupted, not running (SPEC-API-09).
  const interrupted =
    part.state === 'incomplete' && (part.status === 'streaming' || part.status === 'running');
  // A call whose permission request is pending waits for the user, not for its tool (#94): it is
  // "Running" again once the request is allowed, and has its end state after a deny.
  const waiting =
    !interrupted &&
    (part.status === 'streaming' || part.status === 'running') &&
    messageID !== undefined &&
    (children?.permissionPending?.(messageID, part.id) === true ||
      children?.formPending?.(messageID, part.id) === true);
  const view: ViewTool = {
    kind: 'tool',
    id: part.id,
    name: part.name,
    status: interrupted ? 'interrupted' : waiting ? 'waiting' : part.status,
    icon: toolIcon(part.name),
    input: part.input === undefined ? '' : displayJson(part.input),
  };
  const target = toolTarget(part.name, part.input, t);
  if (target !== undefined && target !== '') view.target = target;
  const file = toolFile(part.name, part.input);
  if (file !== undefined && isPathLike(file)) view.file = file;
  const output = toolOutput(part.content);
  if (output !== undefined) view.output = output;
  if (part.error) view.error = part.error.message || part.error.type;
  const start = part.time.ran ?? part.time.created;
  if (
    (part.status === 'completed' || part.status === 'error') &&
    start !== undefined &&
    part.time.completed !== undefined
  ) {
    view.duration = Math.max(0, part.time.completed - start);
  }
  // FR-CHAT-23: the clock time of the step is when the call began: its creation, else its run; a
  // time that is 0, negative or not a number is unknown, and the next one is tried.
  const at = [part.time.created, part.time.ran].find(
    (time): time is number => time !== undefined && Number.isFinite(time) && time > 0,
  );
  if (at !== undefined) view.at = at;
  if (part.gap) view.gap = true;
  // SPEC-CHAT-04, decision 8 of issue 16: the diffs of an edit or patch call, or the link to the list.
  Object.assign(view, viewToolFiles(part, directory));
  // SPEC-PERM-05: the form block of a `question` call.
  const questions = viewQuestions(part);
  if (questions) {
    view.questions = questions.questions;
    if (questions.more > 0) view.moreQuestions = questions.more;
  }
  // SPEC-PERM-08: "Answered in another client", "Withdrawn", "Allowed by your saved approval".
  const note = messageID === undefined ? undefined : children?.permissionNote?.(messageID, part.id);
  if (note) view.permissionNote = note;
  // SPEC-SUB-02: the call returns at once (SPEC-SUB-04); the row says how its child is doing.
  const child = interrupted ? undefined : subagentChild(part);
  const subagent = children && child !== undefined ? viewSubagent(children, child) : undefined;
  if (children && child !== undefined && !view.permissionNote) {
    const childNote = children.subagentNote?.(child);
    if (childNote) view.permissionNote = childNote;
  }
  if (subagent) {
    view.subagent = subagent.status;
    if (subagent.duration === undefined) delete view.duration;
    else view.duration = subagent.duration;
  }
  return view;
}
