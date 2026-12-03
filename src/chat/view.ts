// What a chat editor shows, built from the session store (SPEC-CHAT-01, -02, SPEC-API-10): the tab
// title, the header, the messages (Markdown source, tool blocks; tools.ts), the paging of the
// history, and the patch with what changed since the last one. No VS Code API here: the unit
// tests drive it with a real store.
import type { ConnectionStatus } from '../api/connection';
import { COMMANDS } from '../ids';
import type { Translate } from '../instance/messages';
import type {
  FormRequest,
  Message,
  ModelRef,
  Part,
  PermissionRequest,
  RetryInfo,
  ServerStatus,
} from '../store/model';
import type { DisplayStatus } from '../store/status';
import { statusIcon, statusLabel } from '../ui/sessionRows';
import { statusBarView } from '../ui/statusBarText';
import type {
  PatchMessage,
  ViewConnection,
  ViewHistory,
  ViewMessage,
  ViewPart,
  ViewPending,
  ViewSession,
} from './protocol';
import { PROTOCOL } from './protocol';
import { canSave, stepOf } from '../permissions/broker';
import { ABORTED, viewError } from './errors';
import { displayJson, type SubagentSource, viewTool } from './tools';

/** SPEC-CHAT-01: the tab title is cut at 40 characters. */
export const TITLE_LENGTH = 40;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * The title, cut to 40 characters, the last one an ellipsis. Characters are graphemes, so no
 * emoji, flag or accented letter is split.
 */
export function tabTitle(title: string): string {
  const chars = [...graphemes.segment(title)].map((part) => part.segment);
  return chars.length <= TITLE_LENGTH ? title : `${chars.slice(0, TITLE_LENGTH - 1).join('')}…`;
}

/** What the view needs of the session store (`SessionStore` has all of it). */
export interface ViewSource {
  session(id: string): { title?: string; agent?: string; model?: ModelRef } | undefined;
  displayStatus(id: string): DisplayStatus;
  messages(sessionID: string): readonly Message[];
  serverStatus(id: string): ServerStatus;
  retryOf(sessionID: string): RetryInfo | undefined;
  descendants(id: string): { id: string }[];
  permissions(sessionID?: string): readonly PermissionRequest[];
  forms(sessionID?: string): readonly FormRequest[];
}

/** The short text of a pending request (its accessible name, the announcement) is cut here. */
export const PENDING_TEXT_LENGTH = 200;
/**
 * A target or pattern on a permission card is cut here only: the card shows the whole command or
 * path the user allows, also a long one (it wraps and scrolls).
 */
export const PENDING_TARGET_LENGTH = 4000;

