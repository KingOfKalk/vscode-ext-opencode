// The changed files under each answer (SPEC-CHG-02 per message, FR-CHG-01, -18; #228), host side:
// which message of the history ends a turn, so that it carries the turn's changes
// (`ViewMessage.changes`), what of the review manager's list goes to the webview, and the sizes of
// binary files, read with `workspace.fs.stat` for paths inside a workspace folder only.
// The session's changes panel (SPEC-CHG-02 per session, #254): its turns, newest first, the header's
// count of distinct paths, and its groups, of which only the open ones are read.
//
// The paths come from OpenCode's turn diff (the review manager), never from the webview. No VS Code
// API here: the caller passes the stat; the unit tests drive it with plain objects.
import {
  type ChangesGroupQuery,
  MAX_GROUP_TITLE,
  MAX_OPEN_GROUPS,
  MAX_PANEL_ROWS,
  MAX_VIEW_CHANGES,
  OPEN_GROUPS,
  SHOWN_CHANGES,
  type ViewChangesGroup,
  type ViewTurnChanges,
} from './protocol';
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

  /** The size of a binary file of a turn if read; asks for nothing (review 1 of #254). */
  peek(sessionID: string, turn: string, path: string): number | undefined {
    return this.sizes.get(JSON.stringify([sessionID, turn, path])) ?? undefined;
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

/** What the session's changes panel needs of the review manager (`ReviewManager` has all of it). */
export interface PanelSource {
  /** The paths of a turn's list where the cache holds it; reads nothing. */
  cachedPaths(sessionID: string, turn: string): readonly string[] | undefined;
  /** How many of the paths are reviewed; reads nothing. */
  reviewedOf(sessionID: string, turn: string, paths: Iterable<string>): number;
  /** Whether the turn still runs. */
  running(sessionID: string, turn: string): boolean;
  /** A page of the turn's rows: reads the turn if its list is not in the cache. */
  viewChanges(sessionID: string, turn: string, page?: number): ViewTurnChanges | undefined;
  /** A page of the turn's rows as far as the cache knows them; reads nothing (review 1). */
  peekChanges(sessionID: string, turn: string, page?: number): ViewTurnChanges | undefined;
}

/** A turn of the history with changed files, as the session's changes panel lists it (#254). */
export interface PanelTurn {
  turn: string;
  /** The last message of its answer (`turnEnds`). */
  messageID: string;
  end: TurnEnd;
  title: string;
  at?: number;
  /** Its paths: its list where the cache holds it, else its steps' files. */
  paths: readonly string[];
}

/** The first line of a user message, without the space round it, cut to `MAX_GROUP_TITLE`. */
export function groupTitle(text: string): string {
  const line = /^\s*([^\r\n]*)/u.exec(text)?.[1] ?? '';
  const trimmed = line.trim();
  return trimmed.length > MAX_GROUP_TITLE ? `${trimmed.slice(0, MAX_GROUP_TITLE - 1)}…` : trimmed;
}

/**
 * The turns of a history that the session's changes panel lists (SPEC-CHG-02 per session, #254),
 * newest first: each turn that ends in an answer (`ends`) and names at least one changed file, by
 * its list where the cache holds it, else by its steps' files (`HistoryTurn.files`). Reads nothing.
 */
export function panelTurns(
  sessionID: string,
  messages: readonly Message[],
  ends: ReadonlyMap<string, TurnEnd>,
  starts: ReadonlySet<string>,
  source: Pick<PanelSource, 'cachedPaths'>,
): PanelTurn[] {
  const endOf = new Map([...ends].map(([messageID, end]) => [end.turn, { messageID, end }]));
  const byId = new Map(messages.map((message) => [message.id, message]));
  const turns: PanelTurn[] = [];
  for (const turn of turnsOf(messages, starts)) {
    const found = endOf.get(turn.id);
    if (!found) continue;
    const paths = source.cachedPaths(sessionID, turn.id) ?? turn.files;
    if (paths.length === 0) continue;
    const user = byId.get(turn.id);
    const listed: PanelTurn = {
      turn: turn.id,
      messageID: found.messageID,
      end: found.end,
      title: user?.kind === 'user' ? groupTitle(user.text) : '',
      paths,
    };
    if (turn.at > 0) listed.at = turn.at;
    turns.push(listed);
  }
  return turns.reverse();
}

/** The header's "Changes (n)": the distinct paths of the turns, a path of 5 turns once (#254). */
export function changeCount(turns: readonly PanelTurn[]): number {
  const paths = new Set<string>();
  for (const turn of turns) for (const path of turn.paths) paths.add(path);
  return paths.size;
}

/** A group's page asked for, cut to the pages the turn has (a page past the end: the last one). */
const pageOf = (asked: number, files: number): number =>
  Math.max(0, Math.min(asked, Math.ceil(files / MAX_VIEW_CHANGES) - 1));

/**
 * What one query of the panel read and asked for (review 1 of #254): each turn is read at most once
 * per query, and each row's size asked at most once; the answers sent again on every change of the
 * flush only look into the caches. A new query starts a new one.
 */
export interface PanelAsks {
  /** The turns whose read this query started. */
  readonly read: Set<string>;
  /** By turn and page, how many of its first rows' sizes this query asked for. */
  readonly sized: Map<string, number>;
}

/** The sizes of binary files the panel shows (`ChangeSizes`): asked for, or only looked up. */
export interface PanelSizes {
  get(turn: string, path: string): number | undefined;
  peek(turn: string, path: string): number | undefined;
}

/**
 * The open groups, in the order they get rows: those the query opened, the newest choice first (a
 * link of an answer, a group the user just opened), then the first `OPEN_GROUPS` it did not close.
 */
function openOrder(turns: readonly PanelTurn[], query: readonly ChangesGroupQuery[]): number[] {
  const indexOf = new Map(turns.map((turn, index) => [turn.turn, index]));
  const closed = new Set(query.filter((group) => !group.open).map((group) => group.turn));
  const order = new Set<number>();
  for (let at = query.length - 1; at >= 0; at--) {
    const group = query[at];
    const index = group?.open ? indexOf.get(group.turn) : undefined;
    if (index !== undefined) order.add(index);
  }
  for (let index = 0; index < Math.min(turns.length, OPEN_GROUPS); index++) {
    const turn = turns[index];
    if (turn && !closed.has(turn.turn)) order.add(index);
  }
  return [...order];
}

/**
 * The groups of the panel (#254): one per turn of `panelTurns`, with its counts and review states;
 * the open ones (among the first `OPEN_GROUPS` unless the query closed them, or opened by the query)
 * with the rows of their page: the first `SHOWN_CHANGES`, or the whole page once the group shows
 * all. At most `MAX_OPEN_GROUPS` groups and `MAX_PANEL_ROWS` rows get rows, those the query opened
 * first; the others say so (`unloaded: 'tooMany'`). A group is read only when it is open, and at
 * most once per query (`asks`): one the cache let go after that says so (`unloaded: 'evicted'`) and
 * is read again only by the next query, so that no answer sent again reads anything (review 1).
 * The query names turns; one the history does not list is ignored.
 */
export function panelGroups(
  sessionID: string,
  turns: readonly PanelTurn[],
  query: readonly ChangesGroupQuery[],
  source: PanelSource,
  sizes: PanelSizes,
  asks: PanelAsks,
): ViewChangesGroup[] {
  const asked = new Map(query.map((group) => [group.turn, group]));
  const groups = turns.map((turn): ViewChangesGroup => {
    const group: ViewChangesGroup = {
      turn: turn.turn,
      messageID: turn.messageID,
      title: turn.title,
      files: turn.paths.length,
      reviewed: source.reviewedOf(sessionID, turn.turn, turn.paths),
    };
    if (turn.at !== undefined) group.at = turn.at;
    if (turn.end.reverted) group.reverted = true;
    if (source.running(sessionID, turn.turn)) group.running = true;
    return group;
  });
  let opened = 0;
  let rows = 0;
  for (const index of openOrder(turns, query)) {
    const turn = turns[index];
    const group = groups[index];
    if (!turn || !group) continue;
    if (opened >= MAX_OPEN_GROUPS || rows >= MAX_PANEL_ROWS) {
      group.unloaded = 'tooMany';
      continue;
    }
    const choice = asked.get(turn.turn);
    const page = pageOf(choice?.page ?? 0, turn.paths.length);
    let view = source.peekChanges(sessionID, turn.turn, page);
    if (view === undefined) {
      if (asks.read.has(turn.turn)) {
        group.unloaded = 'evicted';
        continue;
      }
      asks.read.add(turn.turn);
      view = source.viewChanges(sessionID, turn.turn, page);
    }
    if (!view) continue;
    const shown =
      choice?.all === true ? view.files.length : Math.min(view.files.length, SHOWN_CHANGES);
    if (rows + shown > MAX_PANEL_ROWS) {
      group.unloaded = 'tooMany';
      continue;
    }
    opened++;
    rows += shown;
    const cut: ViewTurnChanges =
      shown < view.files.length ? { ...view, files: view.files.slice(0, shown) } : view;
    // The sizes of the rows this query has not asked for yet are asked; the others only looked up.
    const key = `${turn.turn}/${String(page)}`;
    const sized = asks.sized.get(key) ?? 0;
    const ask = new Set(cut.files.slice(sized).map((file) => file.path));
    const changes = shownChanges(
      cut,
      turn.end,
      (path) => (ask.has(path) ? sizes.get(turn.turn, path) : sizes.peek(turn.turn, path)),
      true,
    );
    if (cut.state !== 'loading') asks.sized.set(key, Math.max(sized, cut.files.length));
    group.rows = {
      page,
      changes: changes ?? {
        turn: turn.turn,
        state: view.state === 'loading' ? 'loading' : 'ready',
        files: [],
      },
    };
    if (shown < view.files.length) group.rows.cut = view.files.length - shown;
    // The read may know more files than the steps named.
    group.files = Math.max(
      group.files,
      page * MAX_VIEW_CHANGES + view.files.length + (view.moreChanges ?? 0),
    );
  }
  return groups;
}
