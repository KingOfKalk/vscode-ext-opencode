// What Send, Stop, Retry and "Compact and retry" do (SPEC-CHAT-05, -07, -16, SPEC-SUB-05), without
// the VS Code API: the unit tests drive it with fakes, the contract tests with a real OpenCode.
// The text of a message is never logged (SPEC-PLAT-04): log lines name the action and the error
// type only.
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import type { Json } from '../api/json';
import type { Translate } from '../instance/messages';
import type { Message, ServerStatus, TurnOutcome, UserMessage } from '../store/model';
import type { Descendant, StoreChange } from '../store/store';
import { notifyText, safeType } from '../ui/safeText';
import { CancelCascade } from './cancel';
import type { PreparedContext } from './context';
import { storedContextItems } from './context';
import { ABORTED } from './errors';
import { type ContextItem, MAX_PROMPT_LENGTH } from './protocol';

export type ActionOutcome = { ok: true } | { ok: false; error: string };

/** What the actions need of the API client. */
export type ActionClient = Pick<
  ApiClient,
  'prompt' | 'interrupt' | 'compact' | 'permissionRequests' | 'command'
>;

/** What the actions need of the session store (`SessionStore` has all of it). */
export interface ActionStore {
  session(
    id: string,
  ): { outcome?: TurnOutcome; parentID?: string; time: { idle?: number } } | undefined;
  serverStatus(id: string): ServerStatus;
  descendants(id: string): Descendant[];
  treeBusy(id: string): boolean;
  messages(sessionID: string): readonly Message[];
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
  /** The check of context items; without it a message with items is refused. */
  context?: ContextPreparer;
}

/** The body of a prompt: the text, the files by URI and the agents (SPEC-CHAT-05, -09). */
interface PromptParts {
  text: string;
  files?: { uri: string }[];
  agents?: { name: string }[];
}

