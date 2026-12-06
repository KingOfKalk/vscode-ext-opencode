// What Rename and Delete do (SPEC-SES-02, FR-SES-02, FR-SES-11), without the VS Code API: the unit
// tests drive it with fakes, the contract tests with a real OpenCode. Compact is
// `ChatActionRunner.compact` (chat/actions.ts). Log lines name the action and the error type only:
// a title is the user's text and never goes into the log (SPEC-PLAT-04).
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import type { ActionOutcome } from '../chat/actions';
import type { Translate } from '../instance/messages';
import { notifyText, safeType } from '../ui/safeText';

/**
 * A title is at most this many characters (code points) long. OpenCode takes any length (probed
 * with 10,000 and 2,000,000), but a title is a label for a row, a tab and a Quick Pick.
 */
export const MAX_TITLE_LENGTH = 200;

/** A title in a modal or a Notification is cut to this many characters. */
export const SHOWN_TITLE_LENGTH = 80;

/**
 * Characters that are invisible or that change the order of the text: the bidirectional controls
 * (a title could show other text than it holds), the zero-width space and joiners other than the
 * ones emoji sequences need, the word joiner, the BOM, the other format characters and the other
 * default-ignorable ones (the Hangul fillers U+3164, U+115F, U+1160 and U+FFA0 draw nothing: a
 * title of only those is empty).
 */
const FORMAT_CHARACTERS = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/**
 * Kept although they are default-ignorable: the joiners of emoji sequences and of some scripts, and
 * the variation selectors (U+FE00 to U+FE0F, U+E0100 to U+E01EF: text or emoji style, CJK variants).
 */
function kept(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    code === 0x200c ||
    code === 0x200d ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}
/** Lone surrogates are no text; JSON would carry them as escapes. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
/** Controls (tab, newline, escape, NUL, C1), the line and paragraph separators and every white space. */
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}\s]+/gu;

/**
 * The title as one line of visible text: format characters and lone surrogates are removed or
 * replaced, every run of white space and control characters (a pasted newline, a tab, an escape
 * sequence's `ESC`) becomes one space, and the ends are trimmed. Never throws, whatever the input.
 */
export function cleanTitle(raw: string): string {
  return raw
    .replace(LONE_SURROGATE, '\ufffd')
    .replace(FORMAT_CHARACTERS, (character) => (kept(character) ? character : ''))
    .replace(BREAKS, ' ')
    .trim();
}

/** The number of characters (code points) of a text: an emoji counts once. */
export function lengthOf(text: string): number {
  return [...text].length;
}

/** The grapheme clusters of a text, or undefined where `Intl.Segmenter` is not available. */
function graphemes(text: string): string[] | undefined {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return undefined;
  return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(
    (part) => part.segment,
  );
}

/**
 * The first `max` characters (code points) of `text`, and "…" when it was longer. The cut falls
 * between grapheme clusters where the runtime knows them (an emoji with its joiners, a letter with
 * its accents stays whole); a single cluster longer than `max` is cut by code points.
 */
export function cutTitle(text: string, max: number): string {
  if (text.length <= max) return text;
  const characters = [...text];
  if (characters.length <= max) return text;
  let shown = '';
  let count = 0;
  for (const cluster of graphemes(text) ?? characters) {
    const size = lengthOf(cluster);
    if (count + size > max) break;
    shown += cluster;
    count += size;
  }
  return `${shown === '' ? characters.slice(0, max).join('') : shown}…`;
}

export type TitleCheck =
  | { ok: true; title: string }
  | { ok: false; problem: 'empty' }
  | { ok: false; problem: 'tooLong'; length: number };

/**
 * What Rename sends: the cleaned title, or why it is refused. A title that is empty after
 * cleaning (nothing, only spaces, only control characters) is refused: OpenCode would answer 204
 * and change nothing (probed: "" and null are no rename), which looks like a success.
 */
export function checkTitle(raw: string): TitleCheck {
  const title = cleanTitle(raw);
  if (title === '') return { ok: false, problem: 'empty' };
  const length = lengthOf(title);
  if (length > MAX_TITLE_LENGTH) return { ok: false, problem: 'tooLong', length };
  return { ok: true, title };
}

/**
 * The title of a session for a modal, a Notification or the input box: one line, cut, and "Untitled
 * session" for none (`untitled`). A title from the TUI may hold anything.
 */
export function shownTitle(title: string | undefined, untitled: string, max = SHOWN_TITLE_LENGTH) {
  const cleaned = cleanTitle(title ?? '');
  return cleaned === '' ? untitled : cutTitle(cleaned, max);
}

/** What the actions need of the API client. */
export type ManageClient = Pick<ApiClient, 'updateSession' | 'deleteSession'>;

/** What the actions need of the session store (`SessionStore` has all of it). */
export interface ManageStore {
  session(id: string): { title?: string } | undefined;
  /** Every session below `id`, deepest first. */
  descendants(id: string): { id: string }[];
  /** Whether the session or one of its descendants works. */
  treeBusy(id: string): boolean;
}

export interface ManageDeps {
  store: ManageStore;
  /** The client of the running instance, if it is connected. */
  client(): ManageClient | undefined;
  /** Stops the session and its working subagents (`ChatActionRunner.cancel`). */
  stop(sessionID: string): Promise<ActionOutcome>;
  log: { debug(message: string): void; warn(message: string): void };
  t: Translate;
}

