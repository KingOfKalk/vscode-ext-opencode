// The data model of the session store (SPEC-API-03, SPEC-API-06, SPEC-API-08). These are the
// extension's own plain types, not the generated ones: the store reads OpenCode's JSON leniently
// and keeps what the views need, with defaults for anything optional (NFR-COMP-02).
import { isRecord, type Json, num, records, str } from '../api/json';

export interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export const NO_TOKENS: Readonly<Tokens> = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};

export type ServerStatus = 'idle' | 'busy' | 'retry';
export type TurnOutcome = 'succeeded' | 'failed' | 'interrupted';

export interface ModelRef {
  id: string;
  providerID: string;
  /**
   * The variant of the model (`Model.Ref.variant`, SPEC-CFG-07). A switch without one leaves
   * `default` on 2.4.x; the label hides that. Never set means none.
   */
  variant?: string;
}

export interface SessionRecord {
  id: string;
  /** Set for a child session (a subagent's), not for a fork. */
  parentID?: string;
  /**
   * The project OpenCode files the session under (`Session.Info.projectID`): its saved approvals
   * are listed by it (SPEC-PERM-09, #173). One per location directory (2.4.1–2.4.3,
   * `saved-approvals`).
   */
  projectID?: string;
  title?: string;
  /** `location.directory`. */
  directory?: string;
  agent?: string;
  model?: ModelRef;
  cost: number;
  tokens: Tokens;
  /** The outcome of the last turn (`session.execution.*`). */
  outcome?: TurnOutcome;
  archived: boolean;
  metadata: Json;
  time: { created: number; updated: number; busy?: number; idle?: number };
  /**
   * The staged revert (`Session.Info.revert`, `session.revert.staged`; SPEC-CHG-07): until it is
   * cleared or committed. Survives an instance restart (2.4.1–2.4.3, `probes-review` P7). Never
   * set means none.
   */
  revert?: SessionRevert;
  /**
   * The session rules (`Session.Info.permissions`, `session.permissions`; SPEC-PERM-06), as OpenCode
   * sent them, every entry kept (`{action, resource, effect}` in order), read and checked by
   * permissions/editRules.ts. Never set means OpenCode named none (a new session has no key,
   * 2.4.1–2.4.3, `probes-per-change` P3). They hold paths: never logged or dumped.
   */
  permissions?: unknown[];
}

/** One file of a turn diff or of a revert (`FileDiff.Info`, SPEC-CHG-01). */
export interface FileDiff {
  /** Relative to the Git root, not to the session folder (`probes-review` P1, P5). */
  file: string;
  status: 'added' | 'deleted' | 'modified';
  additions: number;
  deletions: number;
  /** A git patch; `""` for a binary file, a header without a hunk for one past the 10 MB cap. */
  patch: string;
}

/**
 * A staged revert (`Session.Revert`): the boundary message, the snapshot before the first stage
 * (none without snapshots) and the patches of the revert itself (`probes-review` P6).
 */
export interface SessionRevert {
  messageID: string;
  partID?: string;
  snapshot?: string;
  files: FileDiff[];
}

/** A revert keeps at most this many files; a turn of a shell call can change 1,000 and more. */
export const MAX_REVERT_FILES = 10_000;

/** A `FileDiff.Info` read leniently; undefined without a `file`. */
export function parseFileDiff(raw: Json): FileDiff | undefined {
  const file = str(raw.file);
  if (file === undefined || file === '') return undefined;
  const status = raw.status === 'added' || raw.status === 'deleted' ? raw.status : 'modified';
  const count = (value: unknown) => {
    const n = num(value);
    return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : 0;
  };
  return {
    file,
    status,
    additions: count(raw.additions),
    deletions: count(raw.deletions),
    patch: str(raw.patch) ?? '',
  };
}

/** A `Session.Revert` read leniently; undefined without a `messageID`. */
export function parseRevert(raw: unknown): SessionRevert | undefined {
  if (!isRecord(raw)) return undefined;
  const messageID = str(raw.messageID);
  if (messageID === undefined) return undefined;
  const revert: SessionRevert = {
    messageID,
    files: records(raw.files)
      .slice(0, MAX_REVERT_FILES)
      .map(parseFileDiff)
      .filter((file): file is FileDiff => file !== undefined),
  };
  const partID = str(raw.partID);
  if (partID !== undefined) revert.partID = partID;
  const snapshot = str(raw.snapshot);
  if (snapshot !== undefined) revert.snapshot = snapshot;
  return revert;
}

