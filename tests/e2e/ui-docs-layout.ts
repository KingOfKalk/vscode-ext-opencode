// The labels of the UI screenshots (`npm run docs:ui`, issue #110): which elements get a label, and
// where the labels go. Pure functions, no browser: tests/unit/ui-docs-layout.test.ts runs them.
//
// Every label sits in a column left or right of the screenshot and is joined to its box by a
// leader line, so no label covers the UI and two labels never overlap: a column is laid out as a
// list with a minimum distance between its labels.

/** A rectangle in pixels. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** An element of the page with a `data-oc-id`, as the page reports it. */
export interface Found {
  /** The `data-oc-id`. */
  id: string;
  /** The `data-oc-state`, if it has one. */
  state?: string;
  /** What of it is visible: the box in the clip, cut by every ancestor that clips. */
  rect: Rect;
  /** No visible box: visually hidden for screen readers, empty or cut off. */
  hidden: boolean;
  /** The IDs of its ancestors in the picture, outermost first. */
  ancestors: string[];
  /** The number of ancestors in the picture whose box is the same as its own. */
  twins: number;
}

/** What one label stands for: an element, or all the equal elements of one parent. */
export interface Group {
  /** `tool-part [running]`, with ` ×30` for 30 equal ones. */
  text: string;
  id: string;
  /** The first of the group: the leader line goes to it. */
  first: Found;
  members: Found[];
  /** The number of ancestors in the picture: the colour of the box and the line. */
  depth: number;
}

/** The ID without its area: `chat.tool-part` is `tool-part`. */
export const shortId = (id: string): string => id.replace(/^chat\./, '');

/**
 * Elements are equal when they have the same ID, the same state and the same chain of ancestor
 * IDs: the 30 tool buttons of 30 tool calls, the cells of a table. One label for all, a box each.
 * Elements without a visible box get no group: the picture lists them apart.
 */
export function groupFound(found: readonly Found[]): { groups: Group[]; hidden: string[] } {
  const groups = new Map<string, Group>();
  const hidden = new Set<string>();
  for (const item of found) {
    if (item.hidden) {
      hidden.add(item.id);
      continue;
    }
    const key = [item.id, item.state ?? '', ...item.ancestors].join('\n');
    const group = groups.get(key);
    if (group) {
      group.members.push(item);
      continue;
    }
    groups.set(key, {
      text: '',
      id: item.id,
      first: item,
      members: [item],
      depth: item.ancestors.length,
    });
  }
  for (const group of groups.values()) {
    const state = group.first.state === undefined ? '' : ` [${group.first.state}]`;
    const count = group.members.length > 1 ? ` ×${String(group.members.length)}` : '';
    group.text = `${shortId(group.id)}${state}${count}`;
  }
  // An ID that has a box somewhere is not "hidden": the picture shows it.
  const shown = new Set([...groups.values()].map((group) => group.id));
  return {
    groups: [...groups.values()],
    hidden: [...hidden].filter((id) => !shown.has(id)).sort(),
  };
}

/** The distance between the centres of two labels in a column: its height and a gap. */
export const LABEL_HEIGHT = 16;
export const LABEL_GAP = 3;

export interface Placed {
  group: Group;
  side: 'left' | 'right';
  /** The vertical centre of the label. */
  y: number;
  /** The width of the label. */
  width: number;
}

/**
 * The vertical centres of labels in one column. `wanted` are the places they would like, in the
 * order the labels must keep. Returns the places nearest to those wishes (least squares) with at
 * least `step` between neighbours and nothing above `min`: pool adjacent violators on the wishes
 * minus the steps already taken.
 */
export function spread(wanted: readonly number[], step: number, min: number): number[] {
  const blocks: { sum: number; count: number; start: number }[] = [];
  for (const [index, y] of wanted.entries()) {
    blocks.push({ sum: y - index * step, count: 1, start: index });
    while (blocks.length > 1) {
      const last = blocks[blocks.length - 1];
      const before = blocks[blocks.length - 2];
      if (!last || !before || before.sum / before.count <= last.sum / last.count) break;
      blocks.splice(blocks.length - 2, 2, {
        sum: before.sum + last.sum,
        count: before.count + last.count,
        start: before.start,
      });
    }
  }
  const out: number[] = [];
  for (const block of blocks) {
    const base = block.sum / block.count;
    for (let index = 0; index < block.count; index++) {
      out.push(Math.max(min, base) + (block.start + index) * step);
    }
  }
  // `max(min, base)` per block can leave a later block above an earlier one: one more pass.
  for (let index = 1; index < out.length; index++) {
    const previous = out[index - 1] ?? 0;
    if ((out[index] ?? 0) < previous + step) out[index] = previous + step;
  }
  return out;
}

/** Where the leader line of a group ends on its box: the point it names. */
export function anchorOf(group: Group): { x: number; y: number } {
  const { rect } = group.first;
  return { x: rect.x, y: rect.y + Math.min(rect.h / 2, 9) };
}

/**
 * Puts each group in the left or right column, whichever side its box is nearer to (the
 * outermost boxes, which touch both, alternate), each label as near as it can be to its box.
 * `widths[i]` is the width of the label of `groups[i]`.
 */
export function placeLabels(
  groups: readonly Group[],
  widths: readonly number[],
  imageWidth: number,
): Placed[] {
  const placed: Placed[] = [];
  const sides: Record<'left' | 'right', Placed[]> = { left: [], right: [] };
  for (const [index, group] of groups.entries()) {
    const { rect } = group.first;
    const toLeft = rect.x;
    const toRight = imageWidth - (rect.x + rect.w);
    const side: 'left' | 'right' =
      Math.abs(toLeft - toRight) < 24
        ? sides.left.length <= sides.right.length
          ? 'left'
          : 'right'
        : toLeft < toRight
          ? 'left'
          : 'right';
    const entry: Placed = { group, side, y: anchorOf(group).y, width: widths[index] ?? 0 };
    sides[side].push(entry);
  }
  for (const column of Object.values(sides)) {
    // Top to bottom by the wish; the outer box first when two want the same place.
    column.sort((a, b) => a.y - b.y || a.group.depth - b.group.depth);
    const ys = spread(
      column.map((entry) => entry.y),
      LABEL_HEIGHT + LABEL_GAP,
      LABEL_HEIGHT / 2,
    );
    for (const [index, entry] of column.entries()) {
      entry.y = ys[index] ?? entry.y;
      placed.push(entry);
    }
  }
  return placed;
}
