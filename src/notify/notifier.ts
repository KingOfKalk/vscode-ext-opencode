// The Notifications of SPEC-PERM-07: a task finished, a turn failed, or a session needs the user
// (a permission request, a question, a review hold), of the session or of one of its subagents.
// shown only while the user does not see the session's chat editor or the window has no focus, and
// always for unattended sessions. What happened and whether to tell is decided in signals.ts and
// taskEnd.ts (no VS Code API there); this file reads the store, runs the timer of the task-end
// hold and shows the message.
//
// VS Code has no way to withdraw a Notification, so "one per session, a newer replaces the older"
// holds like this: signals of one root session that arise together collapse into the newest, and
// while a Notification of the same root and kind is still pending (its promise stays pending until
// the user closes it or clicks a button, also after the toast hid into the notification center) a
// further signal of that root and kind is dropped instead of stacking a second one. The
// suppression ends with the reason (the root has no pending request, question or review hold any
// more) or after SUPPRESS_MS, whichever comes first, so an old toast never silences other news.
// More than three roots with news in one change (a resync that found much) become one
// Notification "n sessions need you" whose button opens the Quick Pick.
import * as vscode from 'vscode';
import type { Logger } from '../log/logger';
import { COMMANDS } from '../ids';
import type { SessionOpeners } from '../sessions/actions';
import type { SessionStore } from '../store/store';
import { scopedSessions } from '../ui/sessionOverview';
import {
  type Attention,
  latestPerRoot,
  type Look,
  needsInput,
  type Signal,
  SignalDetector,
  type SignalKind,
  signalLabel,
  signalText,
  shouldNotify,
} from './signals';

const t = vscode.l10n.t;

/** More roots than this with news at once become one Notification. */
export const MAX_NOTIFICATIONS = 3;

/** How long a pending Notification suppresses a further signal of the same root and kind. */
export const SUPPRESS_MS = 60_000;

/** The key of the summary Notification among those pending. */
const SUMMARY = '*';

const keyOf = (rootID: string, kind: SignalKind): string => `${rootID}\u0000${kind}`;

export interface NotifierDeps {
  store: SessionStore;
  /** The session root folder (SPEC-INST-12): sessions of other folders and archived ones do not notify. */
  rootFolder(): string;
  /** The chat editors: whether one is on screen. */
  chats: { isVisible(sessionID: string): boolean };
  openers: SessionOpeners;
  logger: Pick<Logger, 'debug'>;
  /** Whether the window has the focus; `vscode.window.state.focused` by default. */
  windowFocused?(): boolean;
  /**
   * The automatic replies of unattended sessions and session grants (`UnattendedResponder`): a
   * request whose reply OpenCode refused waits for the user and notifies (SPEC-PERM-04, -07); one
   * a session grant answers by itself does not (#86).
   */
  refused?: {
    refused(requestID: string): boolean;
    granted?(requestID: string): boolean;
    onDidRefuse(listener: (sessionID: string) => void): { dispose(): void };
  };
  /**
   * A task of a root ended (SPEC-CHG-10, #235: the task result), before the notifier decides
   * "finished"; the one source of task ends. `seenStart`: when this window saw the task begin
   * (`Date.now()`), null if it did not (#348).
   */
  taskEnded?: (rootID: string, taskStart: number, seenStart: number | null) => boolean;
  /**
   * Whether a `review` flag that appeared is news: a task end in this window set it, not a reload,
   * another window or a mode switch (#235). Without it, every one is.
   */
  reviewNews?: (sessionID: string) => boolean;
  /** A held edit (#358, by request ID): its Notification says it waits for review (SPEC-PERM-07). */
  held?: (requestID: string) => boolean;
}

export class Notifier implements vscode.Disposable {
  private readonly detector: SignalDetector;
  private readonly subscriptions: { dispose(): void }[];
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The first snapshot of the store only sets the baseline: what waited before is not news. */
  private snapshotSeen: boolean;
  /** The Notifications still pending, by root and kind (and the summary), with the time they were shown. */
  private readonly pending = new Map<string, { root?: string; kind?: SignalKind; at: number }>();