/** `streaming` while deltas arrive, `done` once the part ended, `incomplete` if the instance ended first (SPEC-API-09). */
export type PartState = 'streaming' | 'done' | 'incomplete';

export interface TextPart {
  kind: 'text' | 'reasoning';
  /** The index among the parts of the same kind in the message, as in the events. */
  ordinal: number;
  text: string;
  state: PartState;
  /**
   * Deltas may be missing (the part began while the extension was not listening, or the stream
   * dropped in between): `text` is then only what arrived after the gap. The `.ended` event
   * brings the whole text and clears it. Never set means no gap.
   */
  gap?: boolean;
  /**
   * When it started and ended: "Thought for N s" of reasoning (SPEC-CHAT-04), the clock time and
   * duration of every step (SPEC-CHAT-15, FR-CHAT-23). The record's `time.created` and
   * `time.completed`, which are the times of its `.started` and `.ended` events.
   */
  time?: { created?: number; completed?: number };
}

export type ToolStatus = 'streaming' | 'running' | 'completed' | 'error';

export interface ToolPart {
  kind: 'tool';
  /** The tool call ID. Any tool name is stored the same way (SPEC-API-08 AC-2). */
  id: string;
  name: string;
  status: ToolStatus;
  state: PartState;
  /** The input as streamed (a string) until the call is known, then the decoded object. */
  input: unknown;
  /** As for `TextPart`: the streamed `input` may lack its beginning. */
  gap?: boolean;
  /** The result: a list of `{type: "text" | "file", ...}`, as OpenCode sends it. */
  content?: unknown;
  error?: { type: string; message: string };
  metadata?: Json;
  /** When the call began to stream, ran and ended: the duration in its block (SPEC-CHAT-04). */
  time: { created?: number; ran?: number; completed?: number };
}

/**
 * The child session a `subagent` call started (SPEC-SUB-02): `metadata.sessionID` of its first
 * `session.tool.progress` and of its result, which the durable record keeps (2.4.1–2.4.3, contract
 * test `probes-session` "SPEC-SUB-02: ..."). The result text names it too, but is not parsed.
 */
export function subagentChild(part: ToolPart): string | undefined {
  return part.name === 'subagent' && part.metadata ? str(part.metadata.sessionID) : undefined;
}

/** A part type the store does not know (SPEC-API-08): shown by the generic block. */
export interface UnknownPart {
  kind: 'unknown';
  type: string;
  raw: unknown;
}

export type Part = TextPart | ToolPart | UnknownPart;

export interface AssistantMessage {
  kind: 'assistant';
  id: string;
  agent?: string;
  model?: ModelRef;
  parts: Part[];
  time: { created: number; firstToken?: number; streamed?: number; completed?: number };
  finish?: string;
  tokens?: Tokens;
  cost?: number;
  /**
   * Files changed by the step (`step.ended.files`, or `snapshot.files` of the durable record),
   * relative to the Git root.
   */
  files?: string[];
  /**
   * Whether the step has a snapshot (`step.ended.snapshot`, `snapshot` of the record): false in a
   * folder without Git or with `snapshots: false`, where no diff and no revert work (F4,
   * `probes-review` P5). Never set means not known (the step has not ended).
   */
  snapshot?: boolean;
  error?: { type: string; message: string };
  /**
   * The step failed with a context overflow (OS-3, SPEC-CHAT-16): `provider.invalid-request` after
   * a failed compaction in the same execution. Never set means it did not.
   */
  overflow?: true;
  /** The step ended (`session.step.ended` or `.failed`), or the durable record is completed. */
  complete: boolean;
  /** The instance ended before this message was saved: shows the "Incomplete" note (SPEC-API-09). */
  incomplete: boolean;
  /**
   * Set together with `incomplete`, and stays when the note ends with the next message: this
   * answer will never complete, so it does not stream again. Never set means it did not end so.
   */
  ended?: true;
}

/**
 * A file a user message carries by its URI (F11, SPEC-CHAT-09): what OpenCode stored as
 * `source.uri`, with the name and type it found. The content OpenCode stored with it is not kept.
 */
