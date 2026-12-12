// What deserves a Notification (SPEC-PERM-07), decided without the VS Code API: which events
// happened in the store since the last look, whether the user has to be told (the chat editor is
// out of sight, the window has no focus, or the session runs unattended), and the texts. The unit
// tests drive it with plain objects; notifier.ts connects it to VS Code.
//
// A text names the session title and the kind of event, nothing else: no prompt text, tool output
// or form answers (SPEC-PLAT-04).
import type { Translate } from '../instance/messages';
import type { SessionRecord } from '../store/model';
import type { Flag } from '../store/state';
import { childIndex, TaskEndDetector, type TreeSource, taskTree } from './taskEnd';

/**
 * What a Notification tells: a task finished or failed, a request needs approval, a question, a task
 * result to review, or a held edit to review (`held-edit`, review mode "per change", #358: its own
 * kind, so its suppression follows the held edits and not the task result).
 */
export type SignalKind = 'finished' | 'failed' | 'approval' | 'question' | 'review' | 'held-edit';

export interface Signal {
  kind: SignalKind;
  /** The session it happened in: the root, or one of its subagents. */
  sessionID: string;
  /** The root session of that tree: its title names the notification, and one notification per root shows. */
  rootID: string;
}

/** What the detector reads of the session store (`SessionStore` has all of it). */
export interface SignalSource extends TreeSource {
  sessions(): SessionRecord[];
  session(id: string): SessionRecord | undefined;
  permissions(): readonly { id: string; sessionID: string }[];
  forms(): readonly { id: string; sessionID: string }[];
  hasFlag(id: string, flag: Flag): boolean;
  ancestry(id: string): string[];
}

/** The kinds that need the user's answer; "Open" focuses what waits (SPEC-PERM-07). */
export function needsInput(kind: SignalKind): boolean {
  return kind === 'approval' || kind === 'question' || kind === 'review' || kind === 'held-edit';
}

const rootOf = (source: SignalSource, id: string): string => source.ancestry(id).at(-1) ?? id;

/** How the detector looks at the store. */
export interface Look {
  /** Only remembers the state: what is there is not news (the first snapshot after a connect). */
  quiet?: boolean;
  /** A resync replaced the server state (`StoreChange.reset`): see `SignalDetector.update`. */
  reset?: boolean;
  /** The sessions that changed (`StoreChange.sessionIDs`); undefined looks at every session. */
  sessionIDs?: ReadonlySet<string>;
}

export class SignalDetector {
  private readonly tasks = new TaskEndDetector();
  private permissions = new Set<string>();
  private forms = new Set<string>();
  private reviewing = new Set<string>();
  /** The `time.idle` of each session at the last look: a new one is a turn that ended. */
  private idle = new Map<string, number | undefined>();
  /** The sessions that were `busy` or `retry` at the last look. */
  private busy = new Set<string>();

  /**
   * `refused`: whether OpenCode refused the automatic reply to a request of an unattended session
   * or one a session grant covers (unattended.ts): its card waits for the user, so it needs their
   * approval like any other. `granted`: whether a session grant answers the request by itself
   * (#86), so it needs no approval. `ended`: a task of the root ended (SPEC-CHG-10, #235), with the
   * execution start it began with and when this window saw it begin (null: not seen, #348);
   * called in `due` for every task that ended, also one that was
   * stopped or failed, before its review check; true if that task waits for review (`due`).
   * `reviewNews`: whether a `review` flag that appeared is news (a task end in this window set it).
   * Without it, every one is.
   */
  constructor(
    private readonly options: {
      refused?: (requestID: string) => boolean;
      granted?: (requestID: string) => boolean;
      ended?: (rootID: string, taskStart: number, seenStart: number | null) => boolean;
      reviewNews?: (sessionID: string) => boolean;
      /** A held edit (review mode "per change", #358): it waits for review, not for approval. */
      held?: (requestID: string) => boolean;
    } = {},
  ) {}

