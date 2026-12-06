// The context items a chat editor may send (SPEC-CHAT-09, #168): the host decides which paths go to
// OpenCode, never the webview. The webview renders model output, so the items of its `send` are
// untrusted (overview §3.4): a script in it could name any file it guesses. The host keeps, per
// session, the items it added itself (Send to OpenCode, the `+`, Fix with OpenCode; the checked
// path in each item's URI), by `contextKey`. A send carries only items of that set, by the host's
// copy; one item that is not in it refuses the send. The agent chips name no path: they pass as
// they are.
//
// The set shrinks with the chips row. A send that worked takes out what it sent (as the draft loses
// the text). Each add has a number (`seq`, rising, also across reloads) that goes with its
// `addContext`; the webview echoes the last one it applied in its saved state (`contextSeq`). A saved
// state takes out every item it does not list that it listed before (a chip removed) or that came
// with an add the webview has applied (a chip removed within the 300 ms before the saved state, or
// one the full row did not take). An item of a later add is on its way and stays. A saved state of
// an older webview, without `contextSeq`, takes out only items it listed before. A saved state never
// adds an item. A chat editor closed takes out all its items (#197): its saved state goes with the
// tab, and the paths need not wait in the workspace state. The set lives in the workspace state
// (`persist`), so the chips a chat editor restores after a reload still send; the restored saved
// state alone grants nothing. The counter is kept with it, so a clock set back after all items were
// sent still numbers new adds above every echo of before (#197).
//
// After a reload (#197): an add the webview had not applied (waiting for its `init`, or posted just
// before) is lost with the host's memory, but its item was kept, unlisted. Every add before the load
// was applied or lost, so any saved state that comes after the load takes out the items it does not
// list whose add came up to the counter at load time, with or without `contextSeq` (every webview
// after the load runs this build: the host gives each its page). At most `MAX_GRANTS` per session
// (the oldest the webview never listed go; an item the row lists stays) and `MAX_GRANT_SESSIONS`
// sessions (the least recently changed go first).
import { contextItemOf, contextKey, isContextSeq } from './contextItems';
import { type ContextItem, MAX_CONTEXT_ITEMS } from './protocol';

/**
 * The items kept of one session: twice the chips a row holds, so an item added while the host has
 * not heard of a chip removed yet (a saved state comes 300 ms after the change) still finds room.
 */
export const MAX_GRANTS = 2 * MAX_CONTEXT_ITEMS;

/** The sessions whose items are kept, the most recently changed. */
export const MAX_GRANT_SESSIONS = 50;

/** A session ID in the workspace state is at most this long. */
const MAX_SESSION_ID_LENGTH = 256;

/** Where the set is kept: the workspace state. */
export interface GrantPersistence {
  load(): unknown;
  save(value: unknown): void;
}

/** What `workspacePersistence` needs of VS Code's `Memento`. */
export interface GrantMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * The set kept under `key` of the workspace state. A write that fails is logged (no path, no item),
 * never an unhandled rejection; the set in memory still holds until the window closes.
 */
export function workspacePersistence(
  state: GrantMemento,
  key: string,
  log: { warn(message: string): void },
): GrantPersistence {
  return {
    load: () => state.get(key),
    save: (value) => {
      state.update(key, value).then(undefined, () => {
        log.warn('Could not keep the context items in the workspace state');
      });
    },
  };
}

/**
 * One item the host added: its copy, whether a saved state of the webview listed it, and the number
 * of the add that brought it (0 for one kept by a build without numbers: any echo covers it).
 */
interface Grant {
  item: ContextItem;
  listed: boolean;
  seq: number;
}

