// The changed files under each answer (SPEC-CHG-02 per message, FR-CHG-01, -18; #228), host side:
// which message of the history ends a turn, so that it carries the turn's changes
// (`ViewMessage.changes`), what of the review manager's list goes to the webview, and the sizes of
// binary files, read with `workspace.fs.stat` for paths inside a workspace folder only.
//
// The paths come from OpenCode's turn diff (the review manager), never from the webview. No VS Code
// API here: the caller passes the stat; the unit tests drive it with plain objects.
import { SHOWN_CHANGES, type ViewTurnChanges } from './protocol';
import { type Message, turnsOf } from '../store/model';
import { isBefore } from '../store/state';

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
    // The ID-order rule of the store (`isBefore`), in one place.
    const reverted = boundary !== undefined && !isBefore(last, boundary);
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
 * Only the rows the block shows ask for a size: the first `SHOWN_CHANGES` until "Show all" (`all`,
 * #249).
 */
export function shownChanges(
  changes: ViewTurnChanges | undefined,
  end: TurnEnd,
  size: (path: string) => number | undefined,
  all = false,
): ViewTurnChanges | undefined {
  if (!changes || changes.state === 'unavailable') return undefined;
  if (changes.state === 'snapshotsOff') {
    if (!end.tools) return undefined;
    return { turn: changes.turn, state: 'snapshotsOff', files: [], ...reverted(end) };
  }
  if (changes.files.length === 0 && (changes.state === 'ready' || !end.files)) return undefined;
  const files = changes.files.map((file, index) => {
    if (!file.binary || file.size !== undefined || file.kind === 'deleted') return file;
    if (!all && index >= SHOWN_CHANGES) return file;
    const bytes = size(file.path);
    return bytes === undefined ? file : { ...file, size: bytes };
  });
  return { ...changes, files, ...reverted(end) };
}

const reverted = (end: TurnEnd): { reverted?: true } => (end.reverted ? { reverted: true } : {});

/**
 * At most this many sizes are kept, the oldest go first; this many batches are read at once, and a
 * batch holds at most this many files of one session (one file resolver, one Git root, one
 * re-send of each turn it holds; #249).
 */
export const MAX_KEPT_SIZES = 5_000;
export const MAX_SIZE_READS = 4;
export const MAX_SIZE_BATCH = 50;

/**
 * The sizes of binary files (FR-CHG-18: "added, binary, 2.0 MB"): OpenCode's diff has no size for
 * them, so the host reads it (`stat`: `workspace.fs.stat` of each path the file resolver finds in
 * a workspace folder; undefined for none), the size the file has now. Each path of a turn is read
 * once, in batches of one session's files; a batch that ends tells `changed` once per turn whose
 * sizes it read, so that the answer shows them.
 */
interface SizeAsk {
  key: string;
  sessionID: string;
  turn: string;
  path: string;
}

export class ChangeSizes {
  private readonly sizes = new Map<string, number | null>();
  private waiting: SizeAsk[] = [];
  private reading = 0;
  private disposed = false;

  constructor(
    private readonly stat: (
      sessionID: string,
      paths: readonly string[],
    ) => Promise<readonly (number | undefined)[]>,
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
    // The batch starts once the caller asked for every row it shows (in the same tick).
    if (this.waiting.length === 1) queueMicrotask(() => this.next());
    return undefined;
  }

  /** Forgets the sizes of a session (its chat editor closed, it was deleted). */
  forget(sessionID: string): void {
    const prefix = JSON.stringify([sessionID]).slice(0, -1);
    for (const key of [...this.sizes.keys()]) if (key.startsWith(prefix)) this.sizes.delete(key);
    // Its files that wait are not read: nobody shows them any more.
    this.waiting = this.waiting.filter((item) => item.sessionID !== sessionID);
  }

  dispose(): void {
    this.disposed = true;
    this.waiting = [];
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
    while (this.reading < MAX_SIZE_READS && !this.disposed && this.waiting.length > 0) {
      // The oldest waiting file's session, and up to `MAX_SIZE_BATCH` of its files.
      const sessionID = this.waiting[0]?.sessionID;
      // One pass: the batch, the files of other sessions in their order, and the rest as it is.
      const batch: SizeAsk[] = [];
      const others: SizeAsk[] = [];
      let index = 0;
      for (; index < this.waiting.length && batch.length < MAX_SIZE_BATCH; index++) {
        const item = this.waiting[index];
        if (item === undefined) continue;
        if (item.sessionID === sessionID) batch.push(item);
        else others.push(item);
      }
      this.waiting = others.concat(this.waiting.slice(index));
      if (sessionID === undefined || batch.length === 0) return;
      this.reading++;
      void this.stat(
        sessionID,
        batch.map((item) => item.path),
      )
        .then(
          (sizes) => sizes,
          () => [],
        )
        .then((sizes) => {
          this.reading--;
          if (this.disposed) return;
          const turns = new Set<string>();
          for (const [index, item] of batch.entries()) {
            const size = sizes[index];
            if (size === undefined || !Number.isSafeInteger(size) || size < 0) continue;
            // Kept only while the ask is: a session forgotten meanwhile stays forgotten.
            if (!this.sizes.has(item.key)) continue;
            this.keep(item.key, size);
            turns.add(item.turn);
          }
          for (const turn of turns) this.changed(sessionID, turn);
          this.next();
        });
    }
  }
}