  /**
   * Looks at the store. Returns the signals that arose since the last look: a new permission
   * request, form or review hold, and a turn that failed. A `quiet` look only remembers the
   * state.
   *
   * A look after a resync (`reset`) tells less, because the times of a snapshot (the server's
   * record) and those of live events differ: a turn counts as failed only if the session was
   * `busy` or `retry` at the look before, and a newer start does not restart a task's wait (see
   * `TaskEndDetector.observe`).
   *
   * With `sessionIDs` only the sessions that changed are inspected and only their roots and the
   * roots with a task under way are observed, so a change of one session does not walk every
   * tree; the children of every session are indexed once per look.
   */
  update(source: SignalSource, now: number, look: Look = {}): Signal[] {
    const { quiet = false, reset = false } = look;
    const full = reset || look.sessionIDs === undefined;
    const signals: Signal[] = [];
    const add = (kind: SignalKind, sessionID: string) => {
      if (!quiet) signals.push({ kind, sessionID, rootID: rootOf(source, sessionID) });
    };

    const permissions = new Set<string>();
    for (const request of source.permissions()) {
      // An unattended session approves its requests by itself (SPEC-PERM-04): no "needs your
      // approval" for each of a burst. Its questions, failures and the end of its task still tell.
      // Such a request is not seen yet: it tells once it waits for the user after all (OpenCode
      // refused the automatic reply, or the session went back to "as configured"). The same for a
      // request a session grant answers by itself (#86). A held edit (#358) is never answered by
      // itself: it tells, unattended or not.
      if (
        (source.hasFlag(request.sessionID, 'unattended') ||
          this.options.granted?.(request.id) === true) &&
        this.options.held?.(request.id) !== true &&
        this.options.refused?.(request.id) !== true &&
        !this.permissions.has(request.id)
      ) {
        continue;
      }
      permissions.add(request.id);
      if (!this.permissions.has(request.id)) {
        add(this.options.held?.(request.id) === true ? 'held-edit' : 'approval', request.sessionID);
      }
    }
    this.permissions = permissions;

    const forms = new Set<string>();
    for (const form of source.forms()) {
      forms.add(form.id);
      if (!this.forms.has(form.id)) add('question', form.sessionID);
    }
    this.forms = forms;

    const all = full ? source.sessions() : undefined;
    const inspect = (session: SessionRecord) => {
      const { id } = session;
      if (source.hasFlag(id, 'review')) {
        // A wait for review the task result restored (a reload, another window, a mode switch)
        // is no news: only one a task end in this window set (#235).
        if (!this.reviewing.has(id) && this.options.reviewNews?.(id) !== false) add('review', id);
        this.reviewing.add(id);
      } else {
        this.reviewing.delete(id);
      }
      if (
        session.outcome === 'failed' &&
        session.time.idle !== undefined &&
        this.idle.get(id) !== session.time.idle &&
        (!reset || this.busy.has(id))
      ) {
        add('failed', id);
      }
      this.idle.set(id, session.time.idle);
      if (source.serverStatus(id) === 'idle') this.busy.delete(id);
      else this.busy.add(id);
    };
    const roots = new Set<string>();
    if (all) {
      // The sessions that are gone are forgotten.
      const known = new Set<string>();
      for (const session of all) {
        known.add(session.id);
        inspect(session);
        if (session.parentID === undefined) roots.add(session.id);
      }
      for (const id of [...this.idle.keys()]) if (!known.has(id)) this.idle.delete(id);
      for (const id of [...this.reviewing]) if (!known.has(id)) this.reviewing.delete(id);
      for (const id of [...this.busy]) if (!known.has(id)) this.busy.delete(id);
      this.tasks.retain(roots);
    } else {
      for (const id of look.sessionIDs ?? []) {
        const session = source.session(id);
        if (session) {
          inspect(session);
          roots.add(rootOf(source, id));
        } else {
          this.idle.delete(id);
          this.reviewing.delete(id);
          this.busy.delete(id);
          this.tasks.forget(id);
        }
      }
      for (const id of this.tasks.activeRoots()) roots.add(id);
    }

    if (roots.size > 0) {
      const index = childIndex(all ?? source.sessions());
      for (const rootID of roots) {
        if (source.session(rootID)) {
          this.tasks.observe(rootID, taskTree(source, rootID, index), now, reset);
        }
      }
    }
    return signals;
  }

