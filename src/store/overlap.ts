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
   * The length of the text this window saw stream without a gap before the read: the replayed
   * deltas begin there. Unknown after a resync (deltas were missed) or for a part first seen in
   * the snapshot.
   */
  from?: number;
}

/**
 * How many of the replayed `deltas` the snapshot already holds, or `undefined` if that cannot be
 * told (the guarantee does not hold, or two counts fit): the caller then falls back to a gap.
 * The snapshot is a run of whole deltas, so the deltas it holds are the first `n` replayed ones,
 * and together they are the end of its text:
 * - with `from`, they are exactly the text after `from`;
 * - without it, `n` is the one count whose deltas together end the text; none means 0.
 */
export function coveredDeltas(overlap: Overlap, deltas: readonly string[]): number | undefined {
  const { text } = overlap;
  if (overlap.from !== undefined) {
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
  const first = deltas[0];
  if (first === undefined) return 0;
  let found: number | undefined;
  let length = 0;
  for (let count = 1; count <= deltas.length; count++) {
    length += deltas[count - 1]?.length ?? 0;
    if (length > text.length) break;
    const start = text.length - length;
    // The first delta must start there; only then are the others compared.
    if (!text.startsWith(first, start)) continue;
    if (text.slice(start) !== deltas.slice(0, count).join('')) continue;
    if (found !== undefined) return undefined;
    found = count;
  }
  return found ?? 0;
}