/** What a send may carry: the host's copies of its items, or the first item the host never added. */
export type GrantCheck = { ok: true; items: ContextItem[] } | { ok: false; item: ContextItem };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export class ContextGrants {
  /** By session, the least recently changed first; by key, the oldest first. */
  private readonly sessions = new Map<string, Map<string, Grant>>();
  /**
   * The number of the last add: kept in the workspace state (and never below a kept item's), and
   * never below the clock (`add`).
   */
  private seq = 0;
  /**
   * The counter at load time (#197): every add up to it came before the reload, so the webview has
   * applied it or lost it. A saved state that does not list such an item takes it out.
   */
  private readonly loadedSeq: number;

  /** `now`: the clock in milliseconds, so the numbers rise across reloads; a fake for the tests. */
  constructor(
    private readonly persist?: GrantPersistence,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
    this.loadedSeq = this.seq;
  }

  /**
   * The items the host adds to the chips row of a session's chat editor; the number of this add,
   * for its `addContext`. An add without file, folder or selection items grants nothing and keeps
   * the last number.
   */
  add(sessionID: string, items: readonly ContextItem[]): number {
    const added = items.filter((item) => item.kind !== 'agent');
    if (added.length === 0) return this.seq;
    // Rising, also after a reload: the webview may echo a number of the host before.
    const now = this.now();
    this.seq = Math.max(this.seq + 1, Number.isSafeInteger(now) ? now : 0);
    const seq = this.seq;
    const grants = this.sessions.get(sessionID) ?? new Map<string, Grant>();
    this.sessions.delete(sessionID);
    this.sessions.set(sessionID, grants);
    for (const item of added) {
      const key = contextKey(item);
      grants.delete(key);
      // Not listed yet: a saved state of an earlier add does not take it out.
      grants.set(key, { item, listed: false, seq });
    }
    trim(grants);
    for (const oldest of this.sessions.keys()) {
      if (this.sessions.size <= MAX_GRANT_SESSIONS) break;
      this.sessions.delete(oldest);
    }
    this.save();
    return seq;
  }

  /**
   * The items a saved state of the chat editor lists, and the number of the last add it applied
   * (`applied`; undefined from an older webview). Each item in the set that it lists counts as
   * listed. One it does not list goes if it listed it before (removed), or if its add is at or
   * before `applied` (removed before this saved state, or not taken by the full row), or came before
   * the load (applied or lost with the reload, #197). Adds nothing.
   */
  listed(sessionID: string, items: readonly ContextItem[], applied?: number): void {
    const grants = this.sessions.get(sessionID);
    if (!grants) return;
    const keys = new Set(items.map(contextKey));
    const covered = Math.max(applied ?? 0, this.loadedSeq);
    let changed = false;
    for (const [key, grant] of grants) {
      if (keys.has(key)) {
        if (!grant.listed) {
          grant.listed = true;
          changed = true;
        }
      } else if (grant.listed || grant.seq <= covered) {
        grants.delete(key);
        changed = true;
      }
    }
    if (grants.size === 0) this.sessions.delete(sessionID);
    if (changed) this.save();
  }

  /** The items of a send: the host's copies, if it added every file, folder and selection of them. */
  check(sessionID: string, items: readonly ContextItem[]): GrantCheck {
    const grants = this.sessions.get(sessionID);
    const checked: ContextItem[] = [];
    for (const item of items) {
      if (item.kind === 'agent') {
        checked.push(item);
        continue;
      }
      const grant = grants?.get(contextKey(item));
      if (!grant) return { ok: false, item };
      checked.push(grant.item);
    }
    return { ok: true, items: checked };
  }

  /** A send that worked: its items leave the set, as they leave the chips row. */
  sent(sessionID: string, items: readonly ContextItem[]): void {
    const grants = this.sessions.get(sessionID);
    if (!grants) return;
    let changed = false;
    for (const item of items) changed = grants.delete(contextKey(item)) || changed;
    if (grants.size === 0) this.sessions.delete(sessionID);
    if (changed) this.save();
  }

  /**
   * The chat editor of a session closed: all its items go, listed or not (#197), so no path waits
   * in the workspace state for a tab that is gone. Its saved state goes with the tab. A tab the user
   * reopens (Reopen Closed Editor) shows its chips again, but they no longer send: the send names
   * the first, and the user adds them again. A window that closes or reloads closes no chat editor
   * here: its items stay for the chips VS Code restores.
   */
  closed(sessionID: string): void {
    if (this.sessions.delete(sessionID)) this.save();
  }

  /** The number of items of a session in the set. */
  size(sessionID: string): number {
    return this.sessions.get(sessionID)?.size ?? 0;
  }

  /** The counter and the sessions (#197; a build before kept the sessions alone, as an array). */
  private save(): void {
    this.persist?.save({
      seq: this.seq,
      sessions: [...this.sessions].map(([sessionID, grants]) => ({
        sessionID,
        items: [...grants.values()].map(({ item, listed, seq }) => ({ item, listed, seq })),
      })),
    });
  }

  /** The kept set; anything in it that is not as `save` writes it is dropped on its own. */
  private load(): void {
    let raw: unknown;
    try {
      raw = this.persist?.load();
    } catch {
      return;
    }
    // The counter, if kept (#197); a broken one counts as none, the kept items still raise it.
    if (isRecord(raw) && isContextSeq(raw.seq)) this.seq = raw.seq;
    // The sessions; an array alone is what a build before #197 kept.
    const sessions = isRecord(raw) ? raw.sessions : raw;
    if (!Array.isArray(sessions)) return;
    for (const entry of (sessions as unknown[]).slice(-MAX_GRANT_SESSIONS)) {
      if (!isRecord(entry)) continue;
      const { sessionID, items } = entry;
      if (typeof sessionID !== 'string' || sessionID === '') continue;
      if (sessionID.length > MAX_SESSION_ID_LENGTH || !Array.isArray(items)) continue;
      const grants = new Map<string, Grant>();
      for (const value of (items as unknown[]).slice(-MAX_GRANTS)) {
        if (!isRecord(value)) continue;
        const item = contextItemOf(value.item);
        if (!item || item.kind === 'agent') continue;
        // Without a number (or a broken one): 0, so the next saved state covers it.
        const seq = isContextSeq(value.seq) ? value.seq : 0;
        this.seq = Math.max(this.seq, seq);
        grants.set(contextKey(item), { item, listed: value.listed === true, seq });
      }
      if (grants.size > 0) {
        this.sessions.delete(sessionID);
        this.sessions.set(sessionID, grants);
      }
    }
  }
}

/**
 * At most `MAX_GRANTS`: the oldest the webview never listed go. A listed item stays: a saved state
 * lists at most `MAX_CONTEXT_ITEMS` (half the cap), so the cap is met before one is due. Only a
 * workspace state written by something else can hold more listed ones; then the oldest go.
 */
function trim(grants: Map<string, Grant>): void {
  for (const [key, grant] of grants) {
    if (grants.size <= MAX_GRANTS) return;
    if (!grant.listed) grants.delete(key);
  }
  for (const key of grants.keys()) {
    if (grants.size <= MAX_GRANTS) return;
    grants.delete(key);
  }
}
