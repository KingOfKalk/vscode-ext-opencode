// The event reducers of the session store (SPEC-API-03, SPEC-API-08): one function per event type
// of the v0.2.0 rows. Each reads only the fields it needs, with defaults for the optional ones; a
// missing required field drops that one event (the caller logs a warning), and the stream goes on.
// The event shapes are those of OpenCode 2.4.1–2.4.3 as recorded by the contract tests.
import type { ApiEvent } from '../api/events';
import { isRecord, type Json, num, str } from '../api/json';
import {
  type CompactedContext,
  errorOf,
  INVALID_REQUEST,
  type InboxItem,
  instructionsNotice,
  LIVE_NOTICE_PREFIX,
  type Message,
  modelOf,
  NO_TOKENS,
  parseForm,
  parseInboxItem,
  parsePermission,
  parseRevert,
  type PermissionRequest,
  type SessionRecord,
  subagentChild,
  subagentResultOf,
  tokensOf,
  type TurnOutcome,
} from './model';
import { overlapKey, type StoreState } from './state';

/** `unknown`: a type nobody maps (SPEC-API-08 AC-1); `deferred`: mapped by a later sub-issue. */
export type Outcome = 'applied' | 'deferred' | 'unknown' | 'dropped';

/** An event that lacks a field its reducer needs. */
export class DroppedEvent extends Error {
  constructor(
    readonly eventType: string,
    readonly field: string,
  ) {
    super(`${eventType}: missing ${field}`);
  }
}

interface Context {
  state: StoreState;
  event: ApiEvent;
  data: Json;
  /** When the event happened (its `created`), else now. */
  now: number;
}

type Reducer = (context: Context) => void;

/** Types in SPEC-API-03 or the catalog events of overview §4 that later sub-issues reduce. */
const DEFERRED = new Set(['server.connected', 'session.compaction.delta']);

function need<T>({ event }: Context, name: string, value: T | undefined): T {
  if (value === undefined) throw new DroppedEvent(event.type, name);
  return value;
}

/** The ID of the session an event is about; always required. */
const sessionIDOf = (context: Context): string =>
  need(context, 'sessionID', str(context.data.sessionID));

/** A reducer for events of a session the store knows; others are ignored (see `known`). */
function ofSession(
  apply: (context: Context, session: SessionRecord, sessionID: string) => void,
): Reducer {
  return (context) => {
    const sessionID = sessionIDOf(context);
    const session = context.state.sessions.get(sessionID);
    if (session) apply(context, session, sessionID);
  };
}

function touchSession(context: Context, session: SessionRecord): void {
  session.time.updated = context.now;
  context.state.touch('sessions', session.id);
}

function createSession(context: Context): void {
  const { state, data, now } = context;
  const id = sessionIDOf(context);
  // A replayed event (resync) must not overwrite the richer record of the snapshot.
  if (state.sessions.has(id)) return;
  const record: SessionRecord = {
    id,
    cost: 0,
    tokens: structuredClone(NO_TOKENS),
    archived: false,
    metadata: isRecord(data.metadata) ? data.metadata : {},
    time: { created: now, updated: now },
  };
  const parentID = str(data.parentID);
  if (parentID !== undefined && context.event.type === 'session.created')
    record.parentID = parentID;
  const projectID = str(data.projectID);
  if (projectID !== undefined) record.projectID = projectID;
  const title = str(data.title);
  if (title !== undefined) record.title = title;
  const directory = isRecord(data.location) ? str(data.location.directory) : undefined;
  if (directory !== undefined) record.directory = directory;
  const agent = str(data.agent);
  if (agent !== undefined) record.agent = agent;
  const model = modelOf(data.model);
  if (model) record.model = model;
  // A child starts with a copy of its parent's rules (SPEC-PERM-06, `probes-per-change` P4).
  if (Array.isArray(data.permissions)) record.permissions = [...(data.permissions as unknown[])];
  state.sessions.set(id, record);
  if (!state.status.has(id)) state.status.set(id, 'idle');
  state.touch('sessions', id);
  state.touch('status', id);
}

