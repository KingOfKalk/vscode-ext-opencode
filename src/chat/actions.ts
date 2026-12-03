// What Send, Stop, Retry and "Compact and retry" do (SPEC-CHAT-05, -07, -16, SPEC-SUB-05), without
// the VS Code API: the unit tests drive it with fakes, the contract tests with a real OpenCode.
// The text of a message is never logged (SPEC-PLAT-04): log lines name the action and the error
// type only.
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import type { Json } from '../api/json';
import type { Translate } from '../instance/messages';
import type { Message, ServerStatus } from '../store/model';
import type { Descendant, StoreChange } from '../store/store';
import { CancelCascade } from './cancel';
import { ABORTED } from './errors';
import { MAX_PROMPT_LENGTH } from './protocol';

export type ActionOutcome = { ok: true } | { ok: false; error: string };

/** What the actions need of the API client. */
export type ActionClient = Pick<
  ApiClient,
  'prompt' | 'interrupt' | 'compact' | 'permissionRequests'
>;

/** What the actions need of the session store (`SessionStore` has all of it). */
export interface ActionStore {
  session(id: string): unknown;
  serverStatus(id: string): ServerStatus;
  descendants(id: string): Descendant[];
  treeBusy(id: string): boolean;
  messages(sessionID: string): readonly Message[];
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  applyPermissions(raw: Json[]): void;
}

export interface ActionDeps {
  store: ActionStore;
  /** The client of the running instance, if it is connected (`Connection.status`). */
  client(): ActionClient | undefined;
  log: { debug(message: string): void; warn(message: string): void };
  t: Translate;
}

const OK: ActionOutcome = { ok: true };

/** OpenCode's error, or the network error, for the user and for the log (type only). */
function describe(error: unknown): { type: string; message: string } {
  if (error instanceof OpenCodeError) return { type: error.type, message: error.message };
  return { type: 'Error', message: error instanceof Error ? error.message : String(error) };
}

export class ChatActionRunner {
  private readonly cascade: CancelCascade;

  constructor(private readonly deps: ActionDeps) {
    this.cascade = new CancelCascade({
      store: deps.store,
      interrupt: async (sessionID) => {
        const client = deps.client();
        if (!client) throw new Error('not connected');
        await client.interrupt(sessionID);
      },
      relistPermissions: async () => {
        const client = deps.client();
        if (client) deps.store.applyPermissions(await client.permissionRequests());
      },
      log: deps.log,
    });
  }

  dispose(): void {
    this.cascade.dispose();
  }

  /**
   * SPEC-CHAT-05: `POST /api/session/{sessionID}/prompt` with the text. Only when connected and the
   * session and its subagents are idle (queueing comes with v0.4.0); otherwise the draft stays.
   */
  async send(sessionID: string, text: string): Promise<ActionOutcome> {
    const { t } = this.deps;
    if (text.trim() === '') return { ok: false, error: t('The message is empty.') };
    if (text.length > MAX_PROMPT_LENGTH) {
      return {
        ok: false,
        error: t('The message is too long: {0} characters at most.', MAX_PROMPT_LENGTH),
      };
    }
    const ready = this.ready(sessionID);
    if (!ready.ok) return ready.outcome;
    // A message the user sends is wanted: a cancel still watching the session lets it run.
    this.cascade.endWatch(sessionID);
    try {
      await ready.client.prompt(sessionID, { text });
      return OK;
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Sending a message failed: ${type}`);
      return { ok: false, error: t('The message was not sent. OpenCode reported: {0}', message) };
    }
  }

  /** SPEC-CHAT-07, SPEC-SUB-05: the session and its working subagents stop. */
  async cancel(sessionID: string): Promise<ActionOutcome> {
    const { t } = this.deps;
    if (!this.deps.client()) return { ok: false, error: t('Not connected to OpenCode.') };
    // Escape in an idle session: nothing to stop, and no watch that would stop the next turn.
    if (!this.deps.store.treeBusy(sessionID)) return OK;
    try {
      await this.cascade.cancel(sessionID);
      return OK;
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Stopping a session failed: ${type}`);
      return {
        ok: false,
        error: t('The session was not stopped. OpenCode reported: {0}', message),
      };
    }
  }

  /**
   * SPEC-CHAT-16 "Retry": the user message of the failed answer is sent again as a new prompt.
   * Without a message, the last failed answer of the session.
   */
  async retry(sessionID: string, messageID: string | undefined): Promise<ActionOutcome> {
    const text = this.retryText(sessionID, messageID);
    if (typeof text !== 'string') return text;
    return this.send(sessionID, text);
  }

  /**
   * SPEC-CHAT-16 "Compact and retry" of a context overflow: a manual compaction, then the message
   * again, queued behind it (OpenCode delivers it once the compaction is done; 2.4.1–2.4.3).
   */
  async compactAndRetry(sessionID: string, messageID: string | undefined): Promise<ActionOutcome> {
    const { t } = this.deps;
    const text = this.retryText(sessionID, messageID);
    if (typeof text !== 'string') return text;
    const ready = this.ready(sessionID);
    if (!ready.ok) return ready.outcome;
    this.cascade.endWatch(sessionID);
    try {
      await ready.client.compact(sessionID);
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Compacting a session failed: ${type}`);
      return {
        ok: false,
        error: t('The session was not compacted. OpenCode reported: {0}', message),
      };
    }
    try {
      await ready.client.prompt(sessionID, { text, delivery: 'queue' });
      return OK;
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Sending a message failed: ${type}`);
      return { ok: false, error: t('The message was not sent. OpenCode reported: {0}', message) };
    }
  }

  private ready(
    sessionID: string,
  ): { ok: true; client: ActionClient } | { ok: false; outcome: ActionOutcome } {
    const { t, store } = this.deps;
    const client = this.deps.client();
    if (!client) {
      return {
        ok: false,
        outcome: { ok: false, error: t('Not connected to OpenCode. Your message is kept.') },
      };
    }
    if (store.session(sessionID) === undefined) {
      return { ok: false, outcome: { ok: false, error: t('This session was deleted.') } };
    }
    if (store.treeBusy(sessionID)) {
      return {
        ok: false,
        outcome: {
          ok: false,
          error: t('OpenCode is still working on this session. Wait for it or stop it.'),
        },
      };
    }
    return { ok: true, client };
  }

  /** The text of the user message that a failed answer answered. */
  private retryText(sessionID: string, messageID: string | undefined): string | ActionOutcome {
    const { t } = this.deps;
    const messages = this.deps.store.messages(sessionID);
    let index = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.kind !== 'assistant') continue;
      const failed = message.error !== undefined && message.error.type !== ABORTED;
      if (messageID === undefined ? failed : message.id === messageID) {
        index = i;
        break;
      }
    }
    for (let i = index - 1; index >= 0 && i >= 0; i--) {
      const message = messages[i];
      if (message?.kind === 'user') return message.text;
    }
    return { ok: false, error: t('There is no message to send again.') };
  }
}
