// The tool call a permission request asks for (its `source`), and the whole command of a shell
// request. OpenCode names in a shell request's `resources` only the commands it checks: it leaves
// out a `cd` and declarations such as `export X=1;` (2.4.1–2.4.3, `probes-permissions`), and the
// request carries no command of its own. The tool call's input has it, in the store while the
// session has an open chat editor (store.ts keeps messages of those only). Used by the session
// grants (#86) and by the permission card, which shows the whole command (#138).
import { isRecord } from '../api/json';
import type { Message, PermissionRequest, ToolPart } from '../store/model';

interface Messages {
  messages(sessionID: string): readonly Message[];
}

/** The tool call of the request, if the store has it. */
export function toolCallOf(store: Messages, request: PermissionRequest): ToolPart | undefined {
  const source = request.source;
  if (!source || source.messageID === '' || source.toolID === '') return undefined;
  const message = store.messages(request.sessionID).find((each) => each.id === source.messageID);
  if (message?.kind !== 'assistant') return undefined;
  return message.parts.find(
    (part): part is ToolPart => part.kind === 'tool' && part.id === source.toolID,
  );
}

/** The input of a shell call: its command, and the working directory it names, if any. */
export interface ShellInput {
  command: string;
  /** `workdir` or `cwd` of the input, whatever its value: the command runs elsewhere. */
  workdir?: unknown;
}

/** The names a call of the shell tool has (`shell`, and `bash` the way models also call it). */
const SHELL_TOOLS: ReadonlySet<string> = new Set(['shell', 'bash']);

/**
 * The whole command of a shell request, from its tool call's decoded input (`command`, or `cmd`
 * if that is all there is). Undefined while the input streams, without a tool call in the store,
 * for a call of another tool, or when `command` and `cmd` differ.
 */
export function shellInputOf(store: Messages, request: PermissionRequest): ShellInput | undefined {
  return shellInputOfCall(toolCallOf(store, request));
}

/** `shellInputOf` of a tool call already looked up (`toolCallOf`). */
export function shellInputOfCall(call: ToolPart | undefined): ShellInput | undefined {
  if (call === undefined || !SHELL_TOOLS.has(call.name)) return undefined;
  const input = call.input;
  if (!isRecord(input)) return undefined;
  const { command, cmd } = input;
  const text = typeof command === 'string' ? command : typeof cmd === 'string' ? cmd : undefined;
  if (text === undefined) return undefined;
  if (cmd !== undefined && cmd !== text) return undefined;
  const workdir = input.workdir ?? input.cwd;
  return workdir === undefined ? { command: text } : { command: text, workdir };
}

/**
 * A piece of a shell command (#138): what OpenCode asks about (`asked`, one of its `resources`),
 * what runs besides without being asked about (`also`: a `cd`, `export X=1`, anything not found
 * among the resources), or, without a kind, the blanks and operators between commands.
 */
export interface CommandPart {
  text: string;
  kind?: 'asked' | 'also';
}

/**
 * A blank or an operator between commands: a space, a tab, a line break, `;`, `&`, `|`, a
 * parenthesis. No other character: a carriage return, a no-break space or a bidi control is part
 * of a word to the shell, so the card names it as something that runs.
 */
const isBetween = (char: string | undefined) => char !== undefined && /[ \t\n;&|()]/.test(char);

/**
 * The command in pieces, in order: each resource where it stands in the command as a command of
 * its own (from the start, a blank or an operator to the end, a blank or an operator), after the
 * one before it; what lies between them is `also` unless it is only blanks and operators. A
 * resource that is not found that way marks nothing, so its text, and any text OpenCode left out,
 * is `also`: when in doubt, the card says that more runs. Linear in the command for each resource
 * found at its first place; at most command × resource for a resource that also stands inside a
 * word.
 */
export function commandParts(command: string, resources: readonly string[]): CommandPart[] {
  const parts: CommandPart[] = [];
  let at = 0;
  /** The text from `at` to `end`: operators and blanks at its ends apart, what is left `also`. */
  const gap = (end: number) => {
    let start = at;
    let stop = end;
    while (start < stop && isBetween(command[start])) start++;
    while (stop > start && isBetween(command[stop - 1])) stop--;
    if (start > at) parts.push({ text: command.slice(at, start) });
    if (stop > start) parts.push({ text: command.slice(start, stop), kind: 'also' });
    if (end > stop) parts.push({ text: command.slice(stop, end) });
  };
  for (const resource of resources) {
    const needle = resource.trim();
    if (needle === '') continue;
    const found = findCommand(command, needle, at);
    if (found < 0) continue;
    gap(found);
    parts.push({ text: needle, kind: 'asked' });
    at = found + needle.length;
  }
  gap(command.length);
  return parts;
}

/** Where `needle` stands as a command of its own in `command`, from `from` on; -1 if nowhere. */
function findCommand(command: string, needle: string, from: number): number {
  for (
    let index = command.indexOf(needle, from);
    index >= 0;
    index = command.indexOf(needle, index + 1)
  ) {
    const before = index === 0 || isBetween(command[index - 1]);
    const end = index + needle.length;
    const after = end === command.length || isBetween(command[end]);
    if (before && after) return index;
  }
  return -1;
}