function endExecution(outcome: TurnOutcome): Reducer {
  return ofSession((context, session, sessionID) => {
    const { state, now } = context;
    state.status.set(sessionID, 'idle');
    state.retries.delete(sessionID);
    state.compactionFailed.delete(sessionID);
    state.compacting.delete(sessionID);
    // A part that never ended (a stop, a failure) streams no more (#444).
    state.streamed.delete(sessionID);
    session.outcome = outcome;
    session.time.idle = now;
    // The end of the execution is the turn's idle marker (SPEC-CHG-01).
    state.endTurn(sessionID);
    if (outcome === 'succeeded' && state.activeSession !== sessionID) {
      state.flags.set(sessionID, (state.flags.get(sessionID) ?? new Set()).add('unseen'));
      state.touch('flags', sessionID);
    }
    // A Stop or a delete withdraws the session's pending requests without `permission.replied`
    // (2.4.1–2.4.3, `probes-per-change` P6): none of them is pending any more.
    if (outcome === 'interrupted') {
      withdrawRequests(
        state,
        [...state.permissions.values()].filter((request) => request.sessionID === sessionID),
      );
    }
    touchSession(context, session);
    state.touch('status', sessionID);
  });
}

/** The failed call itself, in the sessions whose messages this window keeps. */
const toolFailed = toolEvent((context, part) => {
  part.status = 'error';
  part.state = 'done';
  part.time.completed = context.now;
  part.error = errorOf(context.data.error) ?? { type: 'unknown', message: '' };
  if (context.data.content !== undefined) part.content = context.data.content;
});

/** Pending permission requests that OpenCode dropped without a reply: reported as withdrawn. */
function withdrawRequests(state: StoreState, requests: readonly PermissionRequest[]): void {
  if (requests.length === 0) return;
  // Before they are deleted: their records go with the change (`settled`).
  state.withdraw(
    requests.map((request) => request.id),
    [],
  );
  for (const request of requests) {
    state.permissions.delete(request.id);
    state.touch('permissions', request.sessionID);
  }
}

/**
 * Parts that were streaming are final once their step is over. A text or reasoning part that
 * never got its `.ended` (missed) ends with the step, so it still says how long it took
 * (SPEC-CHAT-04, SPEC-CHAT-15). OpenCode 2.4.3 sends `.ended` before `step.failed` on a Stop, so
 * this is only the fallback.
 */
function finishParts(message: ReturnType<StoreState['assistant']>, now: number): void {
  for (const part of message.parts) {
    if (!('state' in part) || part.state !== 'streaming') continue;
    part.state = 'done';
    if (part.kind !== 'tool' && part.time?.created !== undefined) part.time.completed ??= now;
  }
}

/** `step.*`, `text.*`, `reasoning.*` and `tool.*` events name the assistant message they belong to. */
function ofMessage(
  apply: (
    context: Context,
    message: ReturnType<StoreState['assistant']>,
    sessionID: string,
  ) => void,
): Reducer {
  return ofSession((context, _session, sessionID) => {
    const id = need(context, 'assistantMessageID', str(context.data.assistantMessageID));
    // Only sessions with an open chat editor keep messages; the others a chat editor loads when it opens.
    if (!context.state.isOpen(sessionID)) return;
    apply(context, context.state.assistant(sessionID, id, context.now), sessionID);
    context.state.messageLog(sessionID).touch(id);
    context.state.touch('messages', sessionID);
  });
}

/**
 * Counts what the stream brought of a text or reasoning part, in every session the store knows, also
 * one without a chat editor (#444): a history read later begins its replay after that many
 * characters. A number per part in flight, no text.
 */
function countStreamed(
  { state, data }: Context,
  kind: 'text' | 'reasoning',
  stage: 'started' | 'delta' | 'ended',
): void {
  const sessionID = str(data.sessionID);
  const messageID = str(data.assistantMessageID);
  const ordinal = num(data.ordinal);
  const delta = stage === 'delta' ? str(data.delta) : '';
  if (sessionID === undefined || messageID === undefined) return;
  if (ordinal === undefined || delta === undefined || !state.sessions.has(sessionID)) return;
  state.countStreamed(sessionID, overlapKey(messageID, kind, ordinal), stage, delta.length);
}

