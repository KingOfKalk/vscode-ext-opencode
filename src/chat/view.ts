// What a chat editor shows, built from the session store (SPEC-CHAT-01, -02, SPEC-API-10): the tab
// title, the header, the messages as plain text, and the patch with what changed since the last
// one. No VS Code API here: the unit tests drive it with a real store.
import type { ConnectionStatus } from '../api/connection';
import { COMMANDS } from '../ids';
import type { Translate } from '../instance/messages';
import type { Message, Part } from '../store/model';
import type { DisplayStatus } from '../store/status';
import { statusIcon, statusLabel } from '../ui/sessionRows';
import { statusBarView } from '../ui/statusBarText';
import type { PatchMessage, ViewConnection, ViewMessage, ViewPart, ViewSession } from './protocol';
import { PROTOCOL } from './protocol';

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
  session(id: string): { title?: string } | undefined;
  displayStatus(id: string): DisplayStatus;
  messages(sessionID: string): readonly Message[];
}

export interface SessionInput {
  sessionID: string;
  /** The session was in the store and is gone, or the instance says it does not exist. */
  deleted: boolean;
  /** The folder name in multi-root workspaces (`viewDescription`), else undefined. */
  folder: string | undefined;
  t: Translate;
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
  return view;
}

/** The connection state for the header; the texts and Retry as in the Status Bar (SPEC-API-04). */
export function viewConnection(status: ConnectionStatus, t: Translate): ViewConnection {
  if (status.state === 'connected') return { state: 'connected', text: '', retry: false };
  const view = statusBarView(status, t);
  return {
    state: status.state,
    text: view.label,
    retry: view.commands.includes(COMMANDS.retry),
  };
}

function viewPart(part: Part): ViewPart {
  switch (part.kind) {
    case 'text':
    case 'reasoning': {
      const view: ViewPart = { kind: part.kind, text: part.text, state: part.state };
      if (part.gap) view.gap = true;
      return view;
    }
    case 'tool':
      return { kind: 'tool', id: part.id, name: part.name, status: part.status };
    case 'unknown':
      return { kind: 'unknown', type: part.type };
  }
}

/**
 * The messages the history shows: user and assistant messages. Other durable records (the end of
 * a turn, compaction, shell) come with the next sub-issues.
 */
export function viewMessages(messages: readonly Message[]): ViewMessage[] {
  const shown: ViewMessage[] = [];
  for (const message of messages) {
    if (message.kind === 'user') {
      shown.push({ id: message.id, role: 'user', text: message.text });
    } else if (message.kind === 'assistant') {
      const view: ViewMessage = {
        id: message.id,
        role: 'assistant',
        parts: message.parts.map(viewPart),
      };
      if (!message.complete) view.streaming = true;
      if (message.incomplete) view.incomplete = true;
      shown.push(view);
    }
  }
  return shown;
}

/**
 * Whether an assistant message shows anything yet (its first token has arrived): a tool call, or
 * text, also reasoning. An empty text or reasoning part that has only started is nothing.
 */
export function hasContent(message: ViewMessage): boolean {
  return (message.parts ?? []).some(
    (part) => part.kind === 'tool' || part.kind === 'unknown' || part.text !== '',
  );
}

export interface ViewState {
  session: ViewSession;
  connection: ViewConnection;
  messages: ViewMessage[];
}

/**
 * What the webview was last sent, to make the next `patch` out of the difference. Messages are
 * compared by their JSON, which is small: plain text and part headers.
 */
export class PatchTracker {
  private session = '';
  private connection = '';
  private order: string[] = [];
  private readonly sent = new Map<string, string>();
  /** Assistant messages whose first token was sent. */
  private readonly started = new Set<string>();

  /** The webview got everything (`init`). */
  reset(state: ViewState): void {
    this.session = JSON.stringify(state.session);
    this.connection = JSON.stringify(state.connection);
    this.order = state.messages.map((message) => message.id);
    this.sent.clear();
    this.started.clear();
    for (const message of state.messages) {
      this.sent.set(message.id, JSON.stringify(message));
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
      const [view] = viewMessages([message]);
      if (view && hasContent(view) && !this.started.has(message.id)) return true;
    }
    return false;
  }

  /** The patch from what was sent to `state`, undefined if nothing changed; then it counts as sent. */
  patch(state: ViewState): PatchMessage | undefined {
    const patch: PatchMessage = { type: 'patch', protocol: PROTOCOL };
    let changed = false;
    const session = JSON.stringify(state.session);
    if (session !== this.session) {
      this.session = session;
      patch.session = state.session;
      changed = true;
    }
    const connection = JSON.stringify(state.connection);
    if (connection !== this.connection) {
      this.connection = connection;
      patch.connection = state.connection;
      changed = true;
    }
    const messages: ViewMessage[] = [];
    const ids = new Set<string>();
    for (const message of state.messages) {
      ids.add(message.id);
      const json = JSON.stringify(message);
      if (this.sent.get(message.id) !== json) {
        this.sent.set(message.id, json);
        messages.push(message);
      }
      if (hasContent(message)) this.started.add(message.id);
    }
    for (const id of [...this.sent.keys()]) if (!ids.has(id)) this.sent.delete(id);
    if (messages.length > 0) {
      patch.messages = messages;
      changed = true;
    }
    const order = state.messages.map((message) => message.id);
    if (order.length !== this.order.length || order.some((id, i) => id !== this.order[i])) {
      this.order = order;
      patch.order = order;
      changed = true;
    }
    return changed ? patch : undefined;
  }
}
