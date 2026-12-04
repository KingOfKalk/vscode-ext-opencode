// "OpenCode Dev: Dump Store" (SPEC-DIST-06, SPEC-PLAT-04): what the session store holds, as far as
// it names no content. An allowlist: every field below is written out by name, one by one; a field
// the store gets later is not in the dump until someone adds it here, and
// tests/unit/dev-store-dump.test.ts fails then. IDs, statuses, counts and types only. Never a
// prompt, an answer or form text, a tool's input, output or target, a title, a path, a file name or
// an error message. Nothing is copied by spreading, cloning or serializing a store object, and no
// list is walked recursively, so a deep tree of child sessions cannot overflow the stack.
import type { Message, Part, PartState, ToolStatus } from '../store/model';
import type { DisplayStatus } from '../store/status';
import type { Flag } from '../store/state';
import type { SessionStore } from '../store/store';
import { count, oneOf, safeId } from './safe';

/** In the dump only: scripts/check-vsix.mjs looks for it in a release. */
export const DUMP_MARKER = 'oc-dev-store-dump';

/** What the dump reads of the store. */
export type StoreReader = Pick<
  SessionStore,
  | 'sessions'
  | 'serverStatus'
  | 'displayStatus'
  | 'messages'
  | 'inbox'
  | 'permissions'
  | 'forms'
  | 'hasFlag'
  | 'isOpen'
  | 'olderCursor'
  | 'retryOf'
>;

/**
 * The limits keep the dump small; what they leave out is counted. `messages` and `parts` are per
 * session and per message; `totalMessages` and `totalParts` are budgets for the whole dump, spent
 * in the order of the sessions (the newest messages of a session first), so that 500 sessions of
 * 200 messages of 50 parts cannot make millions of entries.
 */
export const LIMITS = {
  sessions: 500,
  messages: 200,
  parts: 50,
  inbox: 50,
  requests: 200,
  totalMessages: 5000,
  totalParts: 10_000,
} as const;

/** What is left of the budgets of the whole dump. */
interface Budget {
  messages: number;
  parts: number;
}

const SERVER_STATUSES = ['idle', 'busy', 'retry'] as const;
const DISPLAY_STATUSES = [
  'waiting-permission',
  'waiting-answer',
  'waiting-review',
  'working',
  'error',
  'cancelled',
  'interrupted',
  'done',
  'idle',
] as const satisfies readonly DisplayStatus[];
const OUTCOMES = ['succeeded', 'failed', 'interrupted'] as const;
const FLAGS = ['unseen', 'interrupted', 'unattended', 'review'] as const satisfies readonly Flag[];
const PART_STATES = ['streaming', 'done', 'incomplete'] as const satisfies readonly PartState[];
const TOOL_STATUSES = [
  'streaming',
  'running',
  'completed',
  'error',
] as const satisfies readonly ToolStatus[];
const DELIVERIES = ['steer', 'queue'] as const;

export interface PartDump {
  kind: 'text' | 'reasoning' | 'tool' | 'unknown';
  state?: PartState | 'other';
  /** A tool call: the tool's name (a type, not its input), its call ID and its status. */
  tool?: string;
  callID?: string;
  toolStatus?: ToolStatus | 'other';
  /** An unknown part: its type. */
  type?: string;
}

export interface MessageDump {
  id: string;
  kind: 'user' | 'assistant' | 'other';
  /** Another message: its type (`idle`, `compaction`, ...). */
  type?: string;
  /** An assistant message. */
  complete?: boolean;
  incomplete?: boolean;
  errorType?: string;
  partCount?: number;
  partsOmitted?: number;
  parts?: PartDump[];
}

export interface InboxDump {
  id: string;
  type: string;
  delivery: 'steer' | 'queue' | 'other';
}

export interface SessionDump {
  id: string;
  parentID?: string;
  archived: boolean;
  serverStatus: string;
  displayStatus: string;
  outcome?: string;
  flags: string[];
  open: boolean;
  hasOlderHistory: boolean;
  retryAttempt?: number;
  permissionCount: number;
  formCount: number;
  inboxCount: number;
  inbox: InboxDump[];
  messageCount: number;
  messagesOmitted?: number;
  messages: MessageDump[];
}

export interface RequestDump {
  id: string;
  sessionID: string;
  /** A permission request: what it asks to do (`edit`, `bash`), not what it concerns. */
  action?: string;
  resourceCount?: number;
  saveCount?: number;
  /** A form: how many fields it has. */
  fieldCount?: number;
}