export interface UserFile {
  uri: string;
  name?: string;
  mime?: string;
}

export interface UserMessage {
  kind: 'user';
  id: string;
  text: string;
  time: { created: number };
  /**
   * The files sent by URI and the agents named (F11): Retry sends them again (SPEC-CHAT-16). At most
   * `MAX_MESSAGE_ATTACHMENTS` each; none, not an empty list, when it has none.
   */
  files?: UserFile[];
  agents?: string[];
}

/** A user message keeps at most this many files and agents (`MAX_CONTEXT_ITEMS` of a send). */
export const MAX_MESSAGE_ATTACHMENTS = 100;

/** A file URI, name or type, or an agent name, longer than this is not kept. */
const MAX_ATTACHMENT_FIELD = 4096;

const field = (value: unknown): string | undefined => {
  const text = str(value);
  return text !== undefined && text !== '' && text.length <= MAX_ATTACHMENT_FIELD
    ? text
    : undefined;
};

/**
 * The files (by URI) and agents of a user message or its inbox item (`files`, `agents` of
 * OpenCode's user payload): an inline file, a file without a URI and an agent without a name are
 * left out, the rest kept up to `MAX_MESSAGE_ATTACHMENTS` each.
 */
export function attachmentsOf(raw: Json): { files?: UserFile[]; agents?: string[] } {
  const files: UserFile[] = [];
  for (const file of Array.isArray(raw.files) ? (raw.files as unknown[]) : []) {
    if (files.length >= MAX_MESSAGE_ATTACHMENTS) break;
    if (!isRecord(file) || !isRecord(file.source) || file.source.type !== 'uri') continue;
    const uri = field(file.source.uri);
    if (uri === undefined) continue;
    const kept: UserFile = { uri };
    const name = field(file.name);
    if (name !== undefined) kept.name = name;
    const mime = field(file.mime);
    if (mime !== undefined) kept.mime = mime;
    files.push(kept);
  }
  const agents: string[] = [];
  for (const agent of Array.isArray(raw.agents) ? (raw.agents as unknown[]) : []) {
    if (agents.length >= MAX_MESSAGE_ATTACHMENTS) break;
    const name = isRecord(agent) ? field(agent.name) : undefined;
    if (name !== undefined) agents.push(name);
  }
  return {
    ...(files.length > 0 ? { files } : {}),
    ...(agents.length > 0 ? { agents } : {}),
  };
}

/** Any other durable message (the end-of-turn marker, compaction, shell, ...): kept as received. */
export interface OtherMessage {
  kind: 'other';
  id: string;
  type: string;
  time: { created: number };
  raw: Json;
}

export type Message = AssistantMessage | UserMessage | OtherMessage;

/**
 * The ID of the notice of an instructions update that the store made from the event: the event
 * names no message ID. A reload of the history replaces it with the durable message (`msg_…`).
 */
export const LIVE_NOTICE_PREFIX = 'instructions-update-';

/**
 * An update of the client instructions (SPEC-CFG-04, F3 of #19; 2.4.1–2.4.3, `probes-instructions`
 * P2): a durable message `{type: "system", description: "Instructions updated: …", metadata:
 * {notice: "instructions", …}}`, whose `text` is what the model got. The chat shows it as one quiet
 * line, never its text.
 */
export function isInstructionsNotice(message: Message): boolean {
  if (message.kind !== 'other' || message.type !== 'system') return false;
  const { metadata } = message.raw;
  return isRecord(metadata) && metadata.notice === 'instructions';
}

/** The notice of `session.instructions.updated` with a `text`, live; without the text. */
export function instructionsNotice(id: string, created: number): OtherMessage {
  return {
    kind: 'other',
    id,
    type: 'system',
    time: { created },
    raw: { id, type: 'system', metadata: { notice: 'instructions' }, time: { created } },
  };
}

/**
 * How a subagent ended, as a result's `metadata.state` says: it finished (`completed`), failed
 * (`error`) or was stopped (`cancelled`); 2.4.1–2.4.3, contract test `probes-subagents-results`.
 */
export type SubagentResultState = 'completed' | 'error' | 'cancelled';

