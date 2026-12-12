// What Send, Stop, Retry, "Compact and retry" and the queue's actions do (SPEC-CHAT-05, -07, -16,
// SPEC-SUB-05), without the VS Code API: the unit tests drive it with fakes, the contract tests
// with a real OpenCode. The text of a message is never logged (SPEC-PLAT-04): log lines name the
// action and the error type only.
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import { isRecord, type Json } from '../api/json';
import type { Translate } from '../instance/messages';
import { plural } from '../plural';
import type { InboxItem, Message, ServerStatus, TurnOutcome, UserMessage } from '../store/model';
import type { Descendant, StoreChange } from '../store/store';
import { isBefore } from '../store/state';
import { REVERT_WAIT_MS, SEND_MARK_MS, type RevertGate } from '../review/revertGate';
import { notifyText, safeType } from '../ui/safeText';
import { CancelCascade } from './cancel';
import type { PreparedContext } from './context';
import { storedContextItems } from './context';
import type { ContextRecheck } from './contextCommands';
import { contextKey } from './contextItems';
import { ABORTED } from './errors';
import {
  type ContextItem,
  type HeldChoice,
  MAX_CONTEXT_ITEMS,
  MAX_PROMPT_LENGTH,
} from './protocol';
import { attachmentCount, queuedItems, restorableAttachments } from './queue';

export type ActionOutcome = { ok: true } | { ok: false; error: string };

/**
 * How a send ended (SPEC-CHAT-05): `queued` when the message waits in the queue (the session works,
 * or held messages go first); `held` when it was not sent because that many messages are held and
 * the user has not chosen what happens to them (decision 2.1 of #15).
 */
export type SendOutcome = { ok: true; queued?: true } | { ok: false; error: string; held?: number };

/**
 * How a Remove of a queued message ended; `item` names the message (the one asked for, or the
 * newest), so the chat editor ends the wait of that message only (SPEC-CHAT-05).
 */
export type QueueOutcome =
  { ok: true; item?: string } | { ok: false; error: string; item?: string };

/**
 * How an Edit of a queued message ended: its text goes back to the draft, and `context`, its files
 * and subagents as checked copies (`ActionDeps.restore`), to the chips row (SPEC-CHAT-05, -09,
 * #194); never set when it had none. `warning`: it is not certain the message was removed (it may
 * have been sent), the user is told; text and chips come back all the same. A message whose
 * attachments cannot all come back is refused (`restorableAttachments`).
 */
export type EditOutcome =
  | { ok: true; text: string; item: string; context?: ContextItem[]; warning?: string }
  | { ok: false; error: string; item?: string };

/**
 * The check of the files and subagents of a queued message before Edit removes it (SPEC-CHAT-09,
 * #194): `recheckContext` of chat/contextCommands.ts, the check of an add on disk.
 */
export type ContextRestorer = (items: readonly ContextItem[]) => Promise<ContextRecheck>;

/** What the actions need of the API client. */
export type ActionClient = Pick<
  ApiClient,
  | 'prompt'
  | 'interrupt'
  | 'compact'
  | 'permissionRequests'
  | 'cancelInbox'
  | 'steerInbox'
  | 'inbox'
  | 'command'
> &
  /** A staged revert is made final before held messages go (SPEC-CHG-07, decision 12 of #16). */
  Partial<Pick<ApiClient, 'revertCommit'>>;

/** What the actions need of the session store (`SessionStore` has all of it). */
export interface ActionStore {
  session(id: string):
    | {
        outcome?: TurnOutcome;
        parentID?: string;
        time: { idle?: number };
        /** A staged revert (SPEC-CHG-07): its boundary, for a Retry after a wait (#354). */
        revert?: { messageID: string };
      }
    | undefined;
  serverStatus(id: string): ServerStatus;
  descendants(id: string): Descendant[];
  treeBusy(id: string): boolean;
  messages(sessionID: string): readonly Message[];
  /** The undelivered inbox items of the session, oldest first (SPEC-CHAT-05). */
  inbox(sessionID: string): readonly InboxItem[];
  /** Whether a chat editor has the session open: the store reduces its history only then. */
  isOpen(sessionID: string): boolean;
  /** Drops the inbox items `GET .../inbox` no longer lists, of `candidates` (SPEC-CHAT-05). */
  withdrawInbox(sessionID: string, candidates: readonly string[], rawListed: Json[]): void;
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  compactionOf(sessionID: string): 'ended' | 'failed' | undefined;
  permissions(): readonly { id: string; sessionID: string }[];
  withdrawPermissions(candidates: readonly string[], rawListed: Json[]): void;
  hasFlag(sessionID: string, flag: 'interrupted'): boolean;
  clearInterrupted(sessionID: string): void;
}

/**
 * What "Continue" sends to an interrupted session (SPEC-INST-07): English, whatever the language
 * of VS Code, as the prompt goes to the model; only the button's label is localized.
 */
export const CONTINUE_PROMPT = 'Continue where you left off.';

/** How many queued messages are removed at once ("Remove all", "Remove held and send"). */
export const QUEUE_REMOVE_CONCURRENCY = 4;

/**
 * How long an Edit waits for the event that says whether its item was removed or delivered (the
 * stream is not ordered with the response, #41); then it asks OpenCode for the inbox.
 */
export const EDIT_WAIT_MS = 5_000;

/**
 * The check of the context items of a message (chat/context.ts `prepareContext`, SPEC-CHAT-09):
 * the text to send, the files and the agents, or why they cannot go. `inline`: files with unsaved
 * changes go as text (a send), not by URI (a Retry sends what the message had).
 */
export type ContextPreparer = (
  text: string,
  items: readonly ContextItem[],
  options: { inline: boolean },
) => Promise<PreparedContext>;

export interface ActionDeps {
  store: ActionStore;
  /** The client of the running instance, if it is connected (`Connection.status`). */
  client(): ActionClient | undefined;
  log: { debug(message: string): void; warn(message: string): void };
  t: Translate;
  /** The display language (`env.language`), for the plural forms; English if not given. */
  language?: string;
  /** {@link EDIT_WAIT_MS}, shorter in the tests. */
  editWaitMs?: number;
  /** The check of context items; without it a message with items is refused. */
  context?: ContextPreparer;
  /**
   * The check of the files and subagents of a queued message that Edit puts back as chips
   * (SPEC-CHAT-05, #194); without it Edit refuses a message that has any.
   */
  restore?: ContextRestorer;
  /**
   * The revert calls on their way (SPEC-CHG-07, #354): a message, a command, a Retry, a Continue,
   * held messages and a compaction wait for one of their session before they go; without a gate
   * nothing waits.
   */
  revertGate?: RevertGate;
  /** {@link REVERT_WAIT_MS}, shorter in the tests. */
  revertWaitMs?: number;
  /** {@link SEND_MARK_MS}, shorter in the tests. */
  sendMarkMs?: number;
}

