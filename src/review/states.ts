// The review states of the changes (SPEC-CHG-01, decision 5 of #16): kept in OpenCode, in
// `Session.metadata["vscodeExt.review"]`, so a reload and other windows see them.
//
// - Only `accepted` and `discarded` are written; a change without an entry is `unreviewed`.
// - At most `MAX_REVIEW_ENTRIES` entries in all: past that, the oldest turns go whole and every
//   change of a turn that started at or before `acceptedBefore` counts as accepted, unless an entry
//   says otherwise. A single turn past the cap keeps its `discarded` entries only.
// - Shape: `{turns: {[turnID]: {at, files: {[path]: "accepted" | "discarded"}}}, acceptedBefore?}`.
//   `at` is when the turn started (epoch ms), so the oldest turns are known without the history.
//   The object leaves room for the keys of later versions (the task of a result summary, #235).
// - Every write goes through `MetadataWriter` (SPEC-CHG-11): read, change this key, keep every
//   other one, also those of other clients, write the whole object, one write per session at a
//   time. The states of one burst (Accept all of 1,000 files) are one write.
// No VS Code API here: the unit tests drive it with a fake writer.
import { isRecord, type Json, num } from '../api/json';
import type { MetadataWriter } from '../permissions/modes';

/** The metadata key of the review states. */
export const REVIEW_KEY = 'vscodeExt.review';

/** The review states keep at most this many entries (decision 5 of #16). */
export const MAX_REVIEW_ENTRIES = 2_000;

/** A turn ID or a path longer than this is not kept (a path of 4,096 is the usual OS limit). */
const MAX_KEY_LENGTH = 4_096;

/** What a change's review state can be after the write (SPEC-CHG-05; per change in v0.7.0). */
export type ReviewState = 'unreviewed' | 'accepted' | 'discarded';

/** The states written: `unreviewed` is the absence of an entry. */
export type StoredState = Exclude<ReviewState, 'unreviewed'>;

export interface StoredTurn {
  /** When the turn started (epoch ms). */
  at: number;
  files: Record<string, StoredState>;
}

export interface StoredReview {
  turns: Record<string, StoredTurn>;
  /** Every change of a turn that started at or before this time counts as accepted. */
  acceptedBefore?: number;
}

const isStored = (value: unknown): value is StoredState =>
  value === 'accepted' || value === 'discarded';

/** A turn ID or path to keep: not empty, not too long, and no key that would change a prototype. */
const isKey = (key: string) => key !== '' && key !== '__proto__' && key.length <= MAX_KEY_LENGTH;

/** The review states of a session's metadata, read leniently: anything malformed is left out. */
export function reviewOf(metadata: unknown): StoredReview {
  const raw = isRecord(metadata) ? metadata[REVIEW_KEY] : undefined;
  const review: StoredReview = { turns: {} };
  if (!isRecord(raw)) return review;
  const before = num(raw.acceptedBefore);
  if (before !== undefined && Number.isFinite(before)) review.acceptedBefore = before;
  if (!isRecord(raw.turns)) return review;
  for (const [turnID, turn] of Object.entries(raw.turns)) {
    if (!isKey(turnID) || !isRecord(turn) || !isRecord(turn.files)) continue;
    const at = num(turn.at);
    if (at === undefined || !Number.isFinite(at)) continue;
    const files: Record<string, StoredState> = {};
    for (const [path, state] of Object.entries(turn.files)) {
      if (isKey(path) && isStored(state)) files[path] = state;
    }
    review.turns[turnID] = { at, files };
  }
  return review;
}

/**
 * The review state of one change: its entry, else `accepted` for a turn that started at or before
 * `acceptedBefore` (the turn's own `at`, or `at` as the caller knows it), else `unreviewed`.
 */
export function stateOf(
  review: StoredReview,
  turnID: string,
  path: string,
  at: number | undefined,
): ReviewState {
  const turn = Object.hasOwn(review.turns, turnID) ? review.turns[turnID] : undefined;
  const entry = turn && Object.hasOwn(turn.files, path) ? turn.files[path] : undefined;
  if (entry) return entry;
  const started = turn?.at ?? at;
  return review.acceptedBefore !== undefined &&
    started !== undefined &&
    started <= review.acceptedBefore
    ? 'accepted'
    : 'unreviewed';
}

/** New states of one turn: the time it started and the state per path. */
export interface TurnStates {
  at: number;
  files: ReadonlyMap<string, ReviewState>;
}

/**
 * The metadata with new review states: `changes` by turn ID, each path set (`unreviewed` removes
 * its entry), trimmed to `MAX_REVIEW_ENTRIES`. Every other key is kept, also those of other
 * clients. Undefined if nothing changes (no write).
 */