const OK: ActionOutcome = { ok: true };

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
  /** Ends the waits of "Compact and retry" on dispose. */
  private readonly waits = new Set<() => void>();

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
   * SPEC-CHAT-05: `POST /api/session/{sessionID}/prompt` with the text, and the files and agents of
   * the context items, each checked again (SPEC-CHAT-09). Only when connected and the session itself
   * is idle (queueing comes with v0.4.0); otherwise the draft stays. Subagents that still work in the
   * background do not block it: OpenCode starts a parent turn, and they run on.
   */
  async send(
    sessionID: string,
    text: string,
    items: readonly ContextItem[] = [],
  ): Promise<ActionOutcome> {
    const { t } = this.deps;
    if (text.trim() === '') return { ok: false, error: t('The message is empty.') };
    if (text.length > MAX_PROMPT_LENGTH) {
      return {
        ok: false,
        error: t('The message is too long: {0} characters at most.', MAX_PROMPT_LENGTH),
      };
    }
    return this.exclusive(sessionID, 'message', async () => {
      const ready = this.ready(sessionID, t('Not connected to OpenCode. Your message is kept.'));
      if (!ready.ok) return ready.outcome;
      const parts = await this.withContext(text, items, true);
      if ('ok' in parts) return parts;
      return this.prompt(ready.client, sessionID, parts);
    });
  }

  /**
   * SPEC-CHAT-08: `POST /api/session/{sessionID}/command` with OpenCode's command `name`, `text` as
   * its argument (may be empty), and the files and agents of the context items, checked again as a
   * send's are (SPEC-CHAT-09). Only when connected and the session itself is idle: while it works,
   * a command without `delivery` would join the running turn (probe P4), so it is refused with a
   * hint, and the draft stays; the queue of v0.4.0 (#167) is to send it with `delivery: "queue"` as
   * it does a message. The name and the text are never logged.
   */
  async command(
    sessionID: string,
    name: string,
    text: string,
    items: readonly ContextItem[] = [],
  ): Promise<ActionOutcome> {
    const { t } = this.deps;
    if (text.length > MAX_PROMPT_LENGTH) {
      return {
        ok: false,
        error: t('The message is too long: {0} characters at most.', MAX_PROMPT_LENGTH),
      };
    }
    return this.exclusive(sessionID, 'message', async () => {
      const ready = this.ready(
        sessionID,
        t('Not connected to OpenCode. Your message is kept.'),
        false,
        t('A command runs once OpenCode is done with this session. Wait for it or stop it.'),
      );
      if (!ready.ok) return ready.outcome;
      // An empty argument is fine (probe P4: `$ARGUMENTS` is empty).
      const parts = await this.withContext(text, items, true);
      if ('ok' in parts) return parts;
      this.cascade.endWatch(sessionID);
      try {
        await ready.client.command(sessionID, { name, ...parts });
        this.deps.store.clearInterrupted(sessionID);
        return OK;
      } catch (error) {
        const { type, message } = describe(error);
        this.deps.log.warn(`Running a command failed: ${safeType(type)}`);
        return {
          ok: false,
          error: t('The command was not run. OpenCode reported: {0}', notifyText(message)),
        };
      }
    });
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
    const cancel = this.runCancel(sessionID).finally(() => {
      this.cancels.delete(sessionID);
      this.stoppingChanged(sessionID);
    });
    this.cancels.set(sessionID, cancel);
    this.stoppingChanged(sessionID);
    return cancel;
  }

  /**
   * SPEC-CHAT-16 "Retry": the user message of the failed answer is sent again as a new prompt.
   * Without a message, the last failed answer of the session.
   */
  async retry(sessionID: string, messageID: string | undefined): Promise<ActionOutcome> {
    const message = this.retryMessage(sessionID, messageID);
    if (!('kind' in message)) return message;
    return this.exclusive(sessionID, 'message', async () => {
      const ready = this.ready(sessionID, this.notConnectedRetry());
      if (!ready.ok) return ready.outcome;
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
    const message = this.retryMessage(sessionID, messageID);
    if (!('kind' in message)) return message;
    return this.exclusive(sessionID, 'compaction', async () => {
      const ready = this.ready(sessionID, this.notConnectedRetry(), true);
      if (!ready.ok) return ready.outcome;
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

  private stoppingChanged(sessionID: string): void {
    for (const listener of [...this.stoppingListeners]) listener(sessionID);
  }

  /** One message or compaction at a time per session: a second one while the first is on its way is refused, with the name of what is under way. */
  private async exclusive(
    sessionID: string,
    kind: 'message' | 'compaction',
    run: () => Promise<ActionOutcome>,
  ): Promise<ActionOutcome> {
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
    try {
      return await run();
    } finally {
      this.sending.delete(sessionID);
    }
  }

  private async prompt(
    client: ActionClient,
    sessionID: string,
    body: PromptParts,
  ): Promise<ActionOutcome> {
    const { t } = this.deps;
    // A message the user sends is wanted: a cancel still watching the session lets it run.
    this.cascade.endWatch(sessionID);
    try {
      await client.prompt(sessionID, body);
      // Any new message clears "Interrupted" (SPEC-INST-07), at once: its events come later, and
      // a second Continue meanwhile must not send again.
      this.deps.store.clearInterrupted(sessionID);
      return OK;
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Sending a message failed: ${type}`);
      return { ok: false, error: t('The message was not sent. OpenCode reported: {0}', message) };
    }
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

  /**
   * Whether the session can take a message now. `tree`: its subagents must be idle too (a
   * compaction, SPEC-CHAT-16). `busy`: what a refusal while it works says.
   */
  private ready(
    sessionID: string,
    notConnected: string,
    tree = false,
    busy?: string,
  ): { ok: true; client: ActionClient } | { ok: false; outcome: ActionOutcome } {
    const { t, store } = this.deps;
    const client = this.deps.client();
    if (!client) return { ok: false, outcome: { ok: false, error: notConnected } };
    if (store.session(sessionID) === undefined) {
      return { ok: false, outcome: { ok: false, error: t('This session was deleted.') } };
    }
    // The session's own status (SPEC-CHAT-05): its subagents may work on in the background.
    if (tree ? store.treeBusy(sessionID) : store.serverStatus(sessionID) !== 'idle') {
      return {
        ok: false,
        outcome: {
          ok: false,
          error: busy ?? t('OpenCode is still working on this session. Wait for it or stop it.'),
        },
      };
    }
    return { ok: true, client };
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
