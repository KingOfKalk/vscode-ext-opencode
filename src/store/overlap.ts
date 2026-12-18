// The text a snapshot holds of a part that still streams, against the deltas replayed on top of it
// (SPEC-API-09, #444). From OpenCode 2.4.5 on (opencode#68097) a read of the history mid-step has
// the text of the open text part as broadcast so far: the server appends each batch of deltas to it
// right after it published the batch, never before. The events that waited while the history was
// read (a history load, a resync's buffer) begin with the deltas the read already holds; appending
// them again would show that text twice until `.ended` brings the whole text.

/** What a snapshot held of a part that streams: its text, and where the replay begins if known. */
export interface Overlap {
  text: string;
  /**
   * How many characters of the part the window had seen broadcast when the read began (counted
   * from its `.started`, `StoreState.streamed`), or 0 when its `.started` is replayed: the replayed
   * deltas begin there. Unknown after a resync (deltas were missed) or for a part whose start the
   * window never saw.
   */
  from?: number;
}

/** Whether `deltas[0..count)` follow each other in `text` from `at` on. */
function fits(text: string, at: number, deltas: readonly string[], count: number): boolean {
  let position = at;
  for (let index = 0; index < count; index++) {
    const delta = deltas[index] ?? '';
    if (!text.startsWith(delta, position)) return false;
    position += delta.length;
  }
  return true;
}

/**
 * How many of the replayed `deltas` the snapshot already holds, or `undefined` if that cannot be
 * told: the caller then falls back to a gap. The snapshot is a run of whole deltas, so the deltas it
 * holds are the first `n` replayed ones, and together they are the end of its text:
 * - with `from`, they are exactly the text after `from` (none of them may cross its end);
 * - without it, `n` is not guessed: 0 always fits, so if any other count fits as well (the deltas
 *   end the text, as they do when the read holds some, or as a repeat may by chance), it cannot be
 *   told; only when none does is it 0.
 */
export function coveredDeltas(overlap: Overlap, deltas: readonly string[]): number | undefined {
  const { text } = overlap;
  if (overlap.from !== undefined) {
    if (overlap.from > text.length) return undefined;
    let at = overlap.from;
    let covered = 0;
    while (at < text.length) {
      const delta = deltas[covered];
      // Fewer deltas than the snapshot holds: every replayed one is in it.
      if (delta === undefined) return covered;
      if (!text.startsWith(delta, at)) return undefined;
      at += delta.length;
      covered++;
    }
    return covered;
  }
  let length = 0;
  for (let count = 1; count <= deltas.length; count++) {
    length += deltas[count - 1]?.length ?? 0;
    if (length > text.length) break;
    if (fits(text, text.length - length, deltas, count)) return undefined;
  }
  return 0;
}