const cutTo = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1)}…`;

/** "read .env, a.ts": the action and its resources. */
const requestText = (request: PermissionRequest) =>
  [request.action, request.resources.join(', ')].filter((s) => s !== '').join(' ');

/**
 * The permission requests and questions the session or one of its subagents waits for, in arrival
 * order (SPEC-PERM-02, -08, SPEC-SUB-03). A permission request is a card: the tool or action, the
 * targets, the patterns "Save for this project" would save (only where it is offered), the
 * subagent that asks, the other pending requests of its step (what a deny rejects too), and
 * whether a reply is on its way. Questions are named read-only until #84.
 */
export function viewPending(
  source: ViewSource,
  sessionID: string,
  replying: (requestID: string) => boolean = () => false,
): ViewPending[] {
  const tree = new Set([sessionID, ...source.descendants(sessionID).map((d) => d.id)]);
  const pending: ViewPending[] = [];
  const requests = source.permissions();
  for (const request of requests) {
    if (!tree.has(request.sessionID)) continue;
    const card: ViewPending = {
      id: request.id,
      kind: 'permission',
      text: cutTo(requestText(request), PENDING_TEXT_LENGTH),
      action: request.action,
      targets: request.resources.map((target) => cutTo(target, PENDING_TARGET_LENGTH)),
    };
    if (canSave(request)) {
      card.canSave = true;
      card.patterns = request.save.map((pattern) => cutTo(pattern, PENDING_TARGET_LENGTH));
    }
    if (request.sessionID !== sessionID) {
      // SPEC-SUB-03: "from subagent <name>": the agent of the child session, else its title.
      const child = source.session(request.sessionID);
      card.subagent = child?.agent || child?.title?.trim() || request.sessionID;
    }
    const others = stepOf(requests, request).filter((other) => other.id !== request.id);
    if (others.length > 0) {
      card.step = others.map((other) => ({
        id: other.id,
        text: cutTo(requestText(other), PENDING_TEXT_LENGTH),
      }));
    }
    if (replying(request.id)) card.sending = true;
    pending.push(card);
  }
  for (const form of source.forms()) {
    if (tree.has(form.sessionID))
      pending.push({
        id: form.id,
        kind: 'question',
        text: cutTo(form.title, PENDING_TEXT_LENGTH),
      });
  }
  return pending;
}

export interface SessionInput {
  sessionID: string;
  /** The session was in the store and is gone, or the instance says it does not exist. */
  deleted: boolean;
  /** The folder name in multi-root workspaces (`viewDescription`), else undefined. */
  folder: string | undefined;
  t: Translate;
  /** The host's clock (epoch ms), for the time left until a retry; `Date.now()` if not given. */
  now?: number;
  /** A Stop of the session is under way (`ChatActionRunner.stopping`). */
  stopping?: boolean;
  /** A reply to a permission request is on its way (`PermissionBroker.replying`). */
  replying?: (requestID: string) => boolean;
}

export function viewSession(source: ViewSource, input: SessionInput): ViewSession {
  const { sessionID, t } = input;
  const record = source.session(sessionID);
  const status = record ? source.displayStatus(sessionID) : 'idle';
  const view: ViewSession = {
    id: sessionID,
    // An empty title (a rename to nothing) is none, as in the Sessions view.
    title: record?.title?.trim() ? record.title : t('Untitled session'),
    status,
    statusText: statusLabel(status, t),
    icon: statusIcon(status).icon,
    presence: input.deleted ? 'deleted' : record ? 'known' : 'loading',
  };
  if (input.folder !== undefined) view.folder = input.folder;
  if (record && !input.deleted) {
    // The header's "model · agent" (SPEC-CHAT-02), read-only until the pickers of v0.4.0: the
    // session's selection, else what its latest answer used.
    const answer = source
      .messages(sessionID)
      .findLast((message) => message.kind === 'assistant' && (message.model || message.agent));
    const used = answer?.kind === 'assistant' ? answer : undefined;
    const model = record.model?.id || used?.model?.id;
    const agent = record.agent || used?.agent;
    if (model) view.model = model;
    if (agent) view.agent = agent;
    // SPEC-CHAT-05, -07: Send waits for the session itself only; Stop is offered while anything
    // of the tree works.
    const busy = source.serverStatus(sessionID) !== 'idle';
    const subagents = source
      .descendants(sessionID)
      .filter((descendant) => source.serverStatus(descendant.id) !== 'idle').length;
    if (busy) view.busy = true;
    if (subagents > 0) view.subagents = subagents;
    // Passed on as it is, also while the tree is idle for a moment (a cancelled subagent's result
    // starts a parent turn during the watch): "Stopping..." is said once. No Stop shows while
    // nothing works.
    if (input.stopping) view.stopping = true;
    const retry = source.retryOf(sessionID);
    if (retry) {
      const now = input.now ?? Date.now();
      view.retry = { attempt: retry.attempt, remainingMs: Math.max(0, retry.at - now) };
    }
    const pending = viewPending(source, sessionID, input.replying);
    if (pending.length > 0) view.pending = pending;
  }
  return view;
}

/**
 * The connection state for the header; the texts and Retry as in the Status Bar (SPEC-API-04).
 * `noProvider`: the provider check found none (SPEC-CFG-09), a hint that never blocks Send.
 */
export function viewConnection(
  status: ConnectionStatus,
  t: Translate,
  noProvider = false,
): ViewConnection {
  let view: ViewConnection = { state: 'connected', text: '', retry: false };
  if (status.state !== 'connected') {
    const bar = statusBarView(status, t);
    view = {
      state: status.reason?.kind === 'untrusted' ? 'restricted' : status.state,
      text: bar.label,
      retry: bar.commands.includes(COMMANDS.retry),
    };
  }
  if (noProvider) view.noProvider = true;
  return view;
}

function viewPart(
  part: Part,
  messageID: string,
  t: Translate,
  children?: SubagentSource,
): ViewPart {
  switch (part.kind) {
    case 'text':
    case 'reasoning': {
      const view: ViewPart = { kind: part.kind, text: part.text, state: part.state };
      if (part.gap) view.gap = true;
      // "Thought for N s" (SPEC-CHAT-04): from the start to the end of the reasoning.
      const { created, completed } = part.time ?? {};
      if (part.state !== 'streaming' && created !== undefined && completed !== undefined) {
        view.duration = Math.max(0, completed - created);
      }
      return view;
    }
    case 'tool':
      return viewTool(part, t, children, messageID);
    case 'unknown':
      return { kind: 'unknown', type: part.type, json: displayJson(part.raw) };
  }
}

/**
 * A message as the history shows it: user and assistant messages; undefined for other durable
 * records (the end of a turn, compaction, shell), which come with the next sub-issues.
 */
export function viewMessage(
  message: Message,
  t: Translate,
  children?: SubagentSource,
): ViewMessage | undefined {
  if (message.kind === 'user') return { id: message.id, role: 'user', text: message.text };
  if (message.kind !== 'assistant') return undefined;
  const view: ViewMessage = {
    id: message.id,
    role: 'assistant',
    parts: message.parts.map((part) => viewPart(part, message.id, t, children)),
  };
  // An incomplete message streams no more (SPEC-API-09): no busy state, Thinking collapses.
  if (message.incomplete) view.incomplete = true;
  else if (!message.complete && !message.ended) view.streaming = true;
  if (message.files && message.files.length > 0) view.files = [...message.files];
  // A stopped step is no error: it ends with "Cancelled" (SPEC-CHAT-07).
  if (message.error?.type === ABORTED) view.cancelled = true;
  else if (message.error) {
    view.error = viewError(message.error, message.overflow === true, t, hasContent(message));
  }
  return view;
}

/** The messages the history shows, oldest first. */
export function viewMessages(
  messages: readonly Message[],
  t: Translate,
  children?: SubagentSource,
): ViewMessage[] {
  return messages
    .map((message) => viewMessage(message, t, children))
    .filter((view): view is ViewMessage => view !== undefined);
}

/**
 * Whether an assistant message shows anything yet (its first token has arrived): a tool call, or
 * text, also reasoning. An empty text or reasoning part that has only started is nothing.
 */
export function hasContent(message: ViewMessage | Message): boolean {
  const parts: readonly (ViewPart | Part)[] = 'parts' in message ? (message.parts ?? []) : [];
  return parts.some((part) => part.kind === 'tool' || part.kind === 'unknown' || part.text !== '');
}

/** The paging state of the history (SPEC-API-10). */
export function viewHistory(older: boolean, loadingOlder: boolean): ViewHistory {
  return { older, loadingOlder: older && loadingOlder };
}

export interface ViewState {
  session: ViewSession;
  connection: ViewConnection;
  history: ViewHistory;
  messages: ViewMessage[];
}

/** The messages of the store for a patch, with what tells which changed. */
export interface PatchSource {
  messages: readonly Message[];
  /** The version of a message in the store (`SessionStore.messageVersion`). */
  version(messageID: string): number;
  /** The message as the webview shows it. */
  view(message: Message): ViewMessage | undefined;
}

/**
 * What the webview was last sent, to make the next `patch` out of the difference. Only messages
 * whose version changed since then are built and compared, by their JSON: a flush costs the
 * changed messages, not the whole session (SPEC-API-10).
 */
export class PatchTracker {
  private session = '';
  private connection = '';
  private history = '';
  private order: string[] = [];
  private readonly sent = new Map<string, string>();
  /** The store version of each message when it was last compared. */
  private readonly versions = new Map<string, number>();
  /** Assistant messages whose first token was sent. */
  private readonly started = new Set<string>();

  /** The webview got everything (`init`); `version` gives the store versions it was built from. */
  reset(state: ViewState, version?: (messageID: string) => number): void {
    this.session = JSON.stringify(state.session);
    this.connection = JSON.stringify(state.connection);
    this.history = JSON.stringify(state.history);
    this.order = state.messages.map((message) => message.id);
    this.sent.clear();
    this.versions.clear();
    this.started.clear();
    for (const message of state.messages) {
      this.sent.set(message.id, JSON.stringify(message));
      if (version) this.versions.set(message.id, version(message.id));
      if (hasContent(message)) this.started.add(message.id);
    }
  }

  /**
   * Whether the store has the first token of a step the webview has not seen: SPEC-API-10 sends
   * that at once instead of after up to 50 ms. Reads only the messages still streaming at the end,
   * so it is cheap enough for every store change.
   */
  hasFirstToken(messages: readonly Message[]): boolean {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.kind !== 'assistant') continue;
      if (message.complete) break;
      if (hasContent(message) && !this.started.has(message.id)) return true;
    }
    return false;
  }

  /** The patch from what was sent to the store's state, undefined if nothing changed; then it counts as sent. */
  patch(
    head: Omit<ViewState, 'messages'>,
    source: PatchSource | ViewMessage[],
  ): PatchMessage | undefined {
    const patch: PatchMessage = { type: 'patch', protocol: PROTOCOL };
    let changed = false;
    const session = JSON.stringify(head.session);
    if (session !== this.session) {
      this.session = session;
      patch.session = head.session;
      changed = true;
    }
    const connection = JSON.stringify(head.connection);
    if (connection !== this.connection) {
      this.connection = connection;
      patch.connection = head.connection;
      changed = true;
    }
    const history = JSON.stringify(head.history);
    if (history !== this.history) {
      this.history = history;
      patch.history = head.history;
      changed = true;
    }
    const messages: ViewMessage[] = [];
    const order: string[] = [];
    const compare = (view: ViewMessage) => {
      const json = JSON.stringify(view);
      if (this.sent.get(view.id) !== json) {
        this.sent.set(view.id, json);
        messages.push(view);
      }
      if (hasContent(view)) this.started.add(view.id);
    };
    if (Array.isArray(source)) {
      for (const view of source) {
        order.push(view.id);
        compare(view);
      }
    } else {
      for (const message of source.messages) {
        if (message.kind === 'other') continue;
        order.push(message.id);
        const version = source.version(message.id);
        if (this.versions.get(message.id) === version && this.sent.has(message.id)) continue;
        this.versions.set(message.id, version);
        const view = source.view(message);
        if (view) compare(view);
      }
    }
    const ids = new Set(order);
    for (const id of [...this.sent.keys()]) {
      if (ids.has(id)) continue;
      this.sent.delete(id);
      this.versions.delete(id);
      this.started.delete(id);
    }
    if (messages.length > 0) {
      patch.messages = messages;
      changed = true;
    }
    if (order.length !== this.order.length || order.some((id, i) => id !== this.order[i])) {
      this.order = order;
      patch.order = order;
      changed = true;
    }
    return changed ? patch : undefined;
  }
}
