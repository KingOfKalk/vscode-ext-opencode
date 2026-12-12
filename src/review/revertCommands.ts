// Revert to before a message, Undo revert, `/undo` and `/redo` (SPEC-CHG-07, SPEC-CHAT-08,
// FR-CHG-04, -05, -19, -20, FR-CHAT-07.2): what revert.ts decides, connected to the VS Code API:
// the Quick Pick of the messages and the modals of the pre-checks. The file system as the user
// sees it (workspace folders, unsaved editors) is files.ts. The chat editors run it
// (chat/editors.ts) and show how it ended.
import * as vscode from 'vscode';
import type { ActionOutcome } from '../chat/actions';
import { notifyText, pickText } from '../ui/safeText';
import { isClean, listed, type PreCheck, type RevertOutcome, type RevertPlanner } from './revert';

// Moved to files.ts (#232); kept here for the callers of the revert.
export { MAX_COMPARED_BYTES, workspaceFiles } from './files';

const t = vscode.l10n.t;

/** What the chat editors need of the revert (chat/editors.ts). */
export interface RevertControl {
  /** "Revert to before this message"; without `messageID`, a Quick Pick of the user messages. */
  revert(sessionID: string, messageID?: string): Promise<ActionOutcome>;
  /** "Undo revert" of the banner: the whole revert is undone. */
  undoRevert(sessionID: string): Promise<ActionOutcome>;
  /** `/undo`: one more message back. */
  undo(sessionID: string): Promise<ActionOutcome>;
  /** `/redo`: one message forward, the whole revert undone past the last. */
  redo(sessionID: string): Promise<ActionOutcome>;
}

/** The modal's question and its button (VS Code adds Cancel). */
type Kind = 'revert' | 'undo';

/** A pre-check that takes longer than this shows a notification with Cancel. */
export const PROGRESS_DELAY_MS = 500;

/** A boundary that moves while the user is asked is checked again at most this many times. */
export const MAX_CHECKS = 3;

const OK: ActionOutcome = { ok: true };

/** The message of a revert that did not work (FR-CHG-19, -20). */
function outcomeOf(outcome: RevertOutcome, undo: boolean): ActionOutcome {
  if (outcome.ok) return OK;
  switch (outcome.reason) {
    case 'busy':
      return { ok: false, error: t('Stop the agent first to revert.') };
    case 'disconnected':
      return { ok: false, error: t('Not connected to OpenCode.') };
    // SPEC-CHG-07, #354: a send and a revert of one session never overlap.
    case 'sending':
      return {
        ok: false,
        error: t('A message to this session is on its way. Try again once it has been sent.'),
      };
    case 'pending':
      return {
        ok: false,
        error: t('A revert of this session is still running. Try again once it has finished.'),
      };
    case 'held':
      return {
        ok: false,
        error: t(
          'The outcome of a revert of this session is not known yet. Try again once it is clear (2 minutes at most).',
        ),
      };
    // No answer in time: it may still land, so not "not possible".
    case 'unknown':
      return {
        ok: false,
        error: t(
          'OpenCode has not answered the revert yet. It may still finish; messages to this session wait until that is clear (2 minutes at most).',
        ),
      };
    case 'rejected': {
      const reason = notifyText(outcome.message);
      return {
        ok: false,
        error: undo
          ? t('Undo revert not possible: {0}', reason)
          : t('Revert not possible: {0}', reason),
      };
    }
  }
}

/** A list of the modal: at most `MAX_LISTED_FILES` names, each on its line, then "and N more". */
function section(heading: string, names: readonly string[]): string {
  const { shown, more } = listed(names);
  const lines = [heading, ...shown.map((name) => `  ${notifyText(name)}`)];
  if (more > 0) lines.push(`  ${t('and {0} more', more)}`);
  return lines.join('\n');
}

/** The detail of the pre-check's modal. */
export function checkDetail(check: PreCheck, kind: Kind): string {
  const parts: string[] = [];
  if (check.changed.length > 0) {
    parts.push(
      section(
        kind === 'revert'
          ? t('Changed since the agent changed them:')
          : t('Changed since the revert:'),
        check.changed,
      ),
    );
  }
  if (check.unchecked.length > 0) {
    parts.push(section(t('Could not be compared with what the agent left:'), check.unchecked));
  }
  if (check.notRestored.length > 0) {
    parts.push(section(t('These files will not be restored:'), check.notRestored));
  }
  if (check.snapshotsOff) {
    parts.push(
      t(
        'OpenCode keeps no snapshots in this folder: no file is restored, only the messages are reverted.',
      ),
    );
  }
  return parts.join('\n\n');
}

