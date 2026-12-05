// The tool call a permission request asks for (its `source`), and the whole command of a shell
// request. OpenCode names in a shell request's `resources` only the commands it checks: it leaves
// out a `cd` and declarations such as `export X=1;` (2.4.1–2.4.3, `probes-permissions`), and the
// request carries no command of its own. The tool call's input has it, in the store while the
// session has an open chat editor (store.ts keeps messages of those only). Used by the session
// grants (#86); a card that shows the whole command can use it too.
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
  const call = toolCallOf(store, request);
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