export function withStates(
  metadata: Json,
  changes: ReadonlyMap<string, TurnStates>,
): Json | undefined {
  const review = reviewOf(metadata);
  const turns = new Map(Object.entries(review.turns));
  let changed = false;
  for (const [turnID, update] of changes) {
    if (!isKey(turnID)) continue;
    const turn = turns.get(turnID) ?? { at: update.at, files: {} };
    for (const [path, state] of update.files) {
      if (!isKey(path) || (turn.files[path] ?? 'unreviewed') === state) continue;
      changed = true;
      if (state === 'unreviewed') delete turn.files[path];
      else turn.files[path] = state;
    }
    if (Object.keys(turn.files).length > 0) turns.set(turnID, turn);
    else turns.delete(turnID);
  }
  if (!changed) return undefined;
  const trimmed = trim(turns, review.acceptedBefore);
  const next: Json = { turns: Object.fromEntries(trimmed.turns) };
  if (trimmed.acceptedBefore !== undefined) next.acceptedBefore = trimmed.acceptedBefore;
  return { ...(isRecord(metadata) ? metadata : {}), [REVIEW_KEY]: next };
}

/**
 * At most `MAX_REVIEW_ENTRIES` entries: the oldest turns go (by `at`, then ID), and the time of
 * the newest one that went becomes `acceptedBefore`. A single turn past the cap keeps its
 * `discarded` entries (in path order, up to the cap), the rest count as accepted.
 */
function trim(
  turns: Map<string, StoredTurn>,
  acceptedBefore: number | undefined,
): { turns: Map<string, StoredTurn>; acceptedBefore?: number } {
  const count = () => [...turns.values()].reduce((n, t) => n + Object.keys(t.files).length, 0);
  let total = count();
  if (total <= MAX_REVIEW_ENTRIES) return { turns, acceptedBefore };
  const order = [...turns.entries()].sort(([a, x], [b, y]) => x.at - y.at || (a < b ? -1 : 1));
  let before = acceptedBefore;
  const later = (at: number) => (before === undefined ? at : Math.max(before, at));
  for (const [turnID, turn] of order) {
    if (total <= MAX_REVIEW_ENTRIES) break;
    if (turns.size > 1) {
      turns.delete(turnID);
      total -= Object.keys(turn.files).length;
      before = later(turn.at);
      continue;
    }
    // The last turn left: its accepted entries are implied by `acceptedBefore`.
    const discarded = Object.keys(turn.files)
      .filter((path) => turn.files[path] === 'discarded')
      .sort()
      .slice(0, MAX_REVIEW_ENTRIES);
    turn.files = Object.fromEntries(discarded.map((path) => [path, 'discarded' as const]));
    before = later(turn.at);
    total = discarded.length;
  }
  return before === undefined ? { turns } : { turns, acceptedBefore: before };
}

/**
 * Writes review states, one write per session and burst: the states set while a write of the
 * session waits for its turn in the `MetadataWriter` go with it.
 */
export class ReviewStates {
  private readonly pending = new Map<string, Map<string, TurnStates>>();
  private readonly queued = new Map<string, Promise<void>>();

  constructor(private readonly writer: Pick<MetadataWriter, 'update'>) {}

  /**
   * Sets the states of changes of one turn (`at`: when it started). Resolves once the write that
   * carries them ended; rejects if it failed (the states are then not kept).
   */
  set(
    sessionID: string,
    turnID: string,
    at: number,
    files: ReadonlyMap<string, ReviewState>,
  ): Promise<void> {
    let session = this.pending.get(sessionID);
    if (!session) {
      session = new Map();
      this.pending.set(sessionID, session);
    }
    const turn = session.get(turnID);
    session.set(turnID, {
      at: turn?.at ?? at,
      files: new Map([...(turn?.files ?? []), ...files]),
    });
    const queued = this.queued.get(sessionID);
    if (queued) return queued;
    const write = this.writer.update(sessionID, (metadata) => {
      // From here on, new states wait for the next write.
      this.queued.delete(sessionID);
      const taken = this.pending.get(sessionID);
      this.pending.delete(sessionID);
      return taken ? withStates(metadata, taken) : undefined;
    });
    this.queued.set(sessionID, write);
    // A write that failed before its change ran (not connected) takes its states along.
    void write.catch(() => {
      if (this.queued.get(sessionID) === write) {
        this.queued.delete(sessionID);
        this.pending.delete(sessionID);
      }
    });
    return write;
  }
}