export interface StoreDump {
  source: typeof DUMP_MARKER;
  /** Raised when a field is added or changed. */
  schema: 1;
  counts: { sessions: number; permissions: number; forms: number };
  sessionsOmitted?: number;
  sessions: SessionDump[];
  permissions: RequestDump[];
  forms: RequestDump[];
}

function partDump(part: Part): PartDump {
  switch (part.kind) {
    case 'text':
    case 'reasoning':
      return { kind: part.kind, state: oneOf(part.state, PART_STATES) };
    case 'tool':
      return {
        kind: 'tool',
        state: oneOf(part.state, PART_STATES),
        tool: safeId(part.name),
        callID: safeId(part.id),
        toolStatus: oneOf(part.status, TOOL_STATUSES),
      };
    case 'unknown':
      return { kind: 'unknown', type: safeId(part.type) };
  }
}

function messageDump(message: Message, budget: Budget): MessageDump {
  switch (message.kind) {
    case 'user':
      return { id: safeId(message.id), kind: 'user' };
    case 'other':
      return { id: safeId(message.id), kind: 'other', type: safeId(message.type) };
    case 'assistant': {
      const listed = Math.min(LIMITS.parts, budget.parts, message.parts.length);
      budget.parts -= listed;
      const dump: MessageDump = {
        id: safeId(message.id),
        kind: 'assistant',
        complete: message.complete,
        incomplete: message.incomplete,
        partCount: count(message.parts.length),
        parts: message.parts.slice(0, listed).map(partDump),
      };
      if (message.error) dump.errorType = safeId(message.error.type);
      if (message.parts.length > listed) dump.partsOmitted = count(message.parts.length - listed);
      return dump;
    }
  }
}

/** The dump of the store; plain data, ready for `JSON.stringify`. */
export function dumpStore(store: StoreReader): StoreDump {
  const all = store.sessions();
  const permissions = store.permissions();
  const forms = store.forms();
  const budget: Budget = { messages: LIMITS.totalMessages, parts: LIMITS.totalParts };
  const dump: StoreDump = {
    source: DUMP_MARKER,
    schema: 1,
    counts: {
      sessions: count(all.length),
      permissions: count(permissions.length),
      forms: count(forms.length),
    },
    sessions: all.slice(0, LIMITS.sessions).map((session) => {
      const messages = store.messages(session.id);
      const inbox = store.inbox(session.id);
      const retry = store.retryOf(session.id);
      // The newest messages of the session, as many as the budget of the dump still allows.
      const newest = messages.slice(
        messages.length - Math.min(LIMITS.messages, budget.messages, messages.length),
      );
      budget.messages -= newest.length;
      const entry: SessionDump = {
        id: safeId(session.id),
        archived: session.archived,
        serverStatus: oneOf(store.serverStatus(session.id), SERVER_STATUSES),
        displayStatus: oneOf(store.displayStatus(session.id), DISPLAY_STATUSES),
        flags: FLAGS.filter((flag) => store.hasFlag(session.id, flag)),
        open: store.isOpen(session.id),
        hasOlderHistory: store.olderCursor(session.id) !== undefined,
        permissionCount: count(store.permissions(session.id).length),
        formCount: count(store.forms(session.id).length),
        inboxCount: count(inbox.length),
        inbox: inbox.slice(0, LIMITS.inbox).map((item) => ({
          id: safeId(item.id),
          type: safeId(item.type),
          delivery: oneOf(item.delivery, DELIVERIES),
        })),
        messageCount: count(messages.length),
        messages: newest.map((message) => messageDump(message, budget)),
      };
      if (session.parentID !== undefined) entry.parentID = safeId(session.parentID);
      if (session.outcome !== undefined) entry.outcome = oneOf(session.outcome, OUTCOMES);
      if (retry) entry.retryAttempt = count(retry.attempt);
      if (messages.length > newest.length) {
        entry.messagesOmitted = count(messages.length - newest.length);
      }
      return entry;
    }),
    permissions: permissions.slice(0, LIMITS.requests).map((request) => ({
      id: safeId(request.id),
      sessionID: safeId(request.sessionID),
      action: safeId(request.action),
      resourceCount: count(request.resources.length),
      saveCount: count(request.save.length),
    })),
    forms: forms.slice(0, LIMITS.requests).map((form) => ({
      id: safeId(form.id),
      sessionID: safeId(form.sessionID),
      fieldCount: count(form.fields.length),
    })),
  };
  if (all.length > LIMITS.sessions) dump.sessionsOmitted = count(all.length - LIMITS.sessions);
  return dump;
}