function textEvent(kind: 'text' | 'reasoning', stage: 'started' | 'delta' | 'ended'): Reducer {
  const apply = textChange(kind, stage);
  return (context) => {
    countStreamed(context, kind, stage);
    apply(context);
  };
}

function textChange(kind: 'text' | 'reasoning', stage: 'started' | 'delta' | 'ended'): Reducer {
  return ofMessage((context, message) => {
    const ordinal = need(context, 'ordinal', num(context.data.ordinal));
    const part = context.state.textPart(message, kind, ordinal, stage === 'delta');
    if (stage === 'started') {
      // The times of a part are those of its events, as in its record (SPEC-CHAT-04, -15).
      part.time = { ...part.time, created: part.time?.created ?? context.now };
    } else if (stage === 'delta') {
      const delta = need(context, 'delta', str(context.data.delta));
      // A part that ended (a snapshot may have it already) takes no more deltas.
      if (part.state === 'streaming') part.text += delta;
    } else {
      // An empty text never wipes streamed deltas (#44). Providers that keep their reasoning to
      // themselves (Anthropic by default) end it empty after no deltas at all, so that is no loss.
      const text = str(context.data.text) ?? part.text;
      if (text !== '' || part.text === '') {
        part.text = text;
        delete part.gap;
      }
      part.state = 'done';
      part.time = { ...part.time, completed: part.time?.completed ?? context.now };
    }
  });
}

function toolEvent(
  apply: (context: Context, part: ReturnType<StoreState['toolPart']>, sessionID: string) => void,
): Reducer {
  return ofMessage((context, message, sessionID) => {
    const id = need(context, 'id', str(context.data.id));
    apply(
      context,
      context.state.toolPart(
        message,
        id,
        str(context.data.name),
        context.event.type === 'session.tool.input.delta',
      ),
      sessionID,
    );
  });
}

/**
 * The metadata of a tool call. A `subagent` call that first names its child (or another one) makes
 * every call of that child build its block again: the newest call of a child is the one that owns its
 * live run, so the earlier ones lose that when a later call names the child (SPEC-SUB-02, issue 300).
 */
function setMetadata(
  context: Context,
  part: ReturnType<StoreState['toolPart']>,
  sessionID: string,
): void {
  if (!isRecord(context.data.metadata)) return;
  const before = subagentChild(part);
  part.metadata = context.data.metadata;
  const child = subagentChild(part);
  if (child !== undefined && child !== before) context.state.touchCalls(sessionID, child);
}

/** The durable `synthetic` message a delivered inbox item becomes (same ID), as the history has it. */
function syntheticMessage(item: InboxItem, id: string, now: number): Message | undefined {
  if (item.text === undefined) return undefined;
  const raw: Json = { id, type: 'synthetic', time: { created: now }, text: item.text };
  if (item.description !== undefined) raw.description = item.description;
  if (item.metadata !== undefined) raw.metadata = item.metadata;
  return { kind: 'other', id, type: 'synthetic', time: { created: now }, raw };
}

function inboxEvent(
  apply: (context: Context, sessionID: string, inboxID: string) => void,
): Reducer {
  return (context) => {
    const sessionID = sessionIDOf(context);
    apply(context, sessionID, need(context, 'inboxID', str(context.data.inboxID)));
    context.state.touch('inbox', sessionID);
  };
}

const stepStarted = ofMessage((context, message) => {
  message.agent = str(context.data.agent) ?? message.agent;
  message.model = modelOf(context.data.model) ?? message.model;
  message.time.created = num(context.data.started) ?? message.time.created;
});

/** The paths of `step.ended.files` / `step.failed.files`; undefined if the event has no list. */
const stepFiles = (value: unknown): string[] | undefined =>
  Array.isArray(value)
    ? value.filter((file): file is string => typeof file === 'string')
    : undefined;