/** What a subagent's result (SPEC-SUB-02, issue 300) says besides its text: whose it is, and how it ended. */
export interface SubagentResult {
  /** The ID of the durable `synthetic` message (the inbox item that became it). */
  id: string;
  /** The child session it answers for: `metadata.childID`, never read from the text. */
  childID: string;
  state: SubagentResultState;
  /** The whole text of the message: the wrapper `<background-result ...>` round the answer. */
  text: string;
  /** The call's `description`, as the wrapper's attribute of the same name has it. */
  description?: string;
}

const RESULTS = new WeakMap<Message, SubagentResult | undefined>();

/**
 * The subagent result a durable message is: a `synthetic` message whose `metadata` says
 * `source: "subagent"`, names a `childID` and has a `state` of `completed`, `error` or `cancelled`
 * (probe P3 of #297). Undefined for any other message, and for one that lacks any of that: the
 * result is matched to its child by `metadata.childID` only, the text is never parsed for an ID.
 * A delivered message never changes, so what is read from it is kept per message object.
 */
export function subagentResultOf(message: Message): SubagentResult | undefined {
  if (message.kind !== 'other') return undefined;
  if (RESULTS.has(message)) return RESULTS.get(message);
  const result = readResult(message);
  RESULTS.set(message, result);
  return result;
}

function readResult(message: Message): SubagentResult | undefined {
  if (message.kind !== 'other' || message.type !== 'synthetic') return undefined;
  const { metadata } = message.raw;
  if (!isRecord(metadata) || metadata.source !== 'subagent') return undefined;
  const childID = str(metadata.childID);
  const { state } = metadata;
  if (childID === undefined || childID === '') return undefined;
  if (state !== 'completed' && state !== 'error' && state !== 'cancelled') return undefined;
  const result: SubagentResult = {
    id: message.id,
    childID,
    state,
    text: str(message.raw.text) ?? '',
  };
  const description = str(message.raw.description);
  if (description !== undefined) result.description = description;
  return result;
}

/**
 * What a compaction that ended well left of the context (#192, SPEC-CHAT-14): the tokens of its
 * summary (`tokens.output` of OpenCode's compaction record, 0 when it reports none), and when it
 * happened (ms), to tell it from the answer steps before and after it.
 */
export interface CompactedContext {
  at: number;
  used: number;
  model?: ModelRef;
}

/**
 * A compaction record of the history (`type: "compaction"`, `status: "completed"`, 2.4.1-2.4.3) as
 * what it left of the context; undefined for any other message, and for a compaction that runs or
 * failed (the context is as it was).
 */
export function compactedOf(message: Message): CompactedContext | undefined {
  if (message.kind !== 'other' || message.type !== 'compaction') return undefined;
  if (message.raw.status !== 'completed') return undefined;
  const context: CompactedContext = {
    at: message.time.created,
    used: tokensOf(message.raw.tokens)?.output ?? 0,
  };
  const model = modelOf(message.raw.model);
  if (model) context.model = model;
  return context;
}

export type Delivery = 'steer' | 'queue';

export interface InboxItem {
  id: string;
  sessionID: string;
  type: string;
  delivery: Delivery;
  /** The text of a user message. */
  text?: string;
  /**
   * How many files, subagents and skills a user message carries (`payload.files`, `payload.agents` and `payload.skills`, and every item of any other array of the payload,
   * SPEC-CHAT-05 probe P3), of any kind (a `file:` URI, an `http` one, inline data): never set means
   * none. The queue shows this count; Edit gives back `files` and `agents` as chips only when they
   * are all of it (`restorableAttachments`, #194), and refuses the message otherwise.
   */
  attachments?: number;
  /**
   * The files (by URI) and agents of a user message (F11), at most `MAX_MESSAGE_ATTACHMENTS` each:
   * they go with the user message once it is delivered, for Retry. `attachments` counts them all,
   * also those left out here (inline files, skills, past the cap).
   */
  files?: UserFile[];
  agents?: string[];
  /**
   * The `description` and `metadata` of a `synthetic` item (a subagent's result carries
   * `{source, childID, agent, state}`, SPEC-SUB-02, issue 300): they go with the message it becomes.
   * Only a `synthetic` item has them.
   */
  description?: string;
  metadata?: Json;
}

