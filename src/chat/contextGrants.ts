// The context items a chat editor may send (SPEC-CHAT-09, #168): the host decides which paths go to
// OpenCode, never the webview. The webview renders model output, so the items of its `send` are
// untrusted (overview §3.4): a script in it could name any file it guesses. The host keeps, per
// session, the items it added itself (Send to OpenCode, the `+`, Fix with OpenCode; the checked
// path in each item's URI), by `contextKey`. A send carries only items of that set, by the host's
// copy; one item that is not in it refuses the send. The agent chips name no path: they pass as
// they are.
//
// The set shrinks with the chips row: a send that worked takes out what it sent (as the draft loses
// the text), and a saved state of the webview that no longer lists an item it listed before takes it
// out (a chip removed). A saved state never adds an item: an item the host added stays until the
// webview has listed it once, so a saved state on its way while the host adds the item cannot take
// it out. It lives in the workspace state (`persist`), so the chips a chat editor restores after a
// reload still send; the restored saved state alone grants nothing. At most `MAX_GRANTS` per
// session (the oldest the webview never listed go first, then the oldest) and `MAX_GRANT_SESSIONS`
// sessions (the least recently changed go first).
import { contextItemOf, contextKey } from './contextItems';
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

/** One item the host added: its copy, and whether a saved state of the webview listed it. */
interface Grant {
  item: ContextItem;
  listed: boolean;
}

/** What a send may carry: the host's copies of its items, or the first item the host never added. */
export type GrantCheck = { ok: true; items: ContextItem[] } | { ok: false; item: ContextItem };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export class ContextGrants {
  /** By session, the least recently changed first; by key, the oldest first. */
  private readonly sessions = new Map<string, Map<string, Grant>>();

  constructor(private readonly persist?: GrantPersistence) {
    this.load();
  }

  /** The items the host adds to the chips row of a session's chat editor. */
  add(sessionID: string, items: readonly ContextItem[]): void {
    const added = items.filter((item) => item.kind !== 'agent');
    if (added.length === 0) return;
    const grants = this.sessions.get(sessionID) ?? new Map<string, Grant>();
    this.sessions.delete(sessionID);
    this.sessions.set(sessionID, grants);
    for (const item of added) {
      const key = contextKey(item);
      grants.delete(key);
      // Not listed yet: a saved state on its way does not take it out.
      grants.set(key, { item, listed: false });
    }
    trim(grants);
    for (const oldest of this.sessions.keys()) {
      if (this.sessions.size <= MAX_GRANT_SESSIONS) break;
      this.sessions.delete(oldest);
    }
    this.save();
  }

  /**
   * The items a saved state of the chat editor lists: each that is in the set counts as listed; one
   * listed before and not now was removed, and goes. Adds nothing.
   */
  listed(sessionID: string, items: readonly ContextItem[]): void {
    const grants = this.sessions.get(sessionID);
    if (!grants) return;
    const keys = new Set(items.map(contextKey));
    let changed = false;
    for (const [key, grant] of grants) {
      if (keys.has(key)) {
        if (!grant.listed) {
          grant.listed = true;
          changed = true;
        }
      } else if (grant.listed) {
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

  /** The number of items of a session in the set. */
  size(sessionID: string): number {
    return this.sessions.get(sessionID)?.size ?? 0;
  }

  private save(): void {
    this.persist?.save(
      [...this.sessions].map(([sessionID, grants]) => ({
        sessionID,
        items: [...grants.values()].map(({ item, listed }) => ({ item, listed })),
      })),
    );
  }

  /** The kept set; anything in it that is not as `save` writes it is dropped on its own. */
  private load(): void {
    let raw: unknown;
    try {
      raw = this.persist?.load();
    } catch {
      return;
    }
    if (!Array.isArray(raw)) return;
    for (const entry of (raw as unknown[]).slice(-MAX_GRANT_SESSIONS)) {
      if (!isRecord(entry)) continue;
      const { sessionID, items } = entry;
      if (typeof sessionID !== 'string' || sessionID === '') continue;
      if (sessionID.length > MAX_SESSION_ID_LENGTH || !Array.isArray(items)) continue;
      const grants = new Map<string, Grant>();
      for (const value of (items as unknown[]).slice(-MAX_GRANTS)) {
        if (!isRecord(value)) continue;
        const item = contextItemOf(value.item);
        if (!item || item.kind === 'agent') continue;
        grants.set(contextKey(item), { item, listed: value.listed === true });
      }
      if (grants.size > 0) {
        this.sessions.delete(sessionID);
        this.sessions.set(sessionID, grants);
      }
    }
  }
}

/** At most `MAX_GRANTS`: the oldest the webview never listed go first, then the oldest. */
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