/**
 * Whether a step had a snapshot (F4): an ended step without one has none (no Git, snapshots
 * off); a failed step without one says nothing (it may have failed before its snapshot).
 */
const stepSnapshot = (context: Context, ended: boolean): boolean | undefined =>
  str(context.data.snapshot) !== undefined ? true : ended ? false : undefined;

/**
 * A step ended or failed: its files go to the review index, which covers every session, also
 * those without a chat editor (F5). A stopped or failed step keeps what it wrote, so its files
 * are in the turn's diff too (`probes-review` P3).
 */
function indexStep(context: Context, ended: boolean): void {
  const sessionID = sessionIDOf(context);
  const stepID = need(context, 'assistantMessageID', str(context.data.assistantMessageID));
  if (!context.state.sessions.has(sessionID)) return;
  const files = stepFiles(context.data.files) ?? [];
  context.state.indexStep(sessionID, stepID, files, stepSnapshot(context, ended), context.now);
}

/** The step's files and snapshot on its message (`AssistantMessage.files`, `.snapshot`). */
function stepChanges(
  context: Context,
  message: ReturnType<StoreState['assistant']>,
  ended: boolean,
): void {
  const files = stepFiles(context.data.files);
  if (files) message.files = files;
  const snapshot = stepSnapshot(context, ended);
  if (snapshot !== undefined) message.snapshot = snapshot;
}

const stepEnded = ofMessage((context, message) => {
  message.finish = str(context.data.finish) ?? message.finish;
  message.tokens = tokensOf(context.data.tokens) ?? message.tokens;
  message.cost = num(context.data.cost) ?? message.cost;
  stepChanges(context, message, true);
  message.time.completed = context.now;
  message.complete = true;
  finishParts(message, context.now);
});

const stepFailed = ofMessage((context, message, sessionID) => {
  message.error = errorOf(context.data.error) ?? { type: 'unknown', message: '' };
  if (message.error.type === INVALID_REQUEST && context.state.compactionFailed.has(sessionID)) {
    message.overflow = true;
  }
  message.tokens = tokensOf(context.data.tokens) ?? message.tokens;
  message.cost = num(context.data.cost) ?? message.cost;
  stepChanges(context, message, false);
  message.time.completed = context.now;
  message.complete = true;
  finishParts(message, context.now);
});

