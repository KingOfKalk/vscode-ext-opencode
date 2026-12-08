// The changed files under each answer (SPEC-CHG-02 per message, FR-CHG-01, -18; #228), host side:
// which message of the history ends a turn, so that it carries the turn's changes
// (`ViewMessage.changes`), what of the review manager's list goes to the webview, and the sizes of
// binary files, read with `workspace.fs.stat` for paths inside a workspace folder only.
//
// The paths come from OpenCode's turn diff (the review manager), never from the webview. No VS Code
// API here: the caller passes the stat; the unit tests drive it with plain objects.
import type { ViewTurnChanges } from './protocol';
import { type Message, turnsOf } from '../store/model';

/** The message that ends a turn of the history, and what the turn did. */
export interface TurnEnd {
  /** The turn: the ID of its user message, which `diffQuery` names. */
  turn: string;
  /** Its steps named changed files (`step.ended.files`). */
  files: boolean;
  /** It ran a tool call: with no snapshots it may have changed files nobody listed (F4). */
  tools: boolean;
  /**
   * A staged revert took it back (SPEC-CHG-07): its last message is not before the boundary
   * (OpenCode's message IDs ascend, so a boundary off the loaded pages counts too).
   */
  reverted: boolean;
}

/**
 * The last assistant message of every turn of a history that a diff can name (not a synthetic
 * turn, P4), by its ID: the block of changed files goes under it, by the answer's footer. `boundary`:
 * the message a staged revert goes back to (`SessionRecord.revert.messageID`), if any.
 * `starts`: the user messages the review index says start a turn (`SessionStore.reviewTurns`):
 * messages reduced from events have no `idle` record, so two turns sent since the history was
 * read would otherwise read as one (as the revert's pre-check and the review manager split them).
 */
export function turnEnds(
  messages: readonly Message[],
  boundary?: string,
  starts: ReadonlySet<string> = new Set(),
): Map<string, TurnEnd> {
  const ends = new Map<string, TurnEnd>();
  const byId = new Map(messages.map((message) => [message.id, message]));
  for (const turn of turnsOf(messages, starts)) {
    if (turn.synthetic) continue;
    let last: string | undefined;
    let tools = false;
    for (const id of turn.messages) {
      const message = byId.get(id);
      if (message?.kind !== 'assistant') continue;
      last = id;
      tools ||= message.parts.some((part) => part.kind === 'tool');
    }
    if (last === undefined) continue;
    const reverted = boundary !== undefined && last >= boundary;
    ends.set(last, { turn: turn.id, files: turn.files.length > 0, tools, reverted });
  }
  return ends;
}

/**
 * What of a turn's changes the answer shows (SPEC-CHG-02): nothing for a turn without changed
 * files (0 files: no block), a synthetic or reverted turn (`unavailable`) or a turn whose first
 * read has not come while its steps named no file; a note in place of the block where OpenCode
 * keeps no snapshots, for a turn that ran a tool call (it may have changed files, F4); else the
 * list, with the sizes of binary files that `size` knows. A turn a staged revert took back says so.
 */
export function shownChanges(
  changes: ViewTurnChanges | undefined,
  end: TurnEnd,
  size: (path: string) => number | undefined,
): ViewTurnChanges | undefined {
  if (!changes || changes.state === 'unavailable') return undefined;
  if (changes.state === 'snapshotsOff') {
    if (!end.tools) return undefined;
    return { turn: changes.turn, state: 'snapshotsOff', files: [], ...reverted(end) };
  }
  if (changes.files.length === 0 && (changes.state === 'ready' || !end.files)) return undefined;
  const files = changes.files.map((file) => {
    if (!file.binary || file.size !== undefined || file.kind === 'deleted') return file;
    const bytes = size(file.path);
    return bytes === undefined ? file : { ...file, size: bytes };
  });
  return { ...changes, files, ...reverted(end) };
}

const reverted = (end: TurnEnd): { reverted?: true } => (end.reverted ? { reverted: true } : {});

/** At most this many sizes are kept, the oldest go first; and this many stats run at once. */
export const MAX_KEPT_SIZES = 5_000;
export const MAX_SIZE_READS = 4;

/**
 * The sizes of binary files (FR-CHG-18: "added, binary, 2.0 MB"): OpenCode's diff has no size for
 * them, so the host reads it (`stat`: `workspace.fs.stat` of the path the file resolver finds in a
 * workspace folder; undefined for none). Each path of a turn is read once; a read that ends tells
 * `changed`, so that the answer shows the size.
 */
export class ChangeSizes {
  private readonly sizes = new Map<string, number | null>();
  private readonly waiting: { key: string; sessionID: string; turn: string; path: string }[] = [];
  private reading = 0;
  private disposed = false;

  constructor(
    private readonly stat: (sessionID: string, path: string) => Promise<number | undefined>,
    private readonly changed: (sessionID: string, turn: string) => void,
  ) {}

  /** The size of a binary file of a turn if read; starts its read if it was never asked for. */
  get(sessionID: string, turn: string, path: string): number | undefined {
    const key = JSON.stringify([sessionID, turn, path]);
    const known = this.sizes.get(key);
    if (known !== undefined) return known ?? undefined;
    if (this.disposed) return undefined;
    // Asked: null until the read ends, so that it is asked once.
    this.keep(key, null);
    this.waiting.push({ key, sessionID, turn, path });
    this.next();
    return undefined;
  }

  /** Forgets the sizes of a session (its chat editor closed, it was deleted). */
  forget(sessionID: string): void {
    const prefix = JSON.stringify([sessionID]).slice(0, -1);
    for (const key of [...this.sizes.keys()]) if (key.startsWith(prefix)) this.sizes.delete(key);
  }

  dispose(): void {
    this.disposed = true;
    this.waiting.length = 0;
    this.sizes.clear();
  }

  private keep(key: string, size: number | null): void {
    this.sizes.delete(key);
    this.sizes.set(key, size);
    while (this.sizes.size > MAX_KEPT_SIZES) {
      const oldest = this.sizes.keys().next().value;
      if (oldest === undefined) break;
      this.sizes.delete(oldest);
    }
  }

  private next(): void {
    while (this.reading < MAX_SIZE_READS && !this.disposed) {
      const item = this.waiting.shift();
      if (!item) return;
      this.reading++;
      void this.stat(item.sessionID, item.path)
        .then(
          (size) => size,
          () => undefined,
        )
        .then((size) => {
          this.reading--;
          if (this.disposed) return;
          if (size !== undefined && Number.isSafeInteger(size) && size >= 0) {
            // Kept only while the ask is: a session forgotten meanwhile stays forgotten.
            if (this.sizes.has(item.key)) {
              this.keep(item.key, size);
              this.changed(item.sessionID, item.turn);
            }
          }
          this.next();
        });
    }
  }
}
