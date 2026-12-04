// The labels of the UI screenshots (tests/e2e/ui-docs-layout.ts): 0, 1, n and very many
// elements, and the rule that no two labels of a column overlap (issue #110).
import { describe, expect, it } from 'vitest';
import {
  type Found,
  groupFound,
  LABEL_GAP,
  LABEL_HEIGHT,
  placeLabels,
  spread,
} from '../e2e/ui-docs-layout';

const found = (id: string, extra: Partial<Found> = {}): Found => ({
  id,
  rect: { x: 10, y: 10, w: 100, h: 20 },
  hidden: false,
  ancestors: [],
  twins: 0,
  ...extra,
});

const STEP = LABEL_HEIGHT + LABEL_GAP;

describe('groupFound', () => {
  it('has no group and nothing hidden for 0 elements', () => {
    expect(groupFound([])).toEqual({ groups: [], hidden: [] });
  });

  it('labels one element with its ID without the area', () => {
    const { groups } = groupFound([found('chat.header')]);
    expect(groups.map((group) => group.text)).toEqual(['header']);
  });

  it('adds the state in brackets', () => {
    const { groups } = groupFound([found('chat.tool-part', { state: 'running' })]);
    expect(groups.map((group) => group.text)).toEqual(['tool-part [running]']);
  });

  it('gives n equal elements of one parent one label with the count, and a box each', () => {
    const rows = Array.from({ length: 30 }, (_, index) =>
      found('chat.tool-part', {
        state: 'completed',
        ancestors: ['chat.history'],
        rect: { x: 0, y: index * 20, w: 100, h: 18 },
      }),
    );
    const { groups } = groupFound(rows);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.text).toBe('tool-part [completed] ×30');
    expect(groups[0]?.members).toHaveLength(30);
    expect(groups[0]?.first).toBe(rows[0]);
  });

  it('keeps equal IDs of different parents or states apart', () => {
    const { groups } = groupFound([
      found('chat.permission-more', { ancestors: ['chat.permission-targets'] }),
      found('chat.permission-more', { ancestors: ['chat.permission-patterns'] }),
      found('chat.step-dot', { state: 'done' }),
      found('chat.step-dot', { state: 'error' }),
    ]);
    expect(groups).toHaveLength(4);
  });

  it('lists an element without a visible box apart, unless the same ID has one elsewhere', () => {
    const result = groupFound([
      found('chat.announcer', { hidden: true }),
      found('chat.step-dot', { hidden: true }),
      found('chat.step-dot', { ancestors: ['chat.history'] }),
    ]);
    expect(result.hidden).toEqual(['chat.announcer']);
    expect(result.groups.map((group) => group.id)).toEqual(['chat.step-dot']);
  });

  it('takes the number of ancestors as the depth', () => {
    const { groups } = groupFound([
      found('chat.title', { ancestors: ['chat.app', 'chat.header'] }),
    ]);
    expect(groups[0]?.depth).toBe(2);
  });
});

describe('spread', () => {
  it('returns nothing for 0 wishes', () => {
    expect(spread([], STEP, 8)).toEqual([]);
  });

  it('keeps the place of 1 label that fits', () => {
    expect(spread([100], STEP, 8)).toEqual([100]);
  });

  it('does not put a label above the top', () => {
    expect(spread([0], STEP, 8)).toEqual([8]);
  });

  it('keeps labels that are far enough apart where they want to be', () => {
    expect(spread([20, 60, 100], STEP, 8)).toEqual([20, 60, 100]);
  });

  it('moves labels that want the same place apart, around it', () => {
    expect(spread([100, 100, 100], STEP, 8)).toEqual([100 - STEP, 100, 100 + STEP]);
  });

  it('never puts two labels closer than the step, for very many labels', () => {
    const wishes = Array.from({ length: 1000 }, (_, index) => Math.floor(index / 7) * 3);
    const out = spread(wishes, STEP, 8);
    expect(out).toHaveLength(1000);
    for (let index = 1; index < out.length; index++) {
      expect((out[index] ?? 0) - (out[index - 1] ?? 0)).toBeGreaterThanOrEqual(STEP - 1e-9);
    }
    expect(Math.min(...out)).toBeGreaterThanOrEqual(8);
  });
});

describe('placeLabels', () => {
  const groupsOf = (rects: { x: number; y: number; w: number; h: number }[]) =>
    groupFound(rects.map((rect, index) => found(`chat.e-${String(index)}`, { rect }))).groups;

  it('places nothing for 0 groups', () => {
    expect(placeLabels([], [], 800)).toEqual([]);
  });

  it('puts a box at the left edge in the left column and one at the right edge in the right', () => {
    const groups = groupsOf([
      { x: 0, y: 10, w: 100, h: 20 },
      { x: 700, y: 50, w: 100, h: 20 },
    ]);
    const placed = placeLabels(groups, [60, 60], 800);
    expect(placed.map((entry) => entry.side).sort()).toEqual(['left', 'right']);
    expect(placed.find((entry) => entry.group === groups[0])?.side).toBe('left');
  });

  it('splits boxes that touch both edges between the columns', () => {
    const groups = groupsOf(Array.from({ length: 10 }, () => ({ x: 0, y: 0, w: 800, h: 100 })));
    const placed = placeLabels(
      groups,
      Array.from({ length: 10 }, () => 60),
      800,
    );
    expect(placed.filter((entry) => entry.side === 'left')).toHaveLength(5);
    expect(placed.filter((entry) => entry.side === 'right')).toHaveLength(5);
  });

  it.each([1, 30, 200, 1000])('never lets two of %i labels overlap in a column', (count) => {
    const rects = Array.from({ length: count }, (_, index) => ({
      x: (index * 37) % 700,
      y: Math.floor(index / 3) * 5,
      w: 50 + ((index * 13) % 200),
      h: 6 + (index % 5) * 9,
    }));
    const groups = groupsOf(rects);
    const placed = placeLabels(
      groups,
      groups.map(() => 80),
      800,
    );
    expect(placed).toHaveLength(count);
    for (const side of ['left', 'right'] as const) {
      const ys = placed
        .filter((entry) => entry.side === side)
        .map((entry) => entry.y)
        .sort((a, b) => a - b);
      for (let index = 1; index < ys.length; index++) {
        expect((ys[index] ?? 0) - (ys[index - 1] ?? 0)).toBeGreaterThanOrEqual(LABEL_HEIGHT);
      }
      if (ys.length > 0) expect(ys[0]).toBeGreaterThanOrEqual(LABEL_HEIGHT / 2);
    }
  });
});