const REDUCERS: Record<string, Reducer> = {
  'session.created': createSession,
  'session.forked': createSession,
  'session.renamed': ofSession((context, session) => {
    session.title = need(context, 'title', str(context.data.title));
    touchSession(context, session);
  }),
  'session.deleted': (context) => {
    context.state.removeSession(sessionIDOf(context));
  },
  'session.archived': ofSession((context, session) => {
    session.archived = true;
    touchSession(context, session);
  }),
  'session.unarchived': ofSession((context, session) => {
    session.archived = false;
    touchSession(context, session);
  }),
  'session.moved': ofSession((context, session) => {
    const directory = isRecord(context.data.location)
      ? str(context.data.location.directory)
      : undefined;
    if (directory !== undefined) session.directory = directory;
    touchSession(context, session);
  }),
  'session.metadata.updated': ofSession((context, session) => {
    session.metadata = need(
      context,
      'metadata',
      isRecord(context.data.metadata) ? context.data.metadata : undefined,
    );
    touchSession(context, session);
  }),
  // SPEC-CHG-07: the staged revert, as `Session.Info.revert` has it (`probes-review` P6, P7).
  'session.revert.staged': ofSession((context, session) => {
    session.revert = need(context, 'revert', parseRevert(context.data.revert));
    touchSession(context, session);
  }),
  'session.revert.cleared': ofSession((context, session) => {
    delete session.revert;
    touchSession(context, session);
  }),
  // The commit drops the messages from the boundary `to` on and keeps the files (P7).
  'session.revert.committed': ofSession((context, session, sessionID) => {
    const to = need(context, 'to', str(context.data.to));
    delete session.revert;
    touchSession(context, session);
    context.state.commitRevert(sessionID, to);
    context.state.dropMessagesFrom(sessionID, to);
  }),
  'session.agent.selected': ofSession((context, session) => {
    session.agent = need(context, 'agent', str(context.data.agent));
    touchSession(context, session);
  }),
  'session.model.selected': ofSession((context, session) => {
    session.model = need(context, 'model', modelOf(context.data.model));
    touchSession(context, session);
  }),
  // SPEC-PERM-06: the whole rule list after a `PATCH {permissions}` (2.4.1–2.4.3,
  // `probes-per-change` P3); review mode "per change" compares it with the rules it wrote.
  'session.permissions': ofSession((context, session) => {
    const rules: unknown = context.data.permissions;
    session.permissions = [
      ...need(context, 'permissions', Array.isArray(rules) ? (rules as unknown[]) : undefined),
    ];
    touchSession(context, session);
  }),
  'session.usage.updated': ofSession((context, session) => {
    session.cost = num(context.data.cost) ?? session.cost;
    session.tokens = tokensOf(context.data.tokens) ?? session.tokens;
    touchSession(context, session);
    // SPEC-SUB-02: the subagent block of this session, and of each ancestor, shows the usage.
    context.state.touchUsageRows(session.id);
  }),

  'session.execution.started': ofSession((context, session, sessionID) => {
    context.state.status.set(sessionID, 'busy');
    context.state.retries.delete(sessionID);
    context.state.compactionFailed.delete(sessionID);
    context.state.compacting.delete(sessionID);
    context.state.compactions.delete(sessionID);
    session.time.busy = context.now;
    const flags = context.state.flags.get(sessionID);
    if (flags?.delete('unseen')) context.state.touch('flags', sessionID);
    // A new turn, from any client: the session is no longer interrupted (SPEC-INST-07).
    context.state.clearInterrupted(sessionID);
    touchSession(context, session);
    context.state.touch('status', sessionID);
  }),
  'session.execution.succeeded': endExecution('succeeded'),
  'session.execution.failed': endExecution('failed'),
  // Whatever its `reason`: a reject or dismiss without a message ends a turn as `interrupted` with
  // the reason `shutdown` while the instance runs on (probes-permissions). That is a cancel, never
  // an instance end: only instance/recovery.ts marks a session interrupted, after a new instance.
  'session.execution.interrupted': endExecution('interrupted'),
  // SPEC-CFG-04 (F3 of #19; 2.4.1–2.4.3, `probes-instructions` P1, P2): the first turn of every
  // session lists its prompt sections without a `text` and adds no message; a changed instruction
  // file has the `text` the model gets, and the history has it as a `system` message. The event
  // names no message ID: the chat shows the notice under an ID of its own until a reload of the
  // history brings the durable one. A replayed event (a resync) adds none: the history it follows
  // has it. The text is never kept.
  'session.instructions.updated': ofSession((context, _session, sessionID) => {
    const { state, event, now } = context;
    if (str(context.data.text) === undefined || !state.isOpen(sessionID) || state.replaying) return;
    const id = `${LIVE_NOTICE_PREFIX}${event.id ?? String(now)}`;
    state.messageLog(sessionID).set(instructionsNotice(id, now));
    state.touch('messages', sessionID);
  }),
  // `attempt` is the next attempt, `at` when it starts (2.4.1–2.4.3, `probes-errors`
  // "SPEC-CHAT-16: a rate limit schedules a retry ..."); the chat editor counts down (SPEC-CHAT-16).
  'session.retry.scheduled': ofSession((context, _session, sessionID) => {
    const { data, now, state } = context;
    const error = isRecord(data.error) ? data.error : {};
    const at = num(data.at) ?? now + Math.max(0, num(error.retryAfterMs) ?? 0);
    state.status.set(sessionID, 'retry');
    state.retries.set(sessionID, { attempt: Math.max(1, Math.trunc(num(data.attempt) ?? 1)), at });
    state.touch('status', sessionID);
  }),
  // The chat editor says "Compacting..." from here to the end of the compaction (SPEC-SES-02, `compact`
  // or the TUI, `manual` or `auto`).
  'session.compaction.started': ofSession((context, _session, sessionID) => {
    context.state.compacting.add(sessionID);
    context.state.touch('status', sessionID);
  }),
  // OS-3: a context overflow first tries a compaction; when that fails, the execution fails with
  // `provider.invalid-request`. Remembered until the execution ends.
  'session.compaction.failed': ofSession((context, _session, sessionID) => {
    context.state.compactionFailed.add(sessionID);
    context.state.compactions.set(sessionID, 'failed');
    if (context.state.compacting.delete(sessionID)) context.state.touch('status', sessionID);
  }),
  // "Compact and retry" (SPEC-CHAT-16) sends the message once the compaction ended.
  'session.compaction.ended': ofSession((context, _session, sessionID) => {
    if (context.state.compacting.delete(sessionID)) context.state.touch('status', sessionID);
    if (context.state.compactions.get(sessionID) !== 'failed') {
      context.state.compactions.set(sessionID, 'ended');
    }
    // #192: the summary is the context that is left; its tokens and model are in the event.
    const compacted: CompactedContext = {
      at: context.now,
      used: tokensOf(context.data.tokens)?.output ?? 0,
    };
    const model = modelOf(context.data.model);
    if (model) compacted.model = model;
    context.state.compacted.set(sessionID, compacted);
    context.state.touch('sessions', sessionID);
  }),

  'session.step.started': (context) => {
    // A retry ends with the next step (SPEC-API-03), whether or not the messages are kept.
    const sessionID = sessionIDOf(context);
    if (context.state.sessions.has(sessionID) && context.state.status.get(sessionID) === 'retry') {
      context.state.status.set(sessionID, 'busy');
      context.state.touch('status', sessionID);
    }
    if (context.state.retries.delete(sessionID)) context.state.touch('status', sessionID);
    stepStarted(context);
  },
  'session.step.first-token': ofMessage((context, message) => {
    message.time.firstToken = context.now;
  }),
  'session.step.streamed': ofMessage((context, message) => {
    message.time.streamed = context.now;
  }),
  'session.step.ended': (context) => {
    indexStep(context, true);
    stepEnded(context);
  },
  // A stopped or failed step keeps what it wrote: its files are in the turn's diff (P3).
  'session.step.failed': (context) => {
    indexStep(context, false);
    stepFailed(context);
  },

  'session.text.started': textEvent('text', 'started'),
  'session.text.delta': textEvent('text', 'delta'),
  'session.text.ended': textEvent('text', 'ended'),
  'session.reasoning.started': textEvent('reasoning', 'started'),
  'session.reasoning.delta': textEvent('reasoning', 'delta'),
  'session.reasoning.ended': textEvent('reasoning', 'ended'),

  'session.tool.input.started': toolEvent((context, part) => {
    part.name = str(context.data.name) ?? part.name;
    part.status = 'streaming';
    part.state = 'streaming';
    part.time.created = context.now;
  }),
  'session.tool.input.delta': toolEvent((context, part) => {
    const delta = need(context, 'delta', str(context.data.delta));
    if (part.state === 'streaming' && part.status === 'streaming') {
      part.input = (typeof part.input === 'string' ? part.input : '') + delta;
    }
  }),
  'session.tool.input.ended': toolEvent((context, part) => {
    part.input = str(context.data.text) ?? part.input;
    delete part.gap;
  }),
  'session.tool.called': toolEvent((context, part) => {
    part.input = context.data.input ?? part.input;
    part.status = 'running';
    part.state = 'streaming';
    part.time.ran = context.now;
  }),
  'session.tool.progress': toolEvent((context, part, sessionID) => {
    setMetadata(context, part, sessionID);
  }),
  'session.tool.success': toolEvent((context, part, sessionID) => {
    part.status = 'completed';
    part.state = 'done';
    part.time.completed = context.now;
    part.content = context.data.content;
    setMetadata(context, part, sessionID);
  }),
  'session.tool.failed': (context) => {
    // A call that Stop or a delete ended (`aborted`) leaves its request without `permission.replied`
    // (2.4.1–2.4.3, `probes-per-change` P6): it is not pending any more. Also in a session whose
    // messages this window does not keep.
    const callID = str(context.data.id);
    if (callID !== undefined && errorOf(context.data.error)?.type === 'aborted') {
      const sessionID = sessionIDOf(context);
      const { state } = context;
      withdrawRequests(
        state,
        [...state.permissions.values()].filter(
          (request) => request.sessionID === sessionID && request.source?.toolID === callID,
        ),
      );
    }
    toolFailed(context);
  },

  'session.inbox.enqueued': inboxEvent((context, sessionID, inboxID) => {
    const item = need(context, 'item', isRecord(context.data.item) ? context.data.item : undefined);
    context.state.inboxOf(sessionID).set(inboxID, parseInboxItem(sessionID, inboxID, item));
    // A new message ends the "incomplete" note of the session's earlier answers (SPEC-API-09),
    // and "Interrupted" (SPEC-INST-07): any new message clears it.
    context.state.clearIncomplete(sessionID);
    context.state.clearInterrupted(sessionID);
  }),
  'session.inbox.delivered': inboxEvent((context, sessionID, inboxID) => {
    const items = context.state.inboxOf(sessionID);
    const item: InboxItem | undefined = items.get(inboxID);
    items.delete(inboxID);
    // A user message starts a turn (SPEC-CHG-01); one the store did not see enqueued counts as one.
    // Compaction and move items start none.
    if (
      context.state.sessions.has(sessionID) &&
      (item === undefined || item.type === 'user' || item.type === 'synthetic')
    ) {
      context.state.deliver(sessionID, inboxID, item?.type === 'synthetic', context.now);
    }
    context.state.clearIncomplete(sessionID);
    if (!context.state.isOpen(sessionID)) return;
    if (!item) {
      context.state.stale.add(sessionID);
    } else if (item.type === 'user' && item.text !== undefined) {
      // 2.4.x has no message event: the delivered inbox item is the user message, same ID.
      // The files and agents go with it (F11), for Retry.
      const { files, agents } = item;
      context.state.messageLog(sessionID).set({
        kind: 'user',
        id: inboxID,
        text: item.text,
        time: { created: context.now },
        ...(files ? { files } : {}),
        ...(agents ? { agents } : {}),
      });
      context.state.touch('messages', sessionID);
    } else if (item.type === 'synthetic' && item.text !== undefined) {
      // SPEC-SUB-02 (issue 300): a subagent's result is a `synthetic` message with the same ID as its
      // inbox item. The history has it as it is; live it is built from the item, so the block of
      // its call shows it at once. Any other synthetic item (a note) is not kept: nothing shows it.
      const message = syntheticMessage(item, inboxID, context.now);
      if (message && subagentResultOf(message)) {
        context.state.messageLog(sessionID).set(message);
        const childID = subagentResultOf(message)?.childID;
        if (childID !== undefined) context.state.touchCalls(sessionID, childID);
        context.state.touch('messages', sessionID);
      }
    }
  }),
  'session.inbox.cancelled': inboxEvent((context, sessionID, inboxID) => {
    context.state.inboxOf(sessionID).delete(inboxID);
  }),
  'session.inbox.delivery.changed': inboxEvent((context, sessionID, inboxID) => {
    const item = context.state.inboxOf(sessionID).get(inboxID);
    if (item) item.delivery = context.data.delivery === 'queue' ? 'queue' : 'steer';
  }),

  'permission.asked': (context) => {
    const request = need(context, 'id and sessionID', parsePermission(context.data));
    // Live only when this event is the first the store hears of the request and it came as it
    // happened: one a snapshot listed already was asked before this window could read its files,
    // and one that waited in a resync's buffer or during a history load may have been asked a
    // while ago (#368).
    if (!context.state.permissions.has(request.id) && !context.state.replaying) {
      context.state.liveRequests.add(request.id);
    }
    context.state.permissions.set(request.id, request);
    context.state.touchRequestRow(request);
    context.state.touch('permissions', request.sessionID);
  },
  'permission.replied': (context) => {
    const id = need(context, 'requestID', str(context.data.requestID));
    // 2.4.x has no `permission.rejected`: a reject is a reply too (SPEC-PERM-08).
    const reply = context.data.reply;
    context.state.settle(id, reply === 'always' || reply === 'reject' ? reply : 'once');
    context.state.touch('permissions', str(context.data.sessionID));
  },
  // The catalog itself is not kept in the store, only its changes are reported: the provider check
  // (SPEC-CFG-09) and the pickers (SPEC-CFG-07) read it again after every credential, provider,
  // model or agent change.
  'model.updated': catalogChanged,
  'provider.updated': catalogChanged,
  'integration.updated': catalogChanged,
  'credential.updated': catalogChanged,
  'credential.switched': catalogChanged,
  // The model catalog (models.dev) was refreshed: a catalog that was empty may be loaded now.
  'models-dev.refreshed': catalogChanged,
  // The agents change too (SPEC-CFG-07): the pickers read the list again. Review mode "per change"
  // reads their rules again (`agents`, SPEC-PERM-06): the catalog loaded, or the config changed.
  'agent.updated': (context) => {
    context.state.touch('catalog');
    context.state.touch('agents');
  },
  // The user config changed (2.4.1–2.4.3, `probes-per-change` P3, `data: {}`); `agent.updated`
  // follows with the agents' new rules.
  'config.updated': (context) => {
    context.state.touch('config');
  },
  // SPEC-CHG-08: only for files watched with `fs/watch` (`probes-review` P10); `file` is absolute.
  'filesystem.changed': (context) => {
    const file = need(context, 'file', str(context.data.file));
    const event = context.data.event;
    context.state.fileChanged({
      file,
      event: event === 'add' || event === 'unlink' ? event : 'change',
    });
  },
  // The command catalog loaded or changed (SPEC-CHAT-08, F5; `data: {}`): the slash commands read
  // it again. Not a `catalog` change: the pickers and the provider check need not read theirs.
  'command.updated': (context) => {
    context.state.touch('commands');
  },
  // An MCP server changed its state (SPEC-CFG-08; `data: {server}` and the location, no status):
  // the Status view reads `GET /api/mcp` again. Nothing of the event is kept.
  'mcp.status.changed': (context) => {
    context.state.touch('mcp');
  },
  'form.created': (context) => {
    const form = need(
      context,
      'form',
      isRecord(context.data.form) ? parseForm(context.data.form) : undefined,
    );
    context.state.forms.set(form.id, form);
    // The `question` call waits for the form: its row says so (SPEC-PERM-05, #94).
    context.state.touchRequestRow(form);
    context.state.touch('forms', form.sessionID);
  },
  // The answer of `form.replied` is user content: the store never keeps it (SPEC-PLAT-04).
  'form.replied': (context) => {
    context.state.settleForm(need(context, 'id', str(context.data.id)), 'replied');
    context.state.touch('forms', str(context.data.sessionID));
  },
  'form.cancelled': (context) => {
    context.state.settleForm(need(context, 'id', str(context.data.id)), 'cancelled');
    context.state.touch('forms', str(context.data.sessionID));
  },
};

function catalogChanged(context: Context): void {
  context.state.touch('catalog');
}

/**
 * Applies one event to the state. A bad event is `dropped` (SPEC-API-08): `onDrop` gets the
 * reason, and the state is as before except for what the reducer had done up to the missing field.
 */
export function reduce(
  state: StoreState,
  event: ApiEvent,
  now: number,
  onDrop: (reason: string) => void,
): Outcome {
  const reducer = REDUCERS[event.type];
  if (!reducer) return DEFERRED.has(event.type) ? 'deferred' : 'unknown';
  try {
    reducer({ state, event, data: event.data, now: event.created ?? now });
    return 'applied';
  } catch (error) {
    if (!(error instanceof DroppedEvent)) throw error;
    onDrop(error.message);
    return 'dropped';
  }
}
