// SPEC-CHG-09, SPEC-SUB-03 (#358): the review cards of a session tree, from a real session store
// (`viewPending`): one card per held edit, never grouped with the permission requests of its step,
// in arrival order; a subagent's at depth 1, 2 and 10 with who asks; 0, 1, 5 and 50 cards; a
// `patch` of 1, 5, 50 and 1000 files; a binary file; the guard's notes and the rule check; a card
// that went (answered elsewhere, withdrawn) is gone.
import { describe, expect, it } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { PARENT_CHAIN_NAMES } from '../../src/chat/protocol';
import { viewPending } from '../../src/chat/view';
import { SessionStore } from '../../src/store/store';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

/** `s0` the main session, `s1` its subagent, ... `s<depth>`; each has the agent `agent<n>`. */
function chain(depth: number): SessionStore {
  const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
  store.applySnapshot({
    sessions: Array.from({ length: depth + 1 }, (_, index) => ({
      id: `s${String(index)}`,
      ...(index === 0 ? {} : { parentID: `s${String(index - 1)}`, agent: `agent${String(index)}` }),
      time: { created: index + 1, updated: index + 2 },
    })),
    active: {},
    permissions: [],
    forms: [],
    messages: new Map(),
    inbox: new Map(),
  });
  return store;
}

const fileDiff = (path: string, patch = `@@ -1 +1 @@\n-a\n+b\n`) => ({
  file: path,
  patch,
  status: 'modified',
  additions: 1,
  deletions: 1,
});

const askEdit = (store: SessionStore, id: string, sessionID: string, files: unknown[] | null) =>
  store.applyEvent(
    ev('permission.asked', {
      id,
      sessionID,
      action: 'edit',
      // OpenCode names every file of the call in `resources` (P1).
      resources:
        files === null ? ['a.ts'] : files.map((file) => String((file as { file: string }).file)),
      source: { type: 'tool', messageID: 'msg_1', id: `call_${id}` },
      ...(files === null ? {} : { metadata: { files } }),
    }),
  );
const askRead = (store: SessionStore, id: string, sessionID: string) =>
  store.applyEvent(
    ev('permission.asked', {
      id,
      sessionID,
      action: 'read',
      resources: [`${id}.txt`],
      source: { type: 'tool', messageID: 'msg_1', id: `call_${id}` },
    }),
  );

const heldEdits = { held: (request: { action: string }) => request.action === 'edit' };

