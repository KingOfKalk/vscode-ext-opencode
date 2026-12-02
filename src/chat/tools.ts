// What the block of a tool call shows (SPEC-CHAT-04): its icon, its target per the table of the
// spec, its input and output as text, and its duration. Tools the table does not name, and tool
// names OpenCode adds later, use the generic rule (SPEC-API-08 AC-2); `subagent` and `question`
// use it too until their own blocks come (v0.6.0, v0.3.0). No VS Code API here.
import { isRecord, str } from '../api/json';
import type { Translate } from '../instance/messages';
import type { ToolPart } from '../store/model';
import type { ViewTool } from './protocol';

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
function patchFiles(input: Record<string, unknown>): string[] {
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

export function viewTool(part: ToolPart, t: Translate): ViewTool {
  // A call the instance never ended stays so: interrupted, not running (SPEC-API-09).
  const interrupted =
    part.state === 'incomplete' && (part.status === 'streaming' || part.status === 'running');
  const view: ViewTool = {
    kind: 'tool',
    id: part.id,
    name: part.name,
    status: interrupted ? 'interrupted' : part.status,
    icon: toolIcon(part.name),
    input: part.input === undefined ? '' : displayJson(part.input),
  };
  const target = toolTarget(part.name, part.input, t);
  if (target !== undefined && target !== '') view.target = target;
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
  if (part.gap) view.gap = true;
  return view;
}
