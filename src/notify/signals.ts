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
import { TaskEndDetector, type TreeSource, taskTree } from './taskEnd';

export type SignalKind = 'finished' | 'failed' | 'approval' | 'question' | 'review';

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
  permissions(): readonly { id: string; sessionID: string }[];
  forms(): readonly { id: string; sessionID: string }[];
  hasFlag(id: string, flag: Flag): boolean;
  ancestry(id: string): string[];
}

/** The kinds that need the user's answer; "Open" focuses what waits (SPEC-PERM-07). */
export function needsInput(kind: SignalKind): boolean {
  return kind === 'approval' || kind === 'question' || kind === 'review';
}

const rootOf = (source: SignalSource, id: string): string => source.ancestry(id).at(-1) ?? id;

export class SignalDetector {
  private readonly tasks = new TaskEndDetector();
  private permissions = new Set<string>();
  private forms = new Set<string>();
  private reviewing = new Set<string>();
  /** The `time.idle` of each session at the last look: a new one is a turn that ended. */
  private idle = new Map<string, number | undefined>();

  /**
   * Looks at the store. Returns the signals that arose since the last look: a new permission
   * request, form or review hold, and a turn that failed. A `quiet` look only remembers the
   * state (the first snapshot after a connect: what waited before is not news).
   */
  update(source: SignalSource, now: number, quiet = false): Signal[] {
    const signals: Signal[] = [];
    const add = (kind: SignalKind, sessionID: string) => {
      if (!quiet) signals.push({ kind, sessionID, rootID: rootOf(source, sessionID) });
    };

    const permissions = new Set<string>();
    for (const request of source.permissions()) {
      permissions.add(request.id);
      if (!this.permissions.has(request.id)) add('approval', request.sessionID);
    }
    this.permissions = permissions;

    const forms = new Set<string>();
    for (const form of source.forms()) {
      forms.add(form.id);
      if (!this.forms.has(form.id)) add('question', form.sessionID);
    }
    this.forms = forms;

    const sessions = source.sessions();
    const reviewing = new Set<string>();
    const idle = new Map<string, number | undefined>();
    for (const session of sessions) {
      if (source.hasFlag(session.id, 'review')) {
        reviewing.add(session.id);
        if (!this.reviewing.has(session.id)) add('review', session.id);
      }
      idle.set(session.id, session.time.idle);
      if (
        session.outcome === 'failed' &&
        session.time.idle !== undefined &&
        this.idle.get(session.id) !== session.time.idle
      ) {
        add('failed', session.id);
      }
    }
    this.reviewing = reviewing;
    this.idle = idle;

    const roots = new Set<string>();
    for (const session of sessions) {
      if (session.parentID !== undefined) continue;
      roots.add(session.id);
      this.tasks.observe(session.id, taskTree(source, session.id), now);
    }
    this.tasks.retain(roots);
    return signals;
  }

  /**
   * The tasks that ended by `now` (SPEC-SUB-04) and ended well: a task whose last turn failed
   * has told so already, one that was stopped needs no word (the user is there), and one that
   * waits for review says so instead.
   */
  due(source: SignalSource, now: number): Signal[] {
    return this.tasks.poll(now).flatMap((rootID) => {
      const root = source.sessions().find((session) => session.id === rootID);
      if (root?.outcome !== 'succeeded' || source.hasFlag(rootID, 'review')) return [];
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

/** The title of a root session, shortened; a subagent adds its name: "Title (explore)". */
export function signalLabel(source: SignalSource, signal: Signal, t: Translate): string {
  const sessions = source.sessions();
  const find = (id: string) => sessions.find((session) => session.id === id);
  const shorten = (text: string) =>
    text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 1)}…` : text;
  const title = shorten(
    (find(signal.rootID)?.title?.trim() || t('Untitled session')).replace(/\s+/g, ' '),
  );
  if (signal.sessionID === signal.rootID) return title;
  const child = find(signal.sessionID);
  // Only the subagent's name: its own title may come from the prompt it was given.
  const name = (child?.agent ?? '').trim().replace(/\s+/g, ' ');
  return name === '' ? title : `${title} (${shorten(name)})`;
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
      return t('{0}: waits for review', label);
  }
}