  /**
   * The tasks that ended by `now` (SPEC-SUB-04) and ended well: the root ran in the task (its last
   * idle is not older than the task's start: not after the instance ended mid-task, nor when a
   * message went straight to a subagent) and its last turn succeeded. A task whose last turn failed
   * has told so already, and one that was stopped needs no word (the user is there). `ended` hears
   * of every task first (#235) and says whether this task waits for review: then it says "waits
   * for review" instead of "finished", also when an earlier task set the root's flag already
   * (review 1, I3; a flag the task end sets now tells through `update`). Without `ended`, a task
   * that waits for review anywhere in its tree says so instead.
   */
  due(source: SignalSource, now: number): Signal[] {
    return this.tasks.poll(now).flatMap((rootID): Signal[] => {
      const flagged = source.hasFlag(rootID, 'review');
      let waits: boolean | undefined;
      try {
        waits = this.options.ended?.(
          rootID,
          this.tasks.startOf(rootID),
          this.tasks.seenStartOf(rootID),
        );
      } catch {
        // The task result's failure must not cost the notification.
      }
      const root = source.session(rootID);
      if (
        root?.outcome !== 'succeeded' ||
        root.time.idle === undefined ||
        root.time.idle < this.tasks.startOf(rootID) ||
        source.hasFlag(rootID, 'interrupted')
      ) {
        return [];
      }
      if (waits === true) {
        // A flag this task end set told already; one an earlier task set tells nothing new.
        return flagged ? [{ kind: 'review' as const, sessionID: rootID, rootID }] : [];
      }
      if (waits === undefined) {
        const tree = [rootID, ...source.descendants(rootID).map((descendant) => descendant.id)];
        if (tree.some((id) => source.hasFlag(id, 'review'))) return [];
      }
      return [{ kind: 'finished' as const, sessionID: rootID, rootID }];
    });
  }

  /** Milliseconds until `due` may report a task; undefined if none waits. */
  nextDueIn(now: number): number | undefined {
    return this.tasks.nextPollIn(now);
  }
}

/** What decides whether the user is told (SPEC-PERM-07). */
export interface Attention {
  /** The session, or one of its ancestors, runs unattended: always notify. */
  unattended: boolean;
  /** The chat editor of the session or of an ancestor is visible. */
  visible: boolean;
  /** The VS Code window has the focus. */
  focused: boolean;
}

export function shouldNotify(attention: Attention): boolean {
  return attention.unattended || !attention.visible || !attention.focused;
}

/** One notification per root session at a time; a newer signal of the same root replaces the older. */
export function latestPerRoot(signals: readonly Signal[]): Signal[] {
  const latest = new Map<string, Signal>();
  for (const signal of signals) {
    latest.delete(signal.rootID);
    latest.set(signal.rootID, signal);
  }
  return [...latest.values()];
}

const MAX_TITLE = 60;

/**
 * Notification messages read Markdown links (`[x](command:...)`): the brackets and parentheses of
 * a title (the user's or the model's text) become the full-width ones, which look alike and make
 * no link.
 */
export function inert(text: string): string {
  return text.replace(/[[\]()]/g, (char) => FULL_WIDTH[char] ?? char);
}
const FULL_WIDTH: Record<string, string> = { '[': '［', ']': '］', '(': '（', ')': '）' };

/** The title of a root session, shortened; a subagent adds its name: "Title (explore)". */
export function signalLabel(source: SignalSource, signal: Signal, t: Translate): string {
  const clean = (text: string) => {
    const flat = inert(text.trim().replace(/\s+/g, ' '));
    return flat.length > MAX_TITLE ? `${flat.slice(0, MAX_TITLE - 1)}…` : flat;
  };
  const title = clean(source.session(signal.rootID)?.title ?? '') || t('Untitled session');
  if (signal.sessionID === signal.rootID) return title;
  // Only the subagent's name: its own title may come from the prompt it was given.
  const name = clean(source.session(signal.sessionID)?.agent ?? '');
  return name === '' ? title : `${title} (${name})`;
}

/** The text of a Notification (SPEC-PERM-07): `label` is from `signalLabel`. */
export function signalText(kind: SignalKind, label: string, t: Translate): string {
  switch (kind) {
    case 'finished':
      return t('{0}: finished', label);
    case 'failed':
      return t('{0}: failed', label);
    case 'approval':
      return t('{0}: needs your approval', label);
    case 'question':
      return t('{0}: asks a question', label);
    case 'review':
    case 'held-edit':
      return t('{0}: waits for review', label);
  }
}