describe('the review cards of a session tree (viewPending)', () => {
  it('shows 0, 1, 5 and 50 held edits as one card each, never grouped with a read of their step', () => {
    for (const n of [0, 1, 5, 50]) {
      const store = chain(0);
      askRead(store, 'per_read', 's0');
      for (let i = 0; i < n; i++) askEdit(store, `per_${String(i)}`, 's0', [fileDiff('a.ts')]);
      const cards = viewPending(store, 's0', () => false, heldEdits);
      expect(
        cards.filter((card) => card.kind === 'review').map((card) => card.id),
        String(n),
      ).toEqual(Array.from({ length: n }, (_, i) => `per_${String(i)}`));
      // The read is a permission card of its own, first, as it came first.
      expect(cards[0]?.id).toBe('per_read');
      expect(cards[0]?.group).toBeUndefined();
      // A review card names the other requests of its step, for its reject step.
      if (n > 0) expect(cards[1]?.step?.map((other) => other.id)).toContain('per_read');
    }
  });

  it('names the subagent that asks at depth 1, 2 and 10', () => {
    for (const depth of [1, 2, 10]) {
      const store = chain(depth);
      askEdit(store, 'per_1', `s${String(depth)}`, [fileDiff('a.ts')]);
      const [card] = viewPending(store, 's0', () => false, heldEdits);
      expect(card?.kind, String(depth)).toBe('review');
      expect(card?.subagent, String(depth)).toBe(`agent${String(depth)}`);
      expect(card?.under?.length ?? 0, String(depth)).toBe(Math.min(depth - 1, PARENT_CHAIN_NAMES));
    }
  });

  it('lists a patch of 1, 5, 50 and 1000 files: 50, then "and N more", not shown in full', () => {
    for (const n of [1, 5, 50, 1000]) {
      const store = chain(0);
      askEdit(
        store,
        'per_1',
        's0',
        Array.from({ length: n }, (_, i) => fileDiff(`src/f${String(i)}.ts`)),
      );
      const [card] = viewPending(store, 's0', () => false, heldEdits);
      expect(card?.review?.files.length, String(n)).toBe(Math.min(n, 50));
      expect(card?.review?.moreFiles, String(n)).toBe(n > 50 ? n - 50 : undefined);
      expect(card?.review?.unshown, String(n)).toBe(n > 50 ? n - 50 : undefined);
    }
  });

  it('cuts a binary or empty patch, says a change without metadata cannot be shown', () => {
    const store = chain(0);
    askEdit(store, 'per_1', 's0', [
      fileDiff('img.png', 'Binary files differ\n'),
      fileDiff('e.ts', ''),
    ]);
    askEdit(store, 'per_2', 's0', null);
    const [binary, none] = viewPending(store, 's0', () => false, heldEdits);
    expect(binary?.review?.files.map((file) => file.cut)).toEqual([undefined, true]);
    expect(none?.review).toMatchObject({ files: [], missing: true, unshown: 1 });
  });

  it("shows the guard's notes and the rule check", () => {
    const store = chain(0);
    askEdit(store, 'per_1', 's0', [fileDiff('a.ts'), fileDiff('b.ts')]);
    const [card] = viewPending(store, 's0', () => false, {
      ...heldEdits,
      files: () => ({ unsaved: [1], changed: [0, 1], unknown: [], lossy: [], untracked: 0 }),
      allowable: () => false,
    });
    expect(card?.review?.files.map((file) => [file.unsaved, file.changed])).toEqual([
      [undefined, true],
      [true, true],
    ]);
    expect(card?.review?.changed).toBe(2);
    expect(card?.review?.overwrite).toEqual([0, 1]);
    expect(card?.review?.checking).toBe(true);
    expect(card?.review?.checkFailed).toBeUndefined();
    const [failing] = viewPending(store, 's0', () => false, {
      ...heldEdits,
      allowable: () => false,
      checkFailing: () => true,
    });
    expect(failing?.review).toMatchObject({ checking: true, checkFailed: true });
    // A check that passed fails no more.
    const [passed] = viewPending(store, 's0', () => false, {
      ...heldEdits,
      allowable: () => true,
      checkFailing: () => true,
    });
    expect(passed?.review?.checking).toBeUndefined();
    expect(passed?.review?.checkFailed).toBeUndefined();
  });

  it('shows the files the guard cannot check, and confirms exactly the changed and unknown ones', () => {
    const store = chain(0);
    askEdit(store, 'per_1', 's0', [fileDiff('a.ts'), fileDiff('b.ts'), fileDiff('c.ts')]);
    for (const untracked of [0, 1, 5000]) {
      const [card] = viewPending(store, 's0', () => false, {
        ...heldEdits,
        files: () => ({ unsaved: [], changed: [2], unknown: [0], lossy: [], untracked }),
      });
      expect(card?.review?.files.map((file) => [file.changed, file.unknown])).toEqual([
        [undefined, true],
        [undefined, undefined],
        [true, undefined],
      ]);
      expect(card?.review?.unknown, String(untracked)).toBe(1 + untracked);
      expect(card?.review?.overwrite).toEqual([0, 2]);
    }
  });

  it('waits with Accept until the guard read the files, and confirms a file it read as not UTF-8', () => {
    const store = chain(0);
    askEdit(store, 'per_1', 's0', [fileDiff('a.ts'), fileDiff('b.ts')]);
    askEdit(store, 'per_0', 's0', []);
    const [reading, empty] = viewPending(store, 's0', () => false, {
      ...heldEdits,
      files: () => undefined,
    });
    expect(reading?.review).toMatchObject({ checking: true, reading: true });
    // A change without files has nothing to read.
    expect(empty?.review?.reading).toBeUndefined();
    // The rule check says its own text first.
    const [rules] = viewPending(store, 's0', () => false, {
      ...heldEdits,
      files: () => undefined,
      allowable: () => false,
    });
    expect(rules?.review?.checking).toBe(true);
    expect(rules?.review?.reading).toBeUndefined();
    const [read] = viewPending(store, 's0', () => false, {
      ...heldEdits,
      files: () => ({ unsaved: [], changed: [], unknown: [], lossy: [1], untracked: 0 }),
    });
    expect(read?.review?.checking).toBeUndefined();
    expect(read?.review?.files.map((file) => file.lossy)).toEqual([undefined, true]);
    expect(read?.review).toMatchObject({ unshown: 1, overwrite: [1] });
  });

  it('names the path a moved file leaves, and a file that is not UTF-8', () => {
    const store = chain(0);
    store.applySnapshot({
      sessions: [{ id: 's0', directory: '/w', time: { created: 1, updated: 2 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    askEdit(store, 'per_1', 's0', [
      fileDiff(
        'moved.ts',
        `--- /w/src/old.ts
+++ /w/src/old.ts
@@ -1 +1 @@
-a
+b
`,
      ),
      fileDiff(
        'l.txt',
        `@@ -1 +1 @@
-caf\uFFFD
+cafe
`,
      ),
    ]);
    const [card] = viewPending(store, 's0', () => false, {
      ...heldEdits,
      directory: () => '/w',
    });
    expect(card?.review?.files.map((file) => [file.from, file.lossy])).toEqual([
      ['src/old.ts', undefined],
      [undefined, true],
    ]);
    // The file that is not UTF-8 is not shown in full.
    expect(card?.review?.unshown).toBe(1);
    // The guard reads it as not UTF-8 too (review 3 of #358): Accept confirms it (`overwrite`), and
    // it is still one file not shown in full, not two.
    const [read] = viewPending(store, 's0', () => false, {
      ...heldEdits,
      directory: () => '/w',
      files: () => ({ unsaved: [], changed: [], unknown: [], lossy: [1], untracked: 0 }),
    });
    expect(read?.review?.files.map((file) => file.lossy)).toEqual([undefined, true]);
    expect(read?.review).toMatchObject({ unshown: 1, overwrite: [1] });
  });

  it('drops the card of a request answered elsewhere or withdrawn', () => {
    const store = chain(0);
    askEdit(store, 'per_1', 's0', [fileDiff('a.ts')]);
    askEdit(store, 'per_2', 's0', [fileDiff('b.ts')]);
    store.applyEvent(
      ev('permission.replied', { sessionID: 's0', requestID: 'per_1', reply: 'once' }),
    );
    store.withdrawPermissions(['per_2'], []);
    expect(viewPending(store, 's0', () => false, heldEdits)).toEqual([]);
  });
});