export interface PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  /**
   * The patterns an `always` reply saves as project approvals (SPEC-PERM-02): `*` for read and
   * edit requests, the command prefix plus ` *` per shell command (2.4.1–2.4.3). Empty if none.
   */
  save: string[];
  message?: string;
  /** `source.messageID` and `source.id` of the tool call that asked. */
  source?: { messageID: string; toolID: string };
  raw: Json;
}

/**
 * How a permission request stopped being pending: the reply of `permission.replied`, or
 * `withdrawn` when a resync or a Stop found it gone without one (SPEC-PERM-08).
 */
export type PermissionSettlement = 'once' | 'always' | 'reject' | 'withdrawn';

/** A permission request that is no longer pending, and how it went. */
export interface SettledPermission {
  request: PermissionRequest;
  how: PermissionSettlement;
}

/**
 * The note a tool call keeps in the history when its permission request went without an answer
 * from this window (SPEC-PERM-08): answered in another client, withdrawn, or allowed by a saved
 * approval (the cascade of an `always`); or when this window approved it by itself because the
 * session runs unattended (SPEC-PERM-04), or because a session grant covers it (SPEC-PERM-02,
 * "Allow for this session").
 */
export type PermissionNote =
  | 'answered-elsewhere'
  | 'withdrawn'
  | 'saved-approval'
  | 'unattended'
  | 'session-grant'
  // A held edit (review mode "per change", #358): waiting for the user's review on its card, then
  // accepted or rejected there; or rejected by this window as its agent's rules deny it (#357).
  | 'review-waiting'
  | 'accepted'
  | 'rejected'
  | 'rejected-by-rules';

export interface FormRequest {
  id: string;
  sessionID: string;
  title: string;
  metadata?: Json;
  /** The fields as OpenCode sent them; the chat editor reads them leniently (chat/forms.ts). */
  fields: unknown[];
  /**
   * The `question` call that asked (`metadata.tool`: its `messageID` and `id`, SPEC-PERM-05): its
   * row in the history waits while the form is pending. Other forms (MCP elicitation) have none.
   */
  source?: { messageID: string; toolID: string };
  raw: Json;
}

/**
 * How a form stopped being pending (SPEC-PERM-08): answered (`form.replied`), dismissed
 * (`form.cancelled`, also by a Stop), or `withdrawn` when a resync found it gone without either.
 */
export type FormSettlement = 'replied' | 'cancelled' | 'withdrawn';

/** A form that is no longer pending, and how it went. */
export interface SettledForm {
  form: FormRequest;
  how: FormSettlement;
}

export const tokensOf = (value: unknown): Tokens | undefined => {
  if (!isRecord(value)) return undefined;
  const cache = isRecord(value.cache) ? value.cache : {};
  return {
    input: num(value.input) ?? 0,
    output: num(value.output) ?? 0,
    reasoning: num(value.reasoning) ?? 0,
    cache: { read: num(cache.read) ?? 0, write: num(cache.write) ?? 0 },
  };
};

export const modelOf = (value: unknown): ModelRef | undefined => {
  if (!isRecord(value) || str(value.id) === undefined) return undefined;
  const ref: ModelRef = { id: str(value.id) ?? '', providerID: str(value.providerID) ?? '' };
  const variant = str(value.variant);
  if (variant !== undefined && variant !== '') ref.variant = variant;
  return ref;
};

export function errorOf(value: unknown): { type: string; message: string } | undefined {
  if (!isRecord(value)) return undefined;
  return { type: str(value.type) ?? 'unknown', message: str(value.message) ?? '' };
}

export const outcomeOf = (value: unknown): TurnOutcome | undefined =>
  value === 'succeeded' || value === 'failed' || value === 'interrupted' ? value : undefined;