/** The body of a prompt: the text, the files by URI and the agents (SPEC-CHAT-05, -09). */
interface PromptParts {
  text: string;
  files?: { uri: string }[];
  agents?: { name: string }[];
}

const OK: ActionOutcome = { ok: true };

/** The key of a queued message in the sets of what is on its way. */
const queueKey = (sessionID: string, inboxID: string): string => `${sessionID}\n${inboxID}`;

/** `{item}` of an outcome about the message `id` the caller named, if it named one. */
const named = (id: string | undefined): { item?: string } => (id === undefined ? {} : { item: id });

/** OpenCode's error, or the network error, for the user and for the log (type only). */
function describe(error: unknown): { type: string; message: string } {
  if (error instanceof OpenCodeError) return { type: error.type, message: error.message };
  return { type: 'Error', message: error instanceof Error ? error.message : String(error) };
}

/** How long "Compact and retry" waits for the compaction before it gives up (SPEC-CHAT-16). */
export const COMPACTION_TIMEOUT_MS = 10 * 60_000;

/** Records that end the turn a failed answer belongs to: Retry does not look past them. */
const TURN_BOUNDARIES = new Set(['idle', 'synthetic']);

export class ChatActionRunner {
  private readonly cascade: CancelCascade;
  /** Listeners of {@link onDidChangeStopping}. */
  private readonly stoppingListeners = new Set<(sessionID: string) => void>();
  /**
   * What is on its way to a session: a message (send, Retry, Continue) or a compaction (Compact,
   * "Compact and retry"). One at a time; a second one is told which of the two it waits for.
   */
  private readonly sending = new Map<string, 'message' | 'compaction'>();
  /** The Stop on its way per session: a second Stop joins it. */
  private readonly cancels = new Map<string, Promise<ActionOutcome>>();
  /** The Edits and Removes on their way, per message (`queueKey`): a second one is refused. */
  private readonly queueBusy = new Set<string>();
  /**
   * Per session, the queued messages whose text an Edit gave back although its row stays (the
   * outcome was not certain and the list failed): a second Edit would give the text back again.
   * The value says whether its chips came back too (#194).
   */
  private readonly givenBack = new Map<string, Map<string, boolean>>();
  /** The sessions a "Remove all" is on its way for: a second one is refused. */
  private readonly removingAll = new Set<string>();
  /**
   * Per session, the queued messages a "Remove all" or "Remove held and send" removes or removed
   * (review 1 of #194): an Edit of one is refused, also when its check ended after the removal but
   * before the event. One whose removal failed leaves the set; the rest leave it with the inbox.
   */
  private readonly bulkRemoved = new Map<string, Set<string>>();
  /** Ends the waits of "Compact and retry", of Edit and of the sends' marks on dispose. */
  private readonly waits = new Set<() => void>();
  /**
   * Per session, the idle time the store showed right before a send that OpenCode took (a prompt,
   * a command, held messages steered), for `exclusive`: the gate keeps the send's mark until the
   * store shows the turn (SPEC-CHG-07, #354). One entry at most per session: one send at a time.
   */
  private readonly posted = new Map<string, number | undefined>();

  /** The display language, for the plural forms. */
  private get language(): string {
    return this.deps.language ?? 'en';
  }

  constructor(private readonly deps: ActionDeps) {
    this.cascade = new CancelCascade({
      store: deps.store,
      interrupt: async (sessionID) => {
        const client = deps.client();
        if (!client) throw new Error('not connected');
        await client.interrupt(sessionID);
      },
      relistPermissions: async (tree) => {
        const client = deps.client();
        if (!client) return;
        // Only what was known before the request: a request asked meanwhile stays.
        const sessions = new Set(tree);
        const known = deps.store
          .permissions()
          .filter((request) => sessions.has(request.sessionID))
          .map((request) => request.id);
        if (known.length === 0) return;
        deps.store.withdrawPermissions(known, await client.permissionRequests());
      },
      log: deps.log,
      changed: (sessionID) => this.stoppingChanged(sessionID),
    });
  }

  dispose(): void {
    this.cascade.dispose();
    for (const end of [...this.waits]) end();
    this.stoppingListeners.clear();
  }

  /**
   * SPEC-CHAT-07: a Stop of the session is under way, from the click or Escape until the cascade
   * and its 2 s re-check are over (SPEC-SUB-05), it failed, or a message was sent. The chat editor
   * shows "Stopping..." while this holds and the tree still works.
   */
  stopping(sessionID: string): boolean {
    return this.cancels.has(sessionID) || this.cascade.cancelling(sessionID);
  }

  /** Called when {@link stopping} of a session may have changed. */
  onDidChangeStopping(listener: (sessionID: string) => void): { dispose(): void } {
    this.stoppingListeners.add(listener);
    return { dispose: () => this.stoppingListeners.delete(listener) };
  }

  /**
   * SPEC-CHAT-07: the queued messages of the session that are held: those of a session that is
   * idle itself (stopped, so OpenCode keeps them until its next wake-up) or that a Stop is under
   * way for. Any message sent now would release them first; the user chooses (decision 2.1).
   */
  held(sessionID: string): InboxItem[] {
    const queued = queuedItems(this.deps.store.inbox(sessionID));
    if (queued.length === 0) return queued;
    const idle = this.deps.store.serverStatus(sessionID) === 'idle';
    return idle || this.stopping(sessionID) ? queued : [];
  }

  /**
   * SPEC-CHAT-05: `POST /api/session/{sessionID}/prompt` with the text, and the files and agents of
   * the context items, each checked again (SPEC-CHAT-09), only when connected. While the session
   * itself works the message is queued (`delivery: "queue"`), with its items: OpenCode delivers it as
   * its own turn after the running one. Subagents that still work in the background do not count:
   * OpenCode starts a parent turn, and they run on. While messages are held (after a Stop) the send
   * needs the user's choice (`held`, decision 2.1): `send` queues the message after them, so they go
   * first, in order; `remove` removes them first and sends nothing if one is not removed. Without a
   * choice nothing is sent and the outcome names how many are held. A context item that cannot go
   * refuses the send before anything else, so no held message is removed for a send that fails.
   */
  async send(
    sessionID: string,
    text: string,
    items: readonly ContextItem[] = [],
    held?: HeldChoice,
  ): Promise<SendOutcome> {
    const { t } = this.deps;
    if (text.trim() === '') return { ok: false, error: t('The message is empty.') };
    return this.deliver(sessionID, text, items, held, (client, parts, queued) =>
      this.prompt(client, sessionID, queued ? { ...parts, delivery: 'queue' } : parts, queued),
    );
  }

