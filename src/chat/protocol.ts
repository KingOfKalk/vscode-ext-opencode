// The protocol between the chat editor controller in the extension host and the webview app
// (overview §3.4, SPEC-CHAT): typed messages, versioned with `PROTOCOL`. Shared by both sides, so
// it holds types and constants only: no VS Code API, no DOM, no Node.
//
// Host to webview: `init`, `patch`, `theme`, `focusInput`, `addDraft`.
// Webview to host: `ready`, `send`, `cancel`, `command`, `copy`, `stateSaved`, `openLink`.
// The host treats every webview message as untrusted (chat/checks.ts).
import { COMMANDS } from '../ids';
import type { DisplayStatus } from '../store/status';

/** `ConnectionState` of api/connection.ts, which the webview cannot import (it uses Node). */
export type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'error';

/**
 * Raised when a message changes in a way an older webview or an older saved state would misread.
 * A restored chat editor whose saved state has another number is rebuilt from the store
 * (SPEC-CHAT-01, overview §3.4).
 */
export const PROTOCOL = 1;

// What the webview shows

/** The texts of the webview, localized by the host (SPEC-PLAT-01, SPEC-CHAT-17). */
export interface ChatStrings {
  /** Accessible name of the history region. */
  history: string;
  /** Shown while the history is empty. */
  empty: string;
  /** Heading of a user message. */
  you: string;
  /** Heading of an assistant message. */
  assistant: string;
  /** Label of a reasoning part. */
  thinking: string;
  /** "Tool: {0}". */
  tool: string;
  /** A part the chat editor cannot show yet: "Not shown: {0}". */
  unknownPart: string;
  /** Accessible name of the input box. */
  input: string;
  /** Placeholder of the input box. */
  placeholder: string;
  /** "This session was deleted." */
  deleted: string;
  /** The "Close" button of a deleted session. */
  close: string;
  /** The "Retry" button of the connection state. */
  retry: string;
  /** Shown before the instance has sent the session. */
  loading: string;
  /** "Folder: {0}". */
  folder: string;
}

/** The session as the header shows it (SPEC-CHAT-02). */
export interface ViewSession {
  id: string;
  /** The title, or "Untitled session". */
  title: string;
  /** The folder name, in multi-root workspaces only (SPEC-INST-12). */
  folder?: string;
  status: DisplayStatus;
  /** The status in words. */
  statusText: string;
  /** The codicon of the status as in the Sessions view (SPEC-SES-01), with `~spin` while working. */
  icon: string;
  /** `known`: in the store; `deleted`: gone (SPEC-CHAT-01); `loading`: not known yet. */
  presence: 'known' | 'deleted' | 'loading';
}

/** The connection state, shown in the header when it is not `connected` (SPEC-CHAT-02, SPEC-API-04). */
export interface ViewConnection {
  state: ConnectionState;
  /** The state in words; empty when connected. */
  text: string;
  /** Whether "Retry" is offered. */
  retry: boolean;
}

/**
 * A part as plain text (this sub-issue). Rich rendering (Markdown, tool blocks, gaps) builds on
 * these fields and adds its own.
 */
export type ViewPart =
  | {
      kind: 'text' | 'reasoning';
      text: string;
      /** Still streaming, ended, or ended with the instance (SPEC-API-09). */
      state: 'streaming' | 'done' | 'incomplete';
      /** The text lacks its beginning (SPEC-API-09); the next sub-issue shows the note. */
      gap?: true;
    }
  | {
      kind: 'tool';
      id: string;
      name: string;
      status: 'streaming' | 'running' | 'completed' | 'error';
    }
  | { kind: 'unknown'; type: string };

export interface ViewMessage {
  id: string;
  role: 'user' | 'assistant';
  /** The text of a user message. */
  text?: string;
  /** The parts of an assistant message. */
  parts?: ViewPart[];
  /** The message is not complete yet. */
  streaming?: true;
  /** The instance ended before the message was saved (SPEC-API-09). */
  incomplete?: true;
}

/** `ColorThemeKind` of VS Code, in words. */
export type ThemeKind = 'light' | 'dark' | 'highContrast' | 'highContrastLight';

