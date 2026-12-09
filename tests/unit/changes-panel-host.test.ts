// SPEC-CHG-02 per session (issue 254, review 1): the session's changes panel on a real review
// manager whose cache holds fewer turns than the panel shows open. Reads start only when a query
// asks for a group, at most once per query and turn; the re-sends of the throttled flush read
// nothing, so an open group the cache let go shows a note and is never read in a loop.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiffQuery } from '../../src/api/client';
import type { Json } from '../../src/api/json';
import { ChatEditors, PATCH_INTERVAL_MS } from '../../src/chat/editors';
import type { HostMessage, SessionChangesMessage } from '../../src/chat/protocol';
import { type ReviewClient, ReviewManager } from '../../src/review/manager';
import { SessionOpeners } from '../../src/sessions/actions';
import { SessionStore } from '../../src/store/store';
import { type FakeWebviewPanel, mock, Uri } from './vscode-mock';

/** A git patch of one changed line, padded to about `size` characters. */
const patchOf = (path: string, size: number) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${'o'.repeat(size)}\n+new\n`;

describe("the session's changes panel on a real review manager (#254, review 1)", () => {
  let store: SessionStore;
  let editors: ChatEditors;
  let review: ReviewManager;
  let calls: DiffQuery[];

  /** `turns` turns of one changed file each, newest first as the history API sends them. */
  const history = (turns: number) => {
    const raw: Json[] = [];
    for (let index = 0; index < turns; index++) {
      const at = 10 + index * 10;
      raw.push(
        {
          id: `msg_u${String(index)}`,
          type: 'user',
          text: `Ask ${String(index)}`,
          time: { created: at },
        },
        {
          id: `msg_a${String(index)}`,
          type: 'assistant',
          time: { created: at + 1, completed: at + 2 },
          snapshot: { files: [`src/f${String(index)}.ts`] },
        },
        { id: `msg_i${String(index)}`, type: 'idle', time: { created: at + 3 } },
      );
    }
    store.applyHistory('ses_a', raw.reverse(), []);
  };
  const flushes = async (count: number) => {
    for (let i = 0; i < count; i++) await vi.advanceTimersByTimeAsync(PATCH_INTERVAL_MS);
  };
  const answers = (panel: FakeWebviewPanel) =>
    (panel.webview.posted as HostMessage[]).filter(
      (message): message is SessionChangesMessage => message.type === 'sessionChanges',
    );

  beforeEach(() => {
    vi.useFakeTimers();
    mock.reset();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.applySnapshot({
      sessions: [
        {
          id: 'ses_a',
          title: 'A',
          location: { directory: '/work' },
          time: { created: 1, updated: 2 },
        },
      ],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    calls = [];
    const client: ReviewClient = {
      sessionDiff: (_sessionID, query) => {
        calls.push(query);
        const turn = query.from ?? '';
        const index = turn.replace('msg_u', '');
        const path = `src/f${index}.ts`;
        return Promise.resolve([
          {
            file: path,
            status: 'modified',
            additions: 1,
            deletions: 1,
            patch: patchOf(path, 1000),
          },
        ]);
      },
      messages: () => Promise.resolve([]),
    };
    // About one turn's patches fit: every read evicts the turn read before.
    review = new ReviewManager({
      store,
      client: () => client,
      log: { debug: () => undefined, warn: () => undefined },
      maxTextBytes: () => 512 * 1024,
      limits: { chars: 2500 },
    });
    const openers = new SessionOpeners();
    editors = new ChatEditors({
      extensionUri: new Uri('/ext') as never,
      store,
      connection: {
        status: { state: 'connected' },
        loadHistory: () => Promise.resolve(),
        loadOlder: () => Promise.resolve(),
        onDidChangeState: () => ({ dispose: () => undefined }),
      } as never,
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      openers,
      start: () => undefined,
      review,
    });
    store.registerOpenSessions(() => ['ses_a']);
    history(6);
    return openers.open('ses_a');
  });

  afterEach(() => {
    editors.dispose();
    review.dispose();
    vi.useRealTimers();
  });

  it('reads each open group at most once per query, however often the flush sends the panel again', async () => {
    // The panel's reads: a `viewChanges` right after a `peekChanges` of the same turn that found
    // nothing. The chat editor's own blocks call `viewChanges` alone (#273: a bounded cascade when
    // a read evicts the turn of another block).
    const peek = review.peekChanges.bind(review);
    const view = review.viewChanges.bind(review);
    let missed: string | undefined;
    const panelReads: string[] = [];
    vi.spyOn(review, 'peekChanges').mockImplementation((sessionID, turn, page) => {
      const found = peek(sessionID, turn, page);
      missed = found === undefined ? turn : undefined;
      return found;
    });
    vi.spyOn(review, 'viewChanges').mockImplementation((sessionID, turn, page) => {
      if (missed === turn) panelReads.push(turn);
      missed = undefined;
      return view(sessionID, turn, page);
    });
    const panel = mock.panels[0] as FakeWebviewPanel;
    panel.receive({ type: 'ready' });
    // The chat editor's blocks settle first.
    await flushes(80);
    const settled = calls.length;
    await flushes(40);
    expect(calls.length).toBe(settled);
    // 6 groups, all open by default; the cache holds about one.
    panel.receive({ type: 'changesQuery', sessionID: 'ses_a', seq: 1, open: true, groups: [] });
    await flushes(40);
    // The panel reads each turn the cache does not hold once: at most 6.
    expect(panelReads.length).toBeGreaterThan(0);
    expect(panelReads.length).toBeLessThanOrEqual(6);
    expect(new Set(panelReads).size).toBe(panelReads.length);
    // Its reads end, with those of the blocks they evicted (at most (n - 1) * n of #273 plus a
    // compact and a whole read per group): where the loop of review 1 never ended.
    const read = calls.length - settled;
    expect(read).toBeLessThanOrEqual(5 * 6 + 2 * 6);
    await flushes(40);
    expect(calls.length - settled).toBe(read);
    expect(panelReads.length).toBeLessThanOrEqual(6);
    // The groups the cache let go say so; none waits for good.
    const last = answers(panel).at(-1);
    expect(last?.groups).toHaveLength(6);
    for (const group of last?.groups ?? []) {
      expect(group.rows !== undefined || group.unloaded !== undefined, group.turn).toBe(true);
      expect(group.rows?.changes.state, group.turn).not.toBe('loading');
    }
    expect(last?.groups.some((group) => group.unloaded === 'evicted')).toBe(true);
    // A new query (the user closed and opened a group) reads again, each turn once.
    const first = panelReads.length;
    panel.receive({
      type: 'changesQuery',
      sessionID: 'ses_a',
      seq: 2,
      open: true,
      groups: [{ turn: 'msg_u0', open: true, page: 0, all: false }],
    });
    await flushes(40);
    expect(panelReads.length - first).toBeGreaterThan(0);
    expect(panelReads.length - first).toBeLessThanOrEqual(6);
    const again = calls.length;
    await flushes(40);
    expect(calls.length).toBe(again);
  });
});
