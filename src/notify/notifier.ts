// The Notifications of SPEC-PERM-07: a task finished, a turn failed, or a session needs the user
// (a permission request, a question, a review hold), of the session or of one of its subagents.
// shown only while the user does not see the session's chat editor or the window has no focus, and
// always for unattended sessions. What happened and whether to tell is decided in signals.ts and
// taskEnd.ts (no VS Code API there); this file reads the store, runs the timer of the task-end
// hold and shows the message.
//
// VS Code has no way to withdraw a Notification. "One per session, a newer replaces the older"
// therefore holds for what this class sends: signals of one root session that arise together
// collapse into the newest, and each signal is shown once. An older message that is still on
// screen stays there until the user closes it; its "Open" still works.
import * as vscode from 'vscode';
import type { Logger } from '../log/logger';
import type { SessionOpeners } from '../sessions/actions';
import type { SessionStore } from '../store/store';
import {
  type Attention,
  latestPerRoot,
  needsInput,
  type Signal,
  SignalDetector,
  signalLabel,
  signalText,
  shouldNotify,
} from './signals';

const t = vscode.l10n.t;

export interface NotifierDeps {
  store: SessionStore;
  /** The chat editors: whether one is on screen. */
  chats: { isVisible(sessionID: string): boolean };
  openers: SessionOpeners;
  logger: Pick<Logger, 'debug'>;
  /** Whether the window has the focus; `vscode.window.state.focused` by default. */
  windowFocused?(): boolean;
}

export class Notifier implements vscode.Disposable {
  private readonly detector = new SignalDetector();
  private readonly subscription: { dispose(): void };
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The first snapshot of the store only sets the baseline: what waited before is not news. */
  private snapshotSeen: boolean;

  constructor(private readonly deps: NotifierDeps) {
    this.snapshotSeen = deps.store.sessions().length > 0;
    this.detector.update(deps.store, Date.now(), true);
    this.subscription = deps.store.onDidChange((change) => {
      const relevant = ['sessions', 'status', 'permissions', 'forms', 'flags', 'inbox'] as const;
      if (!change.reset && !relevant.some((kind) => change.kinds.has(kind))) return;
      const quiet = change.reset && !this.snapshotSeen;
      if (change.reset) this.snapshotSeen = true;
      this.deliver(this.detector.update(deps.store, Date.now(), quiet));
      this.schedule();
    });
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.subscription.dispose();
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

  private deliver(signals: readonly Signal[]): void {
    for (const signal of latestPerRoot(signals)) {
      if (shouldNotify(this.attention(signal))) this.show(signal);
    }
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
    void Promise.resolve(shown).then(async (choice) => {
      // The subagents' requests are in the root's pending area (SPEC-SUB-03).
      if (choice === open) {
        await openers.open(signal.rootID, needsInput(signal.kind) ? 'pending' : undefined);
      }
    });
  }
}