/** A session record from `Session.Info` (`GET /api/session`); undefined without an ID. */
export function parseSession(raw: Json): SessionRecord | undefined {
  const id = str(raw.id);
  if (id === undefined) return undefined;
  const time = isRecord(raw.time) ? raw.time : {};
  const created = num(time.created) ?? 0;
  const record: SessionRecord = {
    id,
    cost: num(raw.cost) ?? 0,
    tokens: tokensOf(raw.tokens) ?? structuredClone(NO_TOKENS),
    archived: num(time.archived) !== undefined,
    metadata: isRecord(raw.metadata) ? raw.metadata : {},
    time: { created, updated: num(time.updated) ?? created },
  };
  const parentID = str(raw.parentID);
  if (parentID !== undefined) record.parentID = parentID;
  const projectID = str(raw.projectID);
  if (projectID !== undefined) record.projectID = projectID;
  const title = str(raw.title);
  if (title !== undefined) record.title = title;
  const directory = isRecord(raw.location) ? str(raw.location.directory) : undefined;
  if (directory !== undefined) record.directory = directory;
  const agent = str(raw.agent);
  if (agent !== undefined) record.agent = agent;
  const model = modelOf(raw.model);
  if (model) record.model = model;
  const outcome = outcomeOf(raw.outcome);
  if (outcome) record.outcome = outcome;
  const busy = num(time.busy);
  if (busy !== undefined) record.time.busy = busy;
  const idle = num(time.idle);
  if (idle !== undefined) record.time.idle = idle;
  const revert = parseRevert(raw.revert);
  if (revert) record.revert = revert;
  if (Array.isArray(raw.permissions)) record.permissions = [...(raw.permissions as unknown[])];
  return record;
}

/** A durable message from `GET /api/session/{sessionID}/message`; undefined without an ID. */
export function parseMessage(raw: Json): Message | undefined {
  const id = str(raw.id);
  if (id === undefined) return undefined;
  const time = isRecord(raw.time) ? raw.time : {};
  const created = num(time.created) ?? 0;
  switch (str(raw.type)) {
    case 'user':
      return {
        kind: 'user',
        id,
        text: str(raw.text) ?? '',
        time: { created },
        ...attachmentsOf(raw),
      };
    case 'assistant':
      return parseAssistant(id, raw, time);
    default:
      return { kind: 'other', id, type: str(raw.type) ?? 'unknown', time: { created }, raw };
  }
}

function parseAssistant(id: string, raw: Json, time: Json): AssistantMessage {
  const message: AssistantMessage = {
    kind: 'assistant',
    id,
    parts: [],
    time: { created: num(time.created) ?? 0 },
    complete: num(time.completed) !== undefined,
    incomplete: false,
  };
  for (const key of ['firstToken', 'streamed', 'completed'] as const) {
    const value = num(time[key]);
    if (value !== undefined) message.time[key] = value;
  }
  const agent = str(raw.agent);
  if (agent !== undefined) message.agent = agent;
  const model = modelOf(raw.model);
  if (model) message.model = model;
  const finish = str(raw.finish);
  if (finish !== undefined) message.finish = finish;
  const tokens = tokensOf(raw.tokens);
  if (tokens) message.tokens = tokens;
  const cost = num(raw.cost);
  if (cost !== undefined) message.cost = cost;
  const error = errorOf(raw.error);
  if (error) message.error = error;
  // The files of the step and whether it has a snapshot, as `step.ended` says (SPEC-CHG-01, F4).
  if (isRecord(raw.snapshot)) {
    message.snapshot = true;
    if (Array.isArray(raw.snapshot.files)) message.files = stringList(raw.snapshot.files);
  } else if (message.complete) {
    message.snapshot = false;
  }
  const ordinals = { text: 0, reasoning: 0 };
  const content = records(raw.content);
  content.forEach((part, index) => {
    const type = str(part.type);
    if (type === 'text' || type === 'reasoning') {
      // In a message that is not complete, the last text part and a reasoning part without an
      // end time may still be streaming.
      const last = content.slice(index + 1).every((later) => later.type === 'tool');
      const ended = isRecord(part.time) && num(part.time.completed) !== undefined;
      const open = !message.complete && (type === 'text' ? last : !ended);
      const parsed: TextPart = {
        kind: type,
        ordinal: ordinals[type]++,
        text: str(part.text) ?? '',
        state: open ? 'streaming' : 'done',
      };
      if (isRecord(part.time)) {
        const time: NonNullable<TextPart['time']> = {};
        for (const key of ['created', 'completed'] as const) {
          const value = num(part.time[key]);
          if (value !== undefined) time[key] = value;
        }
        if (Object.keys(time).length > 0) parsed.time = time;
      }
      message.parts.push(parsed);
    } else if (type === 'tool' && str(part.id) !== undefined) {
      message.parts.push(parseTool(part, message.complete));
    } else {
      message.parts.push({ kind: 'unknown', type: type ?? 'unknown', raw: part });
    }
  });
  return message;
}