// Host to webview

export interface InitMessage {
  type: 'init';
  protocol: number;
  sessionID: string;
  /** VS Code's display language (`env.language`), for `lang` and `Intl`. */
  language: string;
  strings: ChatStrings;
  theme: ThemeKind;
  session: ViewSession;
  connection: ViewConnection;
  /** Oldest first. */
  messages: ViewMessage[];
}

/** Store deltas, coalesced to at most one message every 50 ms (SPEC-API-10). */
export interface PatchMessage {
  type: 'patch';
  protocol: number;
  session?: ViewSession;
  connection?: ViewConnection;
  /** New or changed messages. */
  messages?: ViewMessage[];
  /** The IDs of all messages, oldest first, when a message came, went or moved. */
  order?: string[];
}

export interface ThemeMessage {
  type: 'theme';
  protocol: number;
  theme: ThemeKind;
}

export interface FocusInputMessage {
  type: 'focusInput';
  protocol: number;
}

/**
 * The draft of a second chat editor of the same session, which VS Code restored late (it revives
 * background tabs only when they are shown): appended to this draft, so no typed text is lost.
 */
export interface AddDraftMessage {
  type: 'addDraft';
  protocol: number;
  text: string;
}

export type HostMessage =
  InitMessage | PatchMessage | ThemeMessage | FocusInputMessage | AddDraftMessage;

// Webview to host

/** The webview has loaded and listens: the host answers with `init`. */
export interface ReadyMessage {
  type: 'ready';
}

/** Send a message (the next sub-issue adds context items and agents). */
export interface SendMessage {
  type: 'send';
  sessionID: string;
  text: string;
}

export interface CancelMessage {
  type: 'cancel';
  sessionID: string;
}

/** A webview button runs a contributed command (FR-UI-01, SPEC-SES-06). */
export interface CommandMessage {
  type: 'command';
  command: string;
  sessionID: string;
}

/** Put text on the clipboard through the host. */
export interface CopyMessage {
  type: 'copy';
  text: string;
}

/** A link was clicked: only http(s) opens, with `env.openExternal` (SPEC-CHAT-11). */
export interface OpenLinkMessage {
  type: 'openLink';
  url: string;
}

/** Where the history was scrolled to: the first visible message and how far it is scrolled. */
export interface ScrollAnchor {
  messageID: string;
  offset: number;
}

/** What the webview keeps with `setState` and the serializer gets back (SPEC-CHAT-01, -06). */
export interface SavedState {
  protocol: number;
  sessionID: string;
  draft: string;
  /** Context chips (a later sub-issue); empty for now. */
  contextItems: unknown[];
  scrollAnchor?: ScrollAnchor;
}

/** The webview saved its state. */
export interface StateSavedMessage {
  type: 'stateSaved';
  state: SavedState;
}

export type WebviewMessage =
  | ReadyMessage
  | SendMessage
  | CancelMessage
  | CommandMessage
  | CopyMessage
  | OpenLinkMessage
  | StateSavedMessage;

/** A button of the webview: the command it runs and the element ID of the button. */
export interface WebviewAction {
  command: string;
  /** `data-oc-id` of the button (docs/ui-elements.md). */
  element: string;
  /**
   * Whether the session must exist in the store. Instance and editor actions work without it:
   * Retry is offered exactly when the session is not loaded, Close when it was deleted.
   */
  needsSession: boolean;
}

/**
 * Every button of the webview and the command it runs (FR-UI-01): the host accepts `command`
 * messages for these commands only.
 */
export const WEBVIEW_ACTIONS = {
  /** Closes the chat editor of a deleted session. */
  close: { command: COMMANDS.chatClose, element: 'chat.close', needsSession: false },
  /** Starts or reconnects the instance (SPEC-API-04). */
  retry: { command: COMMANDS.retry, element: 'chat.retry', needsSession: false },
} as const satisfies Record<string, WebviewAction>;

/** Texts longer than this (in UTF-16 units) are dropped: a draft, a message, a copy. */
export const MAX_TEXT_LENGTH = 1_048_576;