  /**
   * SPEC-CHAT-08: `POST /api/session/{sessionID}/command` with OpenCode's command `name`, `text` as
   * its argument (may be empty: `$ARGUMENTS` is empty, probe P4), and the files and agents of the
   * context items, checked again as a send's are (SPEC-CHAT-09). It goes as a send does: queued
   * (`delivery: "queue"`) while the session itself works or messages are held, which OpenCode keeps
   * as a queued item of the rendered text (probe P4; without `delivery` it would join the running
   * turn), and with the user's choice about held messages (SPEC-CHAT-07). The name and the text are
   * never logged.
   */
  async command(
    sessionID: string,
    name: string,
    text: string,
    items: readonly ContextItem[] = [],
    held?: HeldChoice,
  ): Promise<SendOutcome> {
    return this.deliver(sessionID, text, items, held, (client, parts, queued) =>
      this.runCommand(client, sessionID, { name, ...parts }, queued),
    );
  }

  /**
   * What a send and a command share (SPEC-CHAT-05, -07): the length, one at a time per session,
   * the connection, the context items, and the held messages; `post` sends it, `queued` while the
   * session itself works or held messages go first.
   */
  private async deliver(
    sessionID: string,
    text: string,
    items: readonly ContextItem[],
    held: HeldChoice | undefined,
    post: (client: ActionClient, parts: PromptParts, queued: boolean) => Promise<SendOutcome>,
  ): Promise<SendOutcome> {
    const { t, store } = this.deps;
    if (text.length > MAX_PROMPT_LENGTH) {
      return {
        ok: false,
        error: t('The message is too long: {0} characters at most.', MAX_PROMPT_LENGTH),
      };
    }
    return this.exclusive(sessionID, 'message', async (): Promise<SendOutcome> => {
      const ready = this.connected(
        sessionID,
        t('Not connected to OpenCode. Your message is kept.'),
      );
      if (!ready.ok) return ready.outcome;
      const { client } = ready;
      // SPEC-SUB-06, FR-SUB-07.4: a subagent that works takes no message. The page locks its input
      // box, but this is the host's own check: OpenCode never refuses it (a prompt to a working
      // child is steered into its turn, `probes-subagents-results` P4), and the page may not know
      // yet that the subagent works again.
      if (
        store.session(sessionID)?.parentID !== undefined &&
        store.serverStatus(sessionID) !== 'idle'
      ) {
        return {
          ok: false,
          error: t('The subagent is working. Send your message when it is done, or stop it first.'),
        };
      }
      const parts = await this.withContext(text, items, true);
      if ('ok' in parts) return parts;
      const waiting = this.held(sessionID);
      if (waiting.length > 0 && held === undefined) {
        return {
          ok: false,
          error: t('Messages are held in this session. Choose whether they are sent first.'),
          held: waiting.length,
        };
      }
      // A staged revert becomes final first (decision 12 of #16), before held messages are
      // removed: a commit that fails leaves them where they are. After a commit the message is
      // queued: the commit may wake the session (a waiting subagent result goes on), and the
      // stream tells it only after the answer (#41, U1); a queued prompt to an idle session runs.
      const commit = await this.commitRevert(client, sessionID);
      if (commit.refused) return commit.refused;
      const busy = commit.committed || store.serverStatus(sessionID) !== 'idle';
      if (waiting.length > 0 && held === 'remove') {
        const failed = await this.removeAll(
          client,
          sessionID,
          waiting.map((item) => item.id),
        );
        if (failed > 0) {
          return {
            ok: false,
            error: plural(
              waiting.length,
              {
                one: t(
                  '{0} of {1} held message was not removed, so the message was not sent.',
                  failed,
                  waiting.length,
                ),
                other: t(
                  '{0} of {1} held messages were not removed, so the message was not sent.',
                  failed,
                  waiting.length,
                ),
              },
              this.language,
            ),
          };
        }
        return post(client, parts, busy);
      }
      // Held messages go first: a queued prompt delivers them, oldest first, then itself (probe
      // "a queued prompt after an interrupt"); a steered one would go before them.
      return post(client, parts, waiting.length > 0 || busy);
    });
  }

  /**
   * SPEC-CHG-07, decision 12 of #16: a staged revert becomes final before anything is sent from
   * the chat editor. A prompt makes it final by itself (P7), but held messages steered after a Stop
   * run with the revert still staged, and the model would see the reverted messages; so the
   * extension makes it final first, for prompts, commands, held messages and a compaction alike.
   * Nothing to do while the session works (OpenCode refuses a revert then) or without a staged
   * revert. `refused`: the outcome that stops the send; `committed`: a commit happened.
   */
  private async commitRevert(
    client: ActionClient,
    sessionID: string,
  ): Promise<{ refused?: ActionOutcome; committed: boolean }> {
    const { t, store, log } = this.deps;
    const none = { committed: false };
    if (store.session(sessionID)?.revert === undefined || !client.revertCommit) return none;
    if (store.serverStatus(sessionID) !== 'idle') return none;
    try {
      await client.revertCommit(sessionID);
      log.debug(`Made the revert of session ${sessionID} final before a send`);
      return { committed: true };
    } catch (error) {
      const { type, message } = describe(error);
      log.warn(`Making a revert final failed: ${safeType(type)}`);
      return {
        committed: false,
        refused: {
          ok: false,
          error: t(
            'The revert could not be made final, so nothing was sent. OpenCode reported: {0}',
            notifyText(message),
          ),
        },
      };
    }
  }