function parseTool(raw: Json, complete: boolean): ToolPart {
  const state = isRecord(raw.state) ? raw.state : {};
  const status = str(state.status);
  const known: ToolStatus =
    status === 'running' || status === 'completed' || status === 'error' ? status : 'streaming';
  const part: ToolPart = {
    kind: 'tool',
    id: str(raw.id) ?? '',
    name: str(raw.name) ?? 'unknown',
    status: known,
    state: !complete && (known === 'streaming' || known === 'running') ? 'streaming' : 'done',
    input: state.input,
    time: {},
  };
  if (state.content !== undefined) part.content = state.content;
  const error = errorOf(state.error);
  if (error) part.error = error;
  if (isRecord(state.metadata)) part.metadata = state.metadata;
  const time = isRecord(raw.time) ? raw.time : {};
  for (const key of ['created', 'ran', 'completed'] as const) {
    const value = num(time[key]);
    if (value !== undefined) part.time[key] = value;
  }
  return part;
}

export function parseInboxItem(sessionID: string, id: string, item: Json): InboxItem {
  const payload = isRecord(item.payload) ? item.payload : {};
  const parsed: InboxItem = {
    id,
    sessionID,
    type: str(item.type) ?? 'unknown',
    delivery: item.delivery === 'queue' ? 'queue' : 'steer',
  };
  const text = str(payload.text);
  if (text !== undefined) parsed.text = text;
  // Every file, subagent and skill counts, whatever its source: only the number is kept. So does
  // every item of any other array the payload may get (a future attachment kind): Edit then refuses
  // the message instead of losing what it cannot give back. `text` and `metadata` are no attachments.
  let attachments = 0;
  for (const [key, value] of Object.entries(payload)) {
    if (key !== 'text' && key !== 'metadata' && Array.isArray(value)) attachments += value.length;
  }
  if (attachments > 0) parsed.attachments = attachments;
  if (parsed.type === 'synthetic') {
    const description = str(payload.description);
    if (description !== undefined) parsed.description = description;
    if (isRecord(payload.metadata)) parsed.metadata = payload.metadata;
  }
  // The files and agents themselves are kept too (F11), for the user message once it is delivered.
  return { ...parsed, ...attachmentsOf(payload) };
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

export function parsePermission(raw: Json): PermissionRequest | undefined {
  const id = str(raw.id);
  const sessionID = str(raw.sessionID);
  if (id === undefined || sessionID === undefined) return undefined;
  const request: PermissionRequest = {
    id,
    sessionID,
    action: str(raw.action) ?? '',
    resources: stringList(raw.resources),
    save: stringList(raw.save),
    raw,
  };
  const message = str(raw.message);
  if (message !== undefined) request.message = message;
  if (isRecord(raw.source) && str(raw.source.messageID) !== undefined) {
    request.source = {
      messageID: str(raw.source.messageID) ?? '',
      toolID: str(raw.source.id) ?? '',
    };
  }
  return request;
}

export function parseForm(raw: Json): FormRequest | undefined {
  const id = str(raw.id);
  const sessionID = str(raw.sessionID);
  if (id === undefined || sessionID === undefined) return undefined;
  const form: FormRequest = {
    id,
    sessionID,
    title: str(raw.title) ?? '',
    fields: Array.isArray(raw.fields) ? (raw.fields as unknown[]) : [],
    raw,
  };
  if (isRecord(raw.metadata)) {
    form.metadata = raw.metadata;
    const tool = raw.metadata.tool;
    if (isRecord(tool) && str(tool.messageID) !== undefined && str(tool.id) !== undefined) {
      form.source = { messageID: str(tool.messageID) ?? '', toolID: str(tool.id) ?? '' };
    }
  }
  return form;
}

/** The error type of OpenCode 2.4.x for a request the provider refused as invalid. */
export const INVALID_REQUEST = 'provider.invalid-request';

/**
 * Marks the steps of a durable history that failed with a context overflow (OS-3, SPEC-CHAT-16):
 * `provider.invalid-request` in an execution that has a failed compaction (a `compaction` record
 * with an `error`). An execution ends at its `idle` record; a user message starts a new one. The
 * failed step's record is older than the compaction record, although the events come the other
 * way round, so the whole execution counts (2.4.1–2.4.3, contract test `chat` "OS-3: ...").
 * Messages oldest first; changed in place.
 */
export function markOverflow(messages: readonly Message[]): void {
  let execution: AssistantMessage[] = [];
  let compactionFailed = false;
  const end = () => {
    if (compactionFailed) {
      for (const step of execution) if (step.error?.type === INVALID_REQUEST) step.overflow = true;
    }
    execution = [];
    compactionFailed = false;
  };
  for (const message of messages) {
    if (message.kind === 'user') end();
    else if (message.kind === 'assistant') execution.push(message);
    else if (message.type === 'compaction' && isRecord(message.raw.error)) compactionFailed = true;
    else if (message.type === 'idle') end();
  }
  end();
}

/** A retry OpenCode scheduled (`session.retry.scheduled`, SPEC-CHAT-16). */
export interface RetryInfo {
  /** The number of the attempt that comes next. */
  attempt: number;
  /** When it starts (epoch ms): `at` of the event, else now plus `retryAfterMs`. */
  at: number;
}

/** The key of a model in `modelLimits`: its provider and its ID. */
export const modelKey = (model: ModelRef): string => JSON.stringify([model.providerID, model.id]);

/**
 * The context limits of the models `GET /api/model` lists (`limit.context`, SPEC-CHAT-14), by
 * `modelKey`. A model without a positive whole limit has none: its context fill is unknown.
 */
export function modelLimits(models: readonly Json[]): Map<string, number> {
  const limits = new Map<string, number>();
  for (const model of models) {
    const id = str(model.id);
    const limit = isRecord(model.limit) ? num(model.limit.context) : undefined;
    if (id === undefined || limit === undefined || !Number.isSafeInteger(limit) || limit <= 0) {
      continue;
    }
    limits.set(modelKey({ id, providerID: str(model.providerID) ?? '' }), limit);
  }
  return limits;
}

/**
 * One turn of a history (SPEC-CHG-01): the work on the first user message after the session was
 * idle, with the prompts steered into it and the steps until the next `idle` record. A synthetic
 * message on an idle session (a subagent's result) starts a turn too, which no diff names
 * (`synthetic`, `probes-review` P4); a user message after it starts a turn of its own.
 */
export interface HistoryTurn {
  /** The ID of the user message that started it (the synthetic one's for a synthetic turn). */
  id: string;
  synthetic?: true;
  /** When it started: the time of that message. */
  at: number;
  /** The IDs of its user and assistant messages, in order. */
  messages: string[];
  /** The changed paths its steps name (`snapshot.files`, `step.ended.files`), each once. */
  files: string[];
  /** It reached its `idle` record. */
  ended: boolean;
}

/**
 * The turns of a history, oldest first (messages oldest first). Messages before the first turn
 * belong to none. `starts`: the messages known to start a turn (the review index, `reviewTurns`):
 * the messages reduced from events have no `idle` record, so without them two turns sent since
 * the history was read would be one.
 */
export function turnsOf(
  messages: readonly Message[],
  starts: ReadonlySet<string> = new Set(),
): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  const seen = new Map<HistoryTurn, Set<string>>();
  let current: HistoryTurn | undefined;
  const start = (message: Message, synthetic: boolean): HistoryTurn => {
    const turn: HistoryTurn = {
      id: message.id,
      at: message.time.created,
      messages: [],
      files: [],
      ended: false,
    };
    if (synthetic) turn.synthetic = true;
    turns.push(turn);
    seen.set(turn, new Set());
    return turn;
  };
  for (const message of messages) {
    if (message.kind === 'user') {
      if (current && !current.synthetic && starts.has(message.id)) current.ended = true;
      if (!current || current.synthetic || starts.has(message.id)) current = start(message, false);
      current.messages.push(message.id);
    } else if (message.kind === 'assistant') {
      if (!current) continue;
      current.messages.push(message.id);
      const files = seen.get(current) ?? new Set<string>();
      for (const file of message.files ?? []) {
        if (files.has(file)) continue;
        files.add(file);
        current.files.push(file);
      }
    } else if (message.type === 'synthetic') {
      if (current && starts.has(message.id)) current.ended = true;
      if (!current || starts.has(message.id)) current = start(message, true);
    } else if (message.type === 'idle' && current) {
      current.ended = true;
      current = undefined;
    }
  }
  return turns;
}