/** Asks before a revert or an undo that the pre-check has something to say about. */
async function confirm(check: PreCheck, kind: Kind): Promise<boolean> {
  if (isClean(check)) return true;
  const changes = check.changed.length > 0;
  const message =
    kind === 'revert'
      ? changes
        ? t('Reverting will overwrite changes not made by the agent.')
        : t('Revert to before this message?')
      : changes
        ? t('Undoing the revert will overwrite your changes since the revert.')
        : t('Undo the revert?');
  const go = kind === 'revert' ? t('Revert anyway') : t('Undo anyway');
  const answer = await vscode.window.showWarningMessage(
    message,
    { modal: true, detail: checkDetail(check, kind) },
    go,
  );
  return answer === go;
}

/**
 * Runs a pre-check; one that takes longer than PROGRESS_DELAY_MS shows a notification with Cancel
 * (500 files and 100 turn diffs take a while). Undefined: the user cancelled it.
 */
async function withProgress(
  check: (signal: AbortSignal) => Promise<PreCheck>,
): Promise<PreCheck | undefined> {
  const controller = new AbortController();
  const work = check(controller.signal);
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = await Promise.race([
    settled.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(true);
      }, PROGRESS_DELAY_MS);
    }),
  ]);
  clearTimeout(timer);
  if (slow) {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('Checking the files before the revert…'),
        cancellable: true,
      },
      async (_progress, token) => {
        const listener = token.onCancellationRequested(() => {
          controller.abort();
        });
        try {
          await settled;
        } finally {
          listener.dispose();
        }
      },
    );
  }
  try {
    return await work;
  } catch (error) {
    if (controller.signal.aborted) return undefined;
    throw error;
  }
}

/** The time of a message for the Quick Pick, in the display language. */
const timeOf = (at: number) =>
  new Date(at).toLocaleString(vscode.env.language, { dateStyle: 'short', timeStyle: 'short' });

export class RevertActions implements RevertControl {
  /** One revert at a time per session: a second click while the first asks is refused. */
  private readonly running = new Set<string>();

  constructor(
    private readonly planner: RevertPlanner,
    private readonly log: { info(message: string): void },
  ) {}

  async revert(sessionID: string, messageID?: string): Promise<ActionOutcome> {
    const refused = this.refusal(sessionID, false);
    if (refused) return refused;
    let target = messageID;
    if (target === undefined) {
      const targets = this.planner.targets(sessionID);
      if (targets.length === 0) {
        return { ok: false, error: t('This session has no message to revert to.') };
      }
      const picked = await vscode.window.showQuickPick(
        targets.map((one) => ({
          // A message like "$(rocket) x" would draw an icon: no codicons, no hidden characters.
          label: pickText(one.text.split('\n')[0] ?? '', 80).text,
          description: timeOf(one.at),
          detail: one.reverted ? t('Reverted') : undefined,
          id: one.id,
        })),
        {
          placeHolder: t(
            'Revert to before which message? It and everything after it are undone, files included.',
          ),
          matchOnDescription: true,
        },
      );
      if (!picked) return OK;
      target = picked.id;
    } else if (!this.planner.isTarget(sessionID, target)) {
      return { ok: false, error: t('This message is no longer in the session.') };
    }
    const to = target;
    return this.exclusive(sessionID, () => this.stageTo(sessionID, to));
  }

  async undoRevert(sessionID: string): Promise<ActionOutcome> {
    const refused = this.refusal(sessionID, true);
    if (refused) return refused;
    if (this.planner.boundary(sessionID) === undefined) {
      return { ok: false, error: t('Nothing is reverted in this session.') };
    }
    return this.exclusive(sessionID, () => this.clear(sessionID));
  }