  constructor(private readonly deps: NotifierDeps) {
    const { refused, taskEnded, reviewNews, held } = deps;
    this.detector = new SignalDetector({
      ...(refused
        ? {
            refused: (requestID: string) => refused.refused(requestID),
            granted: (requestID: string) => refused.granted?.(requestID) === true,
          }
        : {}),
      ...(taskEnded
        ? {
            ended: (rootID: string, start: number, seen: number | null) =>
              taskEnded(rootID, start, seen),
          }
        : {}),
      ...(reviewNews ? { reviewNews: (id: string) => reviewNews(id) } : {}),
      ...(held ? { held: (id: string) => held(id) } : {}),
    });
    this.snapshotSeen = deps.store.sessions().length > 0;
    this.detector.update(deps.store, Date.now(), { quiet: true });
    this.subscriptions = [
      deps.store.onDidChange((change) => {
        const relevant = ['sessions', 'status', 'permissions', 'forms', 'flags', 'inbox'] as const;
        if (!change.reset && !relevant.some((kind) => change.kinds.has(kind))) return;
        const quiet = change.reset && !this.snapshotSeen;
        if (change.reset) this.snapshotSeen = true;
        this.look({ quiet, reset: change.reset, sessionIDs: change.sessionIDs });
      }),
      // A refused automatic reply changes nothing in the store: the detector looks again.
      ...(refused
        ? [refused.onDidRefuse((sessionID) => this.look({ sessionIDs: new Set([sessionID]) }))]
        : []),
    ];
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  private look(look: Look): void {
    this.expire();
    this.deliver(this.detector.update(this.deps.store, Date.now(), look));
    this.schedule();
  }

  /** The timer of the task-end hold (SPEC-SUB-04): runs once the quiet tree has held long enough. */
  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const wait = this.detector.nextDueIn(Date.now());
    if (wait === undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.deliver(this.detector.due(this.deps.store, Date.now()));
      this.schedule();
    }, wait);
  }

  /** Drops the suppression whose reason is over (nothing of that kind waits in the root) or that is old. */
  private expire(): void {
    const now = Date.now();
    for (const [key, entry] of this.pending) {
      if (
        now - entry.at >= SUPPRESS_MS ||
        (entry.kind && !this.stillWaits(entry.root, entry.kind))
      ) {
        this.pending.delete(key);
      }
    }
  }

  /** Whether what the kind tells of still holds in the tree of the root; failed and finished are over once told. */
  private stillWaits(rootID: string | undefined, kind: SignalKind): boolean {
    const { store } = this.deps;
    if (rootID === undefined) return false;
    const inTree = (sessionID: string) => store.ancestry(sessionID).at(-1) === rootID;
    switch (kind) {
      case 'approval':
        // Held edits tell as their own kind (#358).
        return store
          .permissions()
          .some((request) => inTree(request.sessionID) && this.deps.held?.(request.id) !== true);
      case 'question':
        return store.forms().some((form) => inTree(form.sessionID));
      case 'review':
        return [rootID, ...store.descendants(rootID).map((s) => s.id)].some((id) =>
          store.hasFlag(id, 'review'),
        );
      case 'held-edit':
        return store
          .permissions()
          .some((request) => inTree(request.sessionID) && this.deps.held?.(request.id) === true);
      default:
        return true;
    }
  }

  private deliver(signals: readonly Signal[]): void {
    if (signals.length === 0) return;
    this.expire();
    const { store } = this.deps;
    const inScope = new Set(scopedSessions(store, this.deps.rootFolder()).map((s) => s.id));
    const tell = latestPerRoot(signals.filter((signal) => inScope.has(signal.sessionID))).filter(
      (signal) => shouldNotify(this.attention(signal)),
    );
    if (tell.length > MAX_NOTIFICATIONS) {
      this.showSummary(tell.length);
      return;
    }
    for (const signal of tell) this.show(signal);
  }

  private attention(signal: Signal): Attention {
    const { store, chats } = this.deps;
    // The pending area of a root's chat editor shows its subagents' requests too (SPEC-SUB-03).
    const chain = store.ancestry(signal.sessionID);
    return {
      unattended: chain.some((id) => store.hasFlag(id, 'unattended')),
      visible: chain.some((id) => chats.isVisible(id)),
      focused: this.deps.windowFocused?.() ?? vscode.window.state.focused,
    };
  }

  private show(signal: Signal): void {
    const { store, openers, logger } = this.deps;
    const key = keyOf(signal.rootID, signal.kind);
    if (this.pending.has(key)) return;
    const text = signalText(signal.kind, signalLabel(store, signal, t), t);
    const open = t('Open');
    // Only the kind is logged: the title is the user's text.
    logger.debug(`Notified: ${signal.kind}`);
    const shown =
      signal.kind === 'failed'
        ? vscode.window.showErrorMessage(text, open)
        : signal.kind === 'finished'
          ? vscode.window.showInformationMessage(text, open)
          : vscode.window.showWarningMessage(text, open);
    const entry = { root: signal.rootID, kind: signal.kind, at: Date.now() };
    this.pending.set(key, entry);
    const settle = () => {
      if (this.pending.get(key) === entry) this.pending.delete(key);
    };
    void Promise.resolve(shown)
      .then(async (choice) => {
        settle();
        // The subagents' requests are in the root's pending area (SPEC-SUB-03).
        if (choice === open) {
          await openers.open(signal.rootID, needsInput(signal.kind) ? 'pending' : undefined);
        }
      })
      .catch(settle);
  }

  /** News of many sessions at once: one Notification, its button opens the Quick Pick. */
  private showSummary(count: number): void {
    if (this.pending.has(SUMMARY)) return;
    const show = t('Show Sessions');
    this.deps.logger.debug(`Notified: ${String(count)} sessions`);
    const entry = { at: Date.now() };
    this.pending.set(SUMMARY, entry);
    const settle = () => {
      if (this.pending.get(SUMMARY) === entry) this.pending.delete(SUMMARY);
    };
    void Promise.resolve(vscode.window.showWarningMessage(t('{0} sessions need you', count), show))
      .then(async (choice) => {
        settle();
        if (choice === show) await vscode.commands.executeCommand(COMMANDS.sessionQuickPick);
      })
      .catch(settle);
  }
}