/** What a Delete asks the user, read before the modal. */
export interface SessionPlan {
  /** The title as shown in the modal. */
  title: string;
  /** The sessions below it, all depths. */
  children: number;
  /** The session or a subagent works: Delete stops them first. */
  busy: boolean;
}

export type DeleteOutcome =
  /** `ids`: the session and the sessions below it, to close their chat editors. */
  { ok: true; ids: string[] } | { ok: false; error: string };

/**
 * OpenCode's error, or the network error, for a notification and for the log: the type is a plain
 * one (`safeType`), the message has no link, no icon and no hidden character (`notifyText`).
 */
function describe(error: unknown): { type: string; message: string } {
  if (error instanceof OpenCodeError) {
    return { type: safeType(error.type), message: notifyText(error.message) };
  }
  return {
    type: 'Error',
    message: notifyText(error instanceof Error ? error.message : String(error)),
  };
}

export class SessionManager {
  /** Sessions a Delete is under way for: a second one is ignored. */
  private readonly deleting = new Set<string>();

  constructor(private readonly deps: ManageDeps) {}

  /** The title of a session for the input box of Rename: cleaned, not cut. Empty for none. */
  titleOf(sessionID: string): string {
    return cleanTitle(this.deps.store.session(sessionID)?.title ?? '');
  }

  /** What Delete says in its modal; undefined if the session is not known. */
  plan(sessionID: string): SessionPlan | undefined {
    const { store, t } = this.deps;
    const record = store.session(sessionID);
    if (!record) return undefined;
    return {
      title: shownTitle(record.title, t('Untitled session')),
      children: store.descendants(sessionID).length,
      busy: store.treeBusy(sessionID),
    };
  }

  /**
   * SPEC-SES-02 Rename: `PATCH /api/session/{sessionID}` with the cleaned title. A title that
   * equals the current one sends nothing. An empty or too long title is refused here, so a call
   * without the input box's check (another extension, a keybinding) cannot make OpenCode ignore it.
   */
  async rename(sessionID: string, raw: string): Promise<ActionOutcome> {
    const { store, t } = this.deps;
    const client = this.deps.client();
    if (!client) return { ok: false, error: t('Not connected to OpenCode.') };
    const record = store.session(sessionID);
    if (!record) return { ok: false, error: t('This session was deleted.') };
    const checked = checkTitle(raw);
    if (!checked.ok) {
      return {
        ok: false,
        error:
          checked.problem === 'empty'
            ? t('The title must not be empty.')
            : t(
                'The title is too long: {0} characters, {1} at most.',
                checked.length,
                MAX_TITLE_LENGTH,
              ),
      };
    }
    if (checked.title === cleanTitle(record.title ?? '')) return { ok: true };
    try {
      await client.updateSession(sessionID, { title: checked.title });
      return { ok: true };
    } catch (error) {
      const { type, message } = describe(error);
      this.deps.log.warn(`Renaming a session failed: ${type}`);
      return {
        ok: false,
        error: t('The session was not renamed. OpenCode reported: {0}', message),
      };
    }
  }

  /**
   * SPEC-SES-02 Delete, after the user confirmed: a session that works (or whose subagents work)
   * is stopped first, with its subagents (decision 7.2, SPEC-SUB-05), then `DELETE
   * /api/session/{sessionID}` deletes it and every session below it (probed: one `session.deleted`
   * each). A session that is gone already (404: deleted from the TUI meanwhile) counts as deleted.
   * A Stop that fails is logged and the Delete goes on: OpenCode interrupts a working session by
   * itself when it deletes it (probe P7, 204), so the Stop only makes it orderly. One Delete per
   * session at a time.
   */
  async delete(sessionID: string): Promise<DeleteOutcome> {
    const { store, t } = this.deps;
    if (this.deleting.has(sessionID)) {
      return { ok: false, error: t('This session is being deleted already.') };
    }
    if (!this.deps.client()) return { ok: false, error: t('Not connected to OpenCode.') };
    if (!store.session(sessionID)) return { ok: false, error: t('This session was deleted.') };
    this.deleting.add(sessionID);
    try {
      // Read before: the events remove the sessions from the store.
      const ids = [sessionID, ...store.descendants(sessionID).map((child) => child.id)];
      if (store.treeBusy(sessionID)) {
        const stopped = await this.deps.stop(sessionID);
        if (!stopped.ok) this.deps.log.warn('Stopping a session before its Delete failed');
      }
      // The connection may have dropped while the modal or the Stop took its time.
      const client = this.deps.client();
      if (!client) return { ok: false, error: t('Not connected to OpenCode.') };
      try {
        await client.deleteSession(sessionID);
      } catch (error) {
        if (!(error instanceof OpenCodeError && error.status === 404)) {
          const { type, message } = describe(error);
          this.deps.log.warn(`Deleting a session failed: ${type}`);
          return {
            ok: false,
            error: t('The session was not deleted. OpenCode reported: {0}', message),
          };
        }
        this.deps.log.debug('The session to delete was gone already');
      }
      return { ok: true, ids };
    } finally {
      this.deleting.delete(sessionID);
    }
  }
}