  async undo(sessionID: string): Promise<ActionOutcome> {
    const refused = this.refusal(sessionID, false);
    if (refused) return refused;
    const target = this.planner.undoTarget(sessionID);
    if (target === undefined) {
      return {
        ok: false,
        error:
          this.planner.boundary(sessionID) === undefined
            ? t('There is no message to undo.')
            : t('There is no earlier message to undo.'),
      };
    }
    return this.exclusive(sessionID, () => this.stageTo(sessionID, target));
  }

  async redo(sessionID: string): Promise<ActionOutcome> {
    const refused = this.refusal(sessionID, false);
    if (refused) return refused;
    const next = this.planner.redoTarget(sessionID);
    if (!next) return { ok: false, error: t('There is nothing to redo.') };
    return this.exclusive(sessionID, () =>
      next.kind === 'stage' ? this.stageTo(sessionID, next.id) : this.clear(sessionID),
    );
  }

  /**
   * Busy, a message or a revert call on its way (#354), or not connected: nothing is checked or
   * asked (FR-CHG-20). The planner checks the first three again when it calls OpenCode.
   */
  private refusal(sessionID: string, undo: boolean): ActionOutcome | undefined {
    if (this.planner.blocked(sessionID)) return outcomeOf({ ok: false, reason: 'busy' }, undo);
    const gated = this.planner.gated(sessionID);
    if (gated) return outcomeOf({ ok: false, reason: gated }, undo);
    if (!this.planner.connected()) return outcomeOf({ ok: false, reason: 'disconnected' }, undo);
    return undefined;
  }

  /**
   * The pre-check and, if it found something, the modal, until the boundary stays as it was while
   * the user was asked (another client may move or commit the revert meanwhile): true to go on.
   * A pre-check the user cancelled, or a No, is false; an outcome stops it: busy, not connected, or
   * what `still` says when the action no longer applies.
   */
  private async approved(
    sessionID: string,
    kind: Kind,
    check: (signal: AbortSignal) => Promise<PreCheck>,
    still: () => ActionOutcome | undefined,
  ): Promise<boolean | ActionOutcome> {
    for (let round = 0; round < MAX_CHECKS; round++) {
      const refused = this.refusal(sessionID, kind === 'undo') ?? still();
      if (refused) return refused;
      const boundary = this.planner.boundary(sessionID);
      const found = await withProgress(check);
      if (found === undefined) return false;
      if (!(await confirm(found, kind))) return false;
      if (this.planner.boundary(sessionID) === boundary) return true;
    }
    return { ok: false, error: t('The revert changed while you were asked. Nothing was changed.') };
  }

  private async exclusive(
    sessionID: string,
    run: () => Promise<ActionOutcome>,
  ): Promise<ActionOutcome> {
    if (this.running.has(sessionID)) {
      return { ok: false, error: t('A revert of this session is already on its way.') };
    }
    this.running.add(sessionID);
    try {
      return await run();
    } finally {
      this.running.delete(sessionID);
    }
  }

  /** The pre-check, its modal, then the stage; nothing changes before the user said yes. */
  private async stageTo(sessionID: string, target: string): Promise<ActionOutcome> {
    const go = await this.approved(
      sessionID,
      'revert',
      (signal) => this.planner.checkRevert(sessionID, target, signal),
      () =>
        this.planner.isTarget(sessionID, target)
          ? undefined
          : { ok: false, error: t('This message is no longer in the session.') },
    );
    if (go !== true) return go === false ? OK : go;
    const outcome = await this.planner.stage(sessionID, target);
    if (outcome.ok) this.log.info('Reverted a session');
    return outcomeOf(outcome, false);
  }

  /** Undo revert: the pre-check (decision 11 of #16), its modal, then `DELETE …/revert`. */
  private async clear(sessionID: string): Promise<ActionOutcome> {
    const go = await this.approved(
      sessionID,
      'undo',
      (signal) => this.planner.checkUndo(sessionID, signal),
      () =>
        this.planner.boundary(sessionID) === undefined
          ? { ok: false, error: t('Nothing is reverted in this session.') }
          : undefined,
    );
    if (go !== true) return go === false ? OK : go;
    const outcome = await this.planner.clear(sessionID);
    if (outcome.ok) this.log.info('Undid the revert of a session');
    return outcomeOf(outcome, true);
  }
}