  /** SPEC-CHAT-08: runs OpenCode's command; `queued`: with `delivery: "queue"`. */
  private async runCommand(
    client: ActionClient,
    sessionID: string,
    body: PromptParts & { name: string },
    queued: boolean,
  ): Promise<SendOutcome> {
    const { t } = this.deps;
    // A command the user runs is wanted: a cancel still watching the session lets it run.
    this.cascade.endWatch(sessionID);
    const idleBefore = this.deps.store.session(sessionID)?.time.idle;
    try {
      await client.command(sessionID, queued ? { ...body, delivery: 'queue' } : body);
      this.posted.set(sessionID, idleBefore);
      this.deps.store.clearInterrupted(sessionID);
      return queued ? { ok: true, queued: true } : OK;
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Running a command failed: ${safeType(type)}`);
      return {
        ok: false,
        error: t('The command was not run. OpenCode reported: {0}', notifyText(message)),
      };
    }
  }

  /**
   * The prompt of `text` with context items (SPEC-CHAT-09): checked by `ActionDeps.context`; without
   * items the text alone. Logs the count, never a path.
   */
  private async withContext(
    text: string,
    items: readonly ContextItem[],
    inline: boolean,
  ): Promise<PromptParts | ActionOutcome> {
    if (items.length === 0) return { text };
    const { t, context } = this.deps;
    if (!context) return { ok: false, error: t('Context items cannot be sent from here.') };
    const prepared = await context(text, items, { inline });
    if (!prepared.ok) {
      this.deps.log.debug(`A message with ${String(items.length)} context items was not sent`);
      return { ok: false, error: prepared.error };
    }
    return {
      text: prepared.text,
      ...(prepared.files.length > 0 ? { files: prepared.files } : {}),
      ...(prepared.agents.length > 0 ? { agents: prepared.agents } : {}),
    };
  }

  /**
   * SPEC-INST-07 "Continue": sends {@link CONTINUE_PROMPT} to a session marked interrupted,
   * through the same path as any message: it runs under the session's approval mode as it is,
   * which Continue never changes. A session that is no longer interrupted (Continue pressed
   * twice, or a message sent meanwhile) gets nothing.
   */
  async continueInterrupted(sessionID: string): Promise<ActionOutcome> {
    const { t, store } = this.deps;
    if (!store.hasFlag(sessionID, 'interrupted')) {
      return { ok: false, error: t('This session is not interrupted.') };
    }
    // A subagent is continued by its parent: its own turn would run outside the parent's.
    if (store.session(sessionID)?.parentID !== undefined) {
      return { ok: false, error: t('Continue the main session; its subagents go on from there.') };
    }
    return this.exclusive(sessionID, 'message', async () => {
      const ready = this.ready(
        sessionID,
        t('Not connected to OpenCode. Continue once it is connected again.'),
      );
      if (!ready.ok) return ready.outcome;
      if (!store.hasFlag(sessionID, 'interrupted')) return OK;
      return this.prompt(ready.client, sessionID, { text: CONTINUE_PROMPT });
    });
  }

  /** SPEC-CHAT-07, SPEC-SUB-05: the session and its working subagents stop. */
  cancel(sessionID: string): Promise<ActionOutcome> {
    // Escape twice, or two Stop buttons: one cascade.
    const running = this.cancels.get(sessionID);
    if (running) return running;
    // Nothing to stop: not "stopping" for a moment either (no "Stopping..." and no Stop that
    // flashes in the input toolbar, issue 219), and no watch that would stop the next turn.
    if (!this.deps.client()) {
      return Promise.resolve({ ok: false, error: this.deps.t('Not connected to OpenCode.') });
    }
    if (!this.deps.store.treeBusy(sessionID)) return Promise.resolve(OK);
    const cancel = this.runCancel(sessionID).finally(() => {
      this.cancels.delete(sessionID);
      this.stoppingChanged(sessionID);
    });
    this.cancels.set(sessionID, cancel);
    this.stoppingChanged(sessionID);
    return cancel;
  }

  /**
   * SPEC-CHAT-05 "Remove" of a queued or held message (`DELETE .../inbox/{inboxID}`): it is never
   * delivered, unless OpenCode delivered it already (then the call changes nothing, probe P3).
   * Without an ID, the newest queued message. One Edit or Remove per message at a time: a second
   * one while the first is on its way is refused. The outcome names the message.
   */
  async removeQueued(sessionID: string, inboxID: string | undefined): Promise<QueueOutcome> {
    const { t } = this.deps;
    const client = this.deps.client();
    if (!client) return { ok: false, error: t('Not connected to OpenCode.'), ...named(inboxID) };
    const item = this.queuedItem(sessionID, inboxID);
    if (!item) {
      return { ok: false, error: t('This message is no longer queued.'), ...named(inboxID) };
    }
    const key = queueKey(sessionID, item.id);
    if (this.queueBusy.has(key)) {
      return {
        ok: false,
        error: t('This message is already being edited or removed.'),
        item: item.id,
      };
    }
    this.queueBusy.add(key);
    try {
      await client.cancelInbox(sessionID, item.id);
      // A removal that came too late is 204 as well (probe P3): if the message is in the history
      // already, it was sent, and "removed" would be wrong.
      if (this.deps.store.messages(sessionID).some((message) => message.id === item.id)) {
        return {
          ok: false,
          error: t('The message was sent before it could be removed.'),
          item: item.id,
        };
      }
      return { ok: true, item: item.id };
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Removing a queued message failed: ${type}`);
      return {
        ok: false,
        error: t('The queued message was not removed. OpenCode reported: {0}', message),
        item: item.id,
      };
    } finally {
      this.queueBusy.delete(key);
    }
  }

  /**
   * SPEC-CHAT-05 "Remove all": every queued or held message of the session, at most
   * {@link QUEUE_REMOVE_CONCURRENCY} at a time; a partial failure says how many stayed. A second
   * "Remove all" while the first is on its way is refused, so the limit holds.
   */
  async removeAllQueued(sessionID: string): Promise<ActionOutcome> {
    const { t } = this.deps;
    const client = this.deps.client();
    if (!client) return { ok: false, error: t('Not connected to OpenCode.') };
    if (this.removingAll.has(sessionID)) {
      return { ok: false, error: t('The queued messages are already being removed.') };
    }
    const ids = queuedItems(this.deps.store.inbox(sessionID)).map((item) => item.id);
    if (ids.length === 0) return { ok: false, error: t('There are no queued messages.') };
    this.removingAll.add(sessionID);
    try {
      const failed = await this.removeAll(client, sessionID, ids);
      if (failed === 0) return OK;
      return {
        ok: false,
        error: plural(
          ids.length,
          {
            one: t('{0} of {1} queued message was not removed.', failed, ids.length),
            other: t('{0} of {1} queued messages were not removed.', failed, ids.length),
          },
          this.language,
        ),
      };
    } finally {
      this.removingAll.delete(sessionID);
    }
  }

  /**
   * SPEC-CHAT-05 "Edit" (F3 of #15): OpenCode cannot change an item, so Edit removes it and gives
   * back its text for the draft, and its files and subagents for the chips row (#194). Before
   * anything is removed, each of them is checked again as an add is (`restore`): they come from
   * OpenCode's inbox, which any client may have filled, and become grants of the chat editor. A
   * message with an attachment that cannot come back (`restorableAttachments`: a skill, an inline
   * or `http` file, a range it would widen, more than the store kept or than 100) or that fails the
   * check is refused and stays (it can be removed); only the checked copies go back. So is one a
   * "Remove all" took (`bulkRemoved`). One Edit or Remove per message at a time. The text is given
   * back unless the message is confirmed
   * still queued (its removal failed and `GET .../inbox` lists it) or confirmed delivered (the
   * history has the user message of the same ID). A removal can come too late: `DELETE` of a
   * delivered item is 204 as well, without an event (probe P3). So Edit waits for the item to leave
   * the inbox, which tells the two apart by the history. After {@link EDIT_WAIT_MS} without the
   * event, or after a failed removal, it asks OpenCode for the inbox; when that says the item is
   * gone, the store drops it (its event was missed), and when it fails the outcome is uncertain: the
   * text is given back with a `warning`. Without an ID, the newest queued message. `room`: how many
   * chips the chips row can still take (the chat editor's last saved state, review 1): asked again
   * right before the `DELETE`, so chips added during the check count; a message with more
   * attachments than that is refused and stays. Without it, no limit but `MAX_CONTEXT_ITEMS`.
   */
  async editQueued(
    sessionID: string,
    inboxID: string | undefined,
    room?: () => number,
  ): Promise<EditOutcome> {
    const { t } = this.deps;
    const client = this.deps.client();
    if (!client) return { ok: false, error: t('Not connected to OpenCode.'), ...named(inboxID) };
    const item = this.queuedItem(sessionID, inboxID);
    if (!item) {
      return { ok: false, error: t('This message is no longer queued.'), ...named(inboxID) };
    }
    if (attachmentCount(item) > MAX_CONTEXT_ITEMS) {
      return {
        ok: false,
        error: t(
          'A message with more than {0} attachments can only be removed, not edited.',
          MAX_CONTEXT_ITEMS.toLocaleString(),
        ),
        item: item.id,
      };
    }
    const restorable = restorableAttachments(item);
    if (restorable === undefined) return { ok: false, error: this.notRestorable(), item: item.id };
    const given = this.wasGivenBack(sessionID, item.id);
    if (given !== undefined) {
      return {
        ok: false,
        error: given
          ? t(
              'The text and attachments of this message are already in the input box. Remove the message, or wait until it is gone.',
            )
          : t(
              'The text of this message is already in the input box. Remove the message, or wait until it is gone.',
            ),
        item: item.id,
      };
    }
    const key = queueKey(sessionID, item.id);
    const busy = {
      ok: false as const,
      error: t('This message is already being edited or removed.'),
      item: item.id,
    };
    if (this.queueBusy.has(key) || this.isBulkRemoved(sessionID, item.id)) return busy;
    const full = () =>
      room !== undefined && restorable.length > 0 && restorable.length > room()
        ? {
            ok: false as const,
            error: t(
              'The input box would have too many context items: {0} at most.',
              MAX_CONTEXT_ITEMS.toLocaleString(),
            ),
            item: item.id,
          }
        : undefined;
    const before = full();
    if (before) return before;
    this.queueBusy.add(key);
    try {
      if (restorable.length === 0) return await this.edit(client, sessionID, item, []);
      // Checked before the DELETE, which cannot be undone: a failure leaves the message queued.
      const checked = await this.restoreContext(restorable);
      if (!checked.ok) return { ok: false, error: checked.error, item: item.id };
      // The check takes a while: the message may have gone (sent, or removed elsewhere, also by a
      // "Remove all" whose event has not come yet), the connection with it, or the row may have
      // filled up; then nothing is removed and nothing comes back.
      const now = this.deps.client();
      if (!now) return { ok: false, error: t('Not connected to OpenCode.'), item: item.id };
      if (!this.queuedItem(sessionID, item.id)) {
        return { ok: false, error: t('This message is no longer queued.'), item: item.id };
      }
      if (this.isBulkRemoved(sessionID, item.id)) return busy;
      const after = full();
      if (after) return after;
      return await this.edit(now, sessionID, item, checked.items);
    } finally {
      this.queueBusy.delete(key);
    }
  }

  /** The refusal of an Edit whose attachments cannot all come back as chips (#194). */
  private notRestorable(): string {
    return this.deps.t(
      'A message with skills or with files from outside the workspace can only be removed, not edited.',
    );
  }

  /**
   * The files and subagents of a queued message, checked again as an add is (`restore`, SPEC-CHAT-09,
   * #194): the checked copies, in order, only when every one passed; else the error, which names the
   * first that failed. Without `restore` none can come back.
   */
  private async restoreContext(
    items: readonly ContextItem[],
  ): Promise<{ ok: true; items: ContextItem[] } | { ok: false; error: string }> {
    const { t, restore, log } = this.deps;
    if (!restore) return { ok: false, error: this.notRestorable() };
    let checked: ContextRecheck;
    try {
      checked = await restore(items);
    } catch (error) {
      log.warn(`Checking the attachments of a queued message failed: ${describe(error).type}`);
      return {
        ok: false,
        error: t('The attachments of this message could not be checked. It stays in the queue.'),
      };
    }
    const [first] = checked.failed;
    if (first !== undefined) {
      log.debug(`Edit: ${String(checked.failed.length)} attachments failed the check`);
      return {
        ok: false,
        error:
          checked.failed.length === 1
            ? t('{0} The message stays in the queue.', first.error)
            : t(
                '{0} attachments did not pass the check; the message stays in the queue. The first: {1}',
                checked.failed.length.toLocaleString(),
                first.error,
              ),
      };
    }
    // Each one passed, once and in order; anything else grants nothing.
    const { moved } = checked;
    const whole =
      moved.length === items.length &&
      moved.every((one, index) => {
        const asked = items[index];
        return asked !== undefined && contextKey(one.from) === contextKey(asked);
      });
    if (!whole) return { ok: false, error: this.notRestorable() };
    return { ok: true, items: moved.map((one) => one.item) };
  }

  private async edit(
    client: ActionClient,
    sessionID: string,
    item: InboxItem,
    context: ContextItem[],
  ): Promise<EditOutcome> {
    const { t, store, log } = this.deps;
    // Watched from before the call: the event may come before its response.
    const watch = this.whenGone(sessionID, item.id, this.deps.editWaitMs ?? EDIT_WAIT_MS);
    // While the chat editor is closed the store still applies the session's inbox events, but a
    // delivered event adds no history entry (only an open session keeps messages), and a resync
    // drops the history it had. So once the item has left the inbox, a store change seen while
    // closed (its leaving, a later resync) can hide its delivery, also when the editor is open again
    // by the end: its history may not have landed. Before it leaves, a closed editor hides nothing:
    // a delivery while open again adds the history entry.
    let left = false;
    let blindChange = false;
    const closedWatch = store.onDidChange(() => {
      left ||= !store.inbox(sessionID).some((each) => each.id === item.id);
      if (left && !store.isOpen(sessionID)) blindChange = true;
    });
    let failure: string | undefined;
    try {
      await client.cancelInbox(sessionID, item.id);
    } catch (error) {
      const { type, message } = describe(error);
      log.warn(`Removing a queued message to edit it failed: ${type}`);
      failure = message;
      watch.cancel();
    }
    const waited = await watch.done;
    closedWatch.dispose();
    // A closed editor, or one that was closed while the item left or after, cannot see a delivery
    // (SPEC-CHAT-05): an empty inbox then says nothing. Only the list, and a history that shows the
    // message, can tell; what they cannot tell is told to the user.
    const blind = blindChange || !store.isOpen(sessionID);
    let confirmed = !blind && waited && failure === undefined;
    // An event may have come meanwhile, also after a failed call or after the wait ended.
    if (!confirmed && !blind) {
      confirmed = !store.inbox(sessionID).some((each) => each.id === item.id);
    }
    let warning: string | undefined;
    if (!confirmed) {
      let listed: Json[] | undefined;
      try {
        listed = await client.inbox(sessionID);
      } catch (error) {
        log.warn(`Listing the queued messages after an edit failed: ${describe(error).type}`);
      }
      if (listed?.some((raw) => isRecord(raw) && raw.id === item.id)) {
        // Confirmed still queued: nothing goes back, or it would be sent twice.
        return {
          ok: false,
          item: item.id,
          error:
            failure === undefined
              ? t('The queued message was not removed.')
              : t('The queued message was not removed. OpenCode reported: {0}', failure),
        };
      }
      // Gone from OpenCode without the event: the row goes now (an older list never adds one).
      if (listed) store.withdrawInbox(sessionID, [item.id], listed);
      // Neither confirmed removed nor confirmed delivered: the text (and the chips) go back, and the
      // user hears it; with chips, that a send may send them twice (review 1 of #194).
      warning =
        context.length > 0
          ? t(
              'It is not certain that the queued message was removed, it may have been sent. Its text and attachments are in the input box: check them before you send, or they may go twice.',
            )
          : t(
              'It is not certain that the queued message was removed, it may have been sent. Its text is in the input box.',
            );
      // The row may stay (the list failed): a second Edit would give the text back again.
      if (store.inbox(sessionID).some((each) => each.id === item.id)) {
        this.rememberGivenBack(sessionID, item.id, context.length > 0);
      }
    }
    if (store.messages(sessionID).some((message) => message.id === item.id)) {
      return {
        ok: false,
        item: item.id,
        error: t('The message was sent before it could be edited.'),
      };
    }
    const text = item.text ?? '';
    return {
      ok: true,
      text,
      item: item.id,
      ...(context.length > 0 ? { context } : {}),
      ...(warning === undefined ? {} : { warning }),
    };
  }

  /**
   * SPEC-CHAT-07 "Send queue now" (owner decision 2026-12-06, probe P1): steers the oldest held
   * message (`PATCH .../inbox/{inboxID}` `{delivery: "steer"}`). OpenCode then delivers it and every
   * other held message, oldest first, one turn each: one item cannot be sent alone. Only while the
   * session is idle and no Stop is under way.
   */
  async sendQueueNow(sessionID: string): Promise<ActionOutcome> {
    const { t, store } = this.deps;
    return this.exclusive(sessionID, 'message', async () => {
      const ready = this.connected(sessionID, t('Not connected to OpenCode.'));
      if (!ready.ok) return ready.outcome;
      if (this.stopping(sessionID)) {
        return { ok: false, error: t('The session is still stopping. Try again once it stopped.') };
      }
      if (store.serverStatus(sessionID) !== 'idle') {
        return {
          ok: false,
          error: t('OpenCode is working on this session; the queue is sent after the answer.'),
        };
      }
      const first = this.held(sessionID)[0];
      if (!first) return { ok: false, error: t('There are no held messages.') };
      // A steered held message would run with a staged revert still staged (P7): final first.
      const { refused } = await this.commitRevert(ready.client, sessionID);
      if (refused) return refused;
      // The user wants them now: a cancel still watching the session lets the execution run.
      this.cascade.endWatch(sessionID);
      const idleBefore = store.session(sessionID)?.time.idle;
      try {
        await ready.client.steerInbox(sessionID, first.id);
        this.posted.set(sessionID, idleBefore);
        this.deps.store.clearInterrupted(sessionID);
        return OK;
      } catch (error) {
        const { type, message } = describe(error);
        this.deps.log.warn(`Sending the held messages failed: ${type}`);
        if (error instanceof OpenCodeError && error.status === 409) {
          return { ok: false, error: t('The held messages were already sent or removed.') };
        }
        return {
          ok: false,
          error: t('The held messages were not sent. OpenCode reported: {0}', message),
        };
      }
    });
  }

  /**
   * SPEC-CHAT-16 "Retry": the user message of the failed answer is sent again as a new prompt.
   * Without a message, the last failed answer of the session.
   */
  async retry(sessionID: string, messageID: string | undefined): Promise<ActionOutcome> {
    const found = this.retryMessage(sessionID, messageID);
    if (!('kind' in found)) return found;
    return this.exclusive(sessionID, 'message', async () => {
      const ready = this.ready(sessionID, this.notConnectedRetry());
      if (!ready.ok) return ready.outcome;
      const message = this.retryAfterWait(sessionID, messageID);
      if (!('kind' in message)) return message;
      const parts = await this.resent(message);
      if ('ok' in parts) return parts;
      return this.prompt(ready.client, sessionID, parts);
    });
  }

  /**
   * The prompt of a user message sent again (SPEC-CHAT-16, F11): its text, and its files and agents,
   * checked again as a send's are, but by URI: OpenCode reads the files as they are now.
   */
  private resent(message: UserMessage): Promise<PromptParts | ActionOutcome> {
    return this.withContext(message.text, storedContextItems(message.files, message.agents), false);
  }

  /**
   * SPEC-SES-02 Compact (FR-SES-06): a manual compaction of the session, which runs in an
   * execution of its own, and the answer once it has ended. Refused while the session or one of its
   * subagents works (a steered item would wait in the inbox until the turn ends: probed in
   * `probes-session-manage`), and while a send or another compaction is on its way. A failed or
   * stopped compaction says so.
   */
  async compact(sessionID: string): Promise<ActionOutcome> {
    const { t } = this.deps;
    return this.exclusive(sessionID, 'compaction', () =>
      this.compactNow(sessionID, t('The session was not compacted.')),
    );
  }

  /**
   * SPEC-CHAT-16 "Compact and retry" of a context overflow: a manual compaction, and once it has
   * ended well, the message again. A failed or stopped compaction sends nothing and says so. It
   * waits for the subagents too: no probe shows a compaction while they work.
   */
  async compactAndRetry(sessionID: string, messageID: string | undefined): Promise<ActionOutcome> {
    const { t } = this.deps;
    const found = this.retryMessage(sessionID, messageID);
    if (!('kind' in found)) return found;
    return this.exclusive(sessionID, 'compaction', async () => {
      const ready = this.ready(sessionID, this.notConnectedRetry(), true);
      if (!ready.ok) return ready.outcome;
      const message = this.retryAfterWait(sessionID, messageID);
      if (!('kind' in message)) return message;
      // Files that cannot go again stop it before the compaction; they are checked again after it.
      const before = await this.resent(message);
      if ('ok' in before) return before;
      const compacted = await this.compactNow(
        sessionID,
        t('The session was not compacted, so the message was not sent again.'),
      );
      if (!compacted.ok) return compacted;
      const after = this.ready(sessionID, this.notConnectedRetry());
      if (!after.ok) return after.outcome;
      const parts = await this.resent(message);
      if ('ok' in parts) return parts;
      return this.prompt(after.client, sessionID, parts);
    });
  }

  /** The compaction of `compact` and `compactAndRetry`; `failed` is what a failed one says. */
  private async compactNow(sessionID: string, failed: string): Promise<ActionOutcome> {
    const { t, store } = this.deps;
    const ready = this.ready(sessionID, this.notConnectedRetry(), true);
    if (!ready.ok) return ready.outcome;
    // A staged revert becomes final first, as before a send (decision 12 of #16): the summary
    // must not take in the reverted messages.
    const { refused } = await this.commitRevert(ready.client, sessionID);
    if (refused) return refused;
    const idleBefore = store.session(sessionID)?.time.idle;
    // The compaction is wanted like a message: a cancel still watching lets it run.
    this.cascade.endWatch(sessionID);
    try {
      await ready.client.compact(sessionID);
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Compacting a session failed: ${safeType(type)}`);
      return {
        ok: false,
        error: t('The session was not compacted. OpenCode reported: {0}', notifyText(message)),
      };
    }
    const compacted = await this.compaction(sessionID, idleBefore);
    if (compacted === 'gone') return { ok: false, error: t('This session was deleted.') };
    if (compacted === 'timeout') {
      // It goes on in OpenCode: the chat editor says "Compacting..." until it ends.
      this.deps.log.warn('Compacting a session takes long: not waiting any longer');
      return { ok: false, error: t('Compaction is taking long; it goes on in OpenCode.') };
    }
    if (compacted === 'failed') {
      this.deps.log.warn('Compacting a session failed: the compaction did not end well');
      return { ok: false, error: failed };
    }
    return OK;
  }

  private async runCancel(sessionID: string): Promise<ActionOutcome> {
    const { t } = this.deps;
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

  private stoppingChanged(sessionID: string): void {
    for (const listener of [...this.stoppingListeners]) listener(sessionID);
  }

  /**
   * One message or compaction at a time per session: a second one while the first is on its way is
   * refused, with the name of what is under way.
   */
  private async exclusive<T extends ActionOutcome>(
    sessionID: string,
    kind: 'message' | 'compaction',
    run: () => Promise<T>,
  ): Promise<T | ActionOutcome> {
    const underway = this.sending.get(sessionID);
    if (underway !== undefined) {
      const { t } = this.deps;
      return {
        ok: false,
        error:
          underway === 'compaction'
            ? t('A compaction of this session is already on its way.')
            : t('A message to this session is already on its way.'),
      };
    }
    this.sending.set(sessionID, kind);
    let release: (() => void) | undefined;
    try {
      // A revert call of the session that still runs, or whose outcome is not known yet, is waited
      // for, with the slot taken: a second message meanwhile is refused as above. OpenCode would
      // admit a prompt now and start its turn on the history before the revert (#354); after the
      // wait the message sees the revert, which the commit before the send makes final. From the
      // end of the wait until OpenCode has answered, and on until the store shows the turn
      // (`keepUntilWorking`), the gate refuses a revert call in turn.
      const { revertGate, revertWaitMs, log, t } = this.deps;
      if (revertGate) {
        release = await revertGate.acquire(sessionID, revertWaitMs ?? REVERT_WAIT_MS);
        if (!release) {
          // Only held: no call runs any more, but the outcome of one is not known yet.
          const held = !revertGate.calling(sessionID);
          log.warn(
            held
              ? `The outcome of a revert of session ${sessionID} is not known: not sending after waiting for it`
              : `A revert of session ${sessionID} still runs: not sending after waiting for it`,
          );
          return {
            ok: false,
            error: held
              ? t(
                  'The outcome of a revert of this session is not known yet. Try again once it is clear (2 minutes at most).',
                )
              : t('A revert of this session is still running. Try again once it has finished.'),
          };
        }
      }
      return await run();
    } finally {
      const posted = this.posted.has(sessionID);
      const idleBefore = this.posted.get(sessionID);
      this.posted.delete(sessionID);
      if (release && posted) this.keepUntilWorking(sessionID, idleBefore, release);
      else release?.();
      this.sending.delete(sessionID);
    }
  }

  /**
   * SPEC-CHG-07 (#354): OpenCode took a send (a prompt answers with the inbox item), but the store
   * learns of the turn only from the stream, after that answer; until then the planner's own check
   * (`treeBusy`) would let a revert call through. So the send's mark stays until the store shows
   * the session working, or a new idle time (the turn ran and ended already), or the session gone,
   * {@link SEND_MARK_MS} at most, and on dispose. A send that failed frees the mark at once.
   */
  private keepUntilWorking(
    sessionID: string,
    idleBefore: number | undefined,
    release: () => void,
  ): void {
    const { store, sendMarkMs } = this.deps;
    const working = (): boolean => {
      const session = store.session(sessionID);
      return (
        session === undefined ||
        store.serverStatus(sessionID) !== 'idle' ||
        session.time.idle !== idleBefore
      );
    };
    if (working()) {
      release();
      return;
    }
    let end: () => void = () => undefined;
    const subscription = store.onDidChange(() => {
      if (working()) end();
    });
    const timer = setTimeout(() => end(), sendMarkMs ?? SEND_MARK_MS);
    const stop = (): void => {
      end = () => undefined;
      subscription.dispose();
      clearTimeout(timer);
      this.waits.delete(stop);
      release();
    };
    end = stop;
    this.waits.add(stop);
  }

  private async prompt(
    client: ActionClient,
    sessionID: string,
    body: PromptParts & { delivery?: 'queue' },
    queued = false,
  ): Promise<SendOutcome> {
    const { t } = this.deps;
    // A message the user sends is wanted: a cancel still watching the session lets it run.
    this.cascade.endWatch(sessionID);
    const idleBefore = this.deps.store.session(sessionID)?.time.idle;
    try {
      await client.prompt(sessionID, body);
      this.posted.set(sessionID, idleBefore);
      // Any new message clears "Interrupted" (SPEC-INST-07), at once: its events come later, and
      // a second Continue meanwhile must not send again.
      this.deps.store.clearInterrupted(sessionID);
      return queued ? { ok: true, queued: true } : OK;
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Sending a message failed: ${type}`);
      return { ok: false, error: t('The message was not sent. OpenCode reported: {0}', message) };
    }
  }

  /**
   * Removes the items `ids` of the session's inbox, {@link QUEUE_REMOVE_CONCURRENCY} at a time;
   * resolves how many calls failed. An item delivered meanwhile is no failure (204, probe P3).
   */
  private async removeAll(
    client: ActionClient,
    sessionID: string,
    ids: readonly string[],
  ): Promise<number> {
    let next = 0;
    let failed = 0;
    let firstError: string | undefined;
    // An Edit of one of them, also one whose check is on its way, gives nothing back (#194).
    const taken = this.bulkRemoved.get(sessionID) ?? new Set<string>();
    for (const id of ids) taken.add(id);
    this.bulkRemoved.set(sessionID, taken);
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        if (id === undefined) return;
        try {
          await client.cancelInbox(sessionID, id);
        } catch (error) {
          failed++;
          firstError ??= describe(error).type;
          // Still queued: it can be edited again.
          taken.delete(id);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(QUEUE_REMOVE_CONCURRENCY, ids.length) }, worker),
    );
    if (firstError !== undefined) {
      this.deps.log.warn(
        `Removing queued messages failed for ${String(failed)} of ${String(ids.length)}: ${firstError}`,
      );
    }
    return failed;
  }

  /** Undefined if no Edit gave the message back; else whether its chips came back too. */
  private wasGivenBack(sessionID: string, inboxID: string): boolean | undefined {
    const given = this.givenBack.get(sessionID);
    if (!given) return undefined;
    // What left the inbox needs no memory any more.
    const inbox = new Set(this.deps.store.inbox(sessionID).map((item) => item.id));
    for (const id of given.keys()) if (!inbox.has(id)) given.delete(id);
    if (given.size === 0) this.givenBack.delete(sessionID);
    return given.get(inboxID);
  }

  private rememberGivenBack(sessionID: string, inboxID: string, chips: boolean): void {
    const given = this.givenBack.get(sessionID) ?? new Map<string, boolean>();
    given.set(inboxID, chips);
    this.givenBack.set(sessionID, given);
  }

  /** Whether a bulk removal took the message (`bulkRemoved`), as long as the inbox lists it. */
  private isBulkRemoved(sessionID: string, inboxID: string): boolean {
    const taken = this.bulkRemoved.get(sessionID);
    if (!taken) return false;
    const inbox = new Set(this.deps.store.inbox(sessionID).map((item) => item.id));
    for (const id of taken) if (!inbox.has(id)) taken.delete(id);
    if (taken.size === 0) this.bulkRemoved.delete(sessionID);
    return taken.has(inboxID);
  }

  /** The queued message `inboxID` of the session, or without an ID its newest one. */
  private queuedItem(sessionID: string, inboxID: string | undefined): InboxItem | undefined {
    const queued = queuedItems(this.deps.store.inbox(sessionID));
    return inboxID === undefined ? queued.at(-1) : queued.find((item) => item.id === inboxID);
  }

  /**
   * Resolves true once the item has left the session's inbox in the store (delivered or removed),
   * false after `ms`, on dispose or on `cancel`.
   */
  private whenGone(
    sessionID: string,
    inboxID: string,
    ms: number,
  ): { done: Promise<boolean>; cancel(): void } {
    const { store } = this.deps;
    let end: (gone: boolean) => void = () => undefined;
    const done = new Promise<boolean>((resolve) => {
      const subscription = store.onDidChange(() => {
        if (!store.inbox(sessionID).some((item) => item.id === inboxID)) end(true);
      });
      const timer = setTimeout(() => end(false), ms);
      const stop = () => end(false);
      this.waits.add(stop);
      end = (gone) => {
        subscription.dispose();
        clearTimeout(timer);
        this.waits.delete(stop);
        resolve(gone);
      };
    });
    return { done, cancel: () => end(false) };
  }

  private notConnectedRetry(): string {
    return this.deps.t('Not connected to OpenCode. Retry once it is connected again.');
  }

  /**
   * Waits until the execution the compaction runs in has ended (a new idle time): `done` if it
   * succeeded without a failed compaction. A lost connection, a deleted session, a dispose or
   * {@link COMPACTION_TIMEOUT_MS} (`timeout`: the compaction may still end well) end the wait too.
   */
  private compaction(
    sessionID: string,
    idleBefore: number | undefined,
  ): Promise<'done' | 'failed' | 'gone' | 'timeout'> {
    const { store } = this.deps;
    return new Promise((resolve) => {
      const check = () => {
        const record = store.session(sessionID);
        if (!record) return end('gone');
        if (!this.deps.client()) return end('failed');
        if (store.serverStatus(sessionID) !== 'idle' || record.time.idle === idleBefore) return;
        end(
          record.outcome === 'succeeded' && store.compactionOf(sessionID) !== 'failed'
            ? 'done'
            : 'failed',
        );
      };
      const stop = () => end('failed');
      const subscription = store.onDidChange(check);
      const timer = setTimeout(() => end('timeout'), COMPACTION_TIMEOUT_MS);
      this.waits.add(stop);
      const end = (outcome: 'done' | 'failed' | 'gone' | 'timeout') => {
        subscription.dispose();
        clearTimeout(timer);
        this.waits.delete(stop);
        resolve(outcome);
      };
      check();
    });
  }

  /** Whether the session can take a message at all: connected, and the session not deleted. */
  private connected(
    sessionID: string,
    notConnected: string,
  ): { ok: true; client: ActionClient } | { ok: false; outcome: ActionOutcome } {
    const client = this.deps.client();
    if (!client) return { ok: false, outcome: { ok: false, error: notConnected } };
    if (this.deps.store.session(sessionID) === undefined) {
      return { ok: false, outcome: { ok: false, error: this.deps.t('This session was deleted.') } };
    }
    return { ok: true, client };
  }

  /**
   * Whether the session can take a message now that is not queued (Retry, Continue, a compaction).
   * `tree`: its subagents must be idle too (a compaction, SPEC-CHAT-16).
   */
  private ready(
    sessionID: string,
    notConnected: string,
    tree = false,
  ): { ok: true; client: ActionClient } | { ok: false; outcome: ActionOutcome } {
    const { t, store } = this.deps;
    const connected = this.connected(sessionID, notConnected);
    if (!connected.ok) return connected;
    // The session's own status (SPEC-CHAT-05): its subagents may work on in the background.
    if (tree ? store.treeBusy(sessionID) : store.serverStatus(sessionID) !== 'idle') {
      return {
        ok: false,
        outcome: {
          ok: false,
          error: t('OpenCode is still working on this session. Wait for it or stop it.'),
        },
      };
    }
    return connected;
  }

  /**
   * The message of a Retry or "Compact and retry" once more, after the wait for a revert call
   * (SPEC-CHG-07, #354): a revert staged meanwhile may have reverted it, and the commit before the
   * send would make that revert final and bring its text back as a new turn. A message at or after
   * a staged revert's boundary is not sent again.
   */
  private retryAfterWait(
    sessionID: string,
    messageID: string | undefined,
  ): UserMessage | ActionOutcome {
    const message = this.retryMessage(sessionID, messageID);
    if (!('kind' in message)) return message;
    const boundary = this.deps.store.session(sessionID)?.revert?.messageID;
    if (boundary !== undefined && !isBefore(message.id, boundary)) {
      return { ok: false, error: this.deps.t('This message was reverted.') };
    }
    return message;
  }

  /**
   * The user message that a failed answer answered: the last one before it within its turn. An
   * answer to a subagent's result or after the end of a turn has none.
   */
  private retryMessage(
    sessionID: string,
    messageID: string | undefined,
  ): UserMessage | ActionOutcome {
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
      if (message?.kind === 'user') return message;
      if (message?.kind === 'other' && TURN_BOUNDARIES.has(message.type)) break;
    }
    return { ok: false, error: t('There is no message to send again.') };
  }
}
