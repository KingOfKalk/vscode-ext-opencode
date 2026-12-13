// Review mode "per change" in the review states (SPEC-CHG-06, SPEC-CHG-09, SPEC-CHG-10; FR-CHG-16,
// FR-CHG-11, FR-CHG-21; #359, decision 1 of #18, M5 of review 1 of #365): which held edits accepted
// on their cards count as reviewed, the marks of the rows, the record kept across a reload, and the
// overlay read at the task end. Over-mark, never under-mark.
import { describe, expect, it, vi } from 'vitest';
import type { Json } from '../../src/api/json';
import type {
  AssistantMessage,
  Message,
  PermissionRequest,
  ServerStatus,
  SessionRecord,
  ToolPart,
} from '../../src/store/model';
import type { IndexedTurn, StoreChange } from '../../src/store/state';
import {
  type AcceptedCall,
  judgeTurn,
  MAX_ACCEPTED_CALLS,
  MAX_CALL_FILES,
  PerChangeReview,
  type PerChangeReviewStore,
} from '../../src/review/perChangeReview';
import { type ReviewState, reviewOf, withAccepted } from '../../src/review/states';
import { displayStatus } from '../../src/store/status';

const DIR = '/work';

/** A jsdiff patch of one file, as OpenCode's request and result carry it. */
const patchOf = (path: string, line = 'y') =>
  `Index: ${path}\n===================================================================\n--- ${path}\n+++ ${path}\n@@ -1,1 +1,1 @@\n-x\n+${line}\n`;

const fileDiff = (path: string, line = 'y'): Json => ({
  file: path,
  patch: patchOf(path, line),
  status: 'modified',
  additions: 1,
  deletions: 1,
});

/** A completed edit tool call whose result names these files (`line`: what the result wrote). */
function editCall(
  id: string,
  paths: readonly string[],
  options: { name?: string; line?: string; status?: ToolPart['status']; error?: string } = {},
): ToolPart {
  const name = options.name ?? (paths.length > 1 ? 'patch' : 'edit');
  const part: ToolPart = {
    kind: 'tool',
    id,
    name,
    status: options.status ?? 'completed',
    state: 'done',
    input: name === 'write' ? { filePath: paths[0] } : { filePath: paths[0] },
    time: {},
  };
  if (name !== 'write')
    part.metadata = { files: paths.map((path) => fileDiff(path, options.line)) };
  else part.metadata = { truncated: false };
  if (options.error !== undefined) part.error = { type: options.error, message: options.error };
  return part;
}

const tool = (id: string, name: string): ToolPart => ({
  kind: 'tool',
  id,
  name,
  status: 'completed',
  state: 'done',
  input: {},
  time: {},
});

const step = (
  id: string,
  parts: ToolPart[],
  files?: string[],
  complete = true,
): AssistantMessage => {
  const message: AssistantMessage = {
    kind: 'assistant',
    id,
    parts,
    time: { created: 1 },
    complete,
    incomplete: false,
  };
  if (files !== undefined) message.files = files;
  return message;
};

/** The record of a card accepted here for `call` (its request showed `line` for each path). */
const accepted = (
  sessionID: string,
  callID: string,
  paths: readonly string[],
  line = 'y',
): AcceptedCall => ({
  sessionID,
  requestID: `per_${callID}`,
  messageID: `msg_${callID}`,
  callID,
  at: 1,
  files: paths.map((path) => ({ path, hash: hashOfPatch(path, line) })),
});

/** The hash the record keeps, through the class itself (no second copy of the rule). */
function hashOfPatch(path: string, line: string): string {
  const review = new PerChangeReview({
    store: emptyStore(),
    client: () => undefined,
    states: { setStates: () => Promise.resolve(), stateOf: () => 'unreviewed' },
    perChange: () => true,
    log: { debug() {}, info() {}, warn() {} },
  });
  review.accepted(request('ses_x', 'c', [path], line));
  const hash = review.acceptedCalls()[0]?.files[0]?.hash ?? '';
  review.dispose();
  return hash;
}

function request(
  sessionID: string,
  callID: string,
  paths: readonly string[],
  line = 'y',
): PermissionRequest {
  return {
    id: `per_${callID}`,
    sessionID,
    action: 'edit',
    resources: [...paths],
    save: ['*'],
    source: { messageID: `msg_${callID}`, toolID: callID },
    raw: { metadata: { files: paths.map((path) => fileDiff(path, line)) } },
  };
}

const base = {
  once: () => false,
  directory: DIR,
  others: new Set<string>() as ReadonlySet<string>,
  saved: new Set<string>() as ReadonlySet<string>,
  perChange: true,
};

const byCall = (...calls: AcceptedCall[]) => new Map(calls.map((call) => [call.callID, call]));

describe('judgeTurn (decision 1, F8)', () => {
  it.each([0, 1, 5, 50])('accepts %i edits accepted on their cards', (count) => {
    const calls: AcceptedCall[] = [];
    const steps: AssistantMessage[] = [];
    for (let i = 0; i < count; i++) {
      const path = `src/f${String(i)}.ts`;
      calls.push(accepted('ses_a', `c${String(i)}`, [path]));
      steps.push(step(`msg_c${String(i)}`, [editCall(`c${String(i)}`, [path])], [path]));
    }
    steps.push(step('msg_end', [], []));
    const judgement = judgeTurn({ ...base, steps, accepted: byCall(...calls) });
    expect(judgement.accepted.size).toBe(count);
    expect(judgement.marks.size).toBe(0);
  });

  it('accepts a patch of 1,000 files accepted on one card', () => {
    const paths = Array.from({ length: 1000 }, (_, i) => `src/p${String(i)}.ts`);
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c', [editCall('c', paths, { name: 'patch' })], paths)],
      accepted: byCall(accepted('ses_a', 'c', paths)),
    });
    expect(judgement.accepted.size).toBe(1000);
  });

  it('a file of 2 accepted edits, then a shell call that wrote it: unreviewed, changed after you accepted it', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_c2', [editCall('c2', ['a.ts'], { line: 'z' })], ['a.ts']),
        step('msg_sh', [tool('sh', 'bash')], ['a.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts']), accepted('ses_a', 'c2', ['a.ts'], 'z')),
    });
    expect([...judgement.accepted]).toEqual([]);
    expect([...(judgement.marks.get('a.ts') ?? [])]).toEqual(['afterAccept']);
  });

  it('a shell call whose step names other files leaves the accepted file accepted', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_sh', [tool('sh', 'bash')], ['b.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
  });

  it('a shell call in the step of the accepted edit: not known, unreviewed', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts']), tool('sh', 'bash')], ['a.ts'])],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
  });

  it('a step with a tool of unknown files and no snapshot: nothing counts', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_x', [tool('m', 'mcp_tool')]),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
  });

  it('a subagent call in a step that names the file: unreviewed', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_sub', [tool('s', 'subagent')], ['a.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
  });

  it('a formatter: the result differs from the card, changed by formatter', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'], { line: 'Y' })], ['a.ts'])],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'], 'y')),
    });
    expect(judgement.accepted.size).toBe(0);
    expect([...(judgement.marks.get('a.ts') ?? [])]).toEqual(['formatter']);
  });

  it('a result that names a file the card did not show: unreviewed, changed by formatter', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts', 'b.ts'], { name: 'patch' })], ['a.ts', 'b.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
    expect([...(judgement.marks.get('b.ts') ?? [])]).toEqual(['formatter']);
  });

  it('a write accepted on its card: no result to compare, unreviewed (decision 1)', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'], { name: 'write' })], ['a.ts'])],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
  });

  it('a call the record keeps in part (past its file cap): unreviewed', () => {
    const call = { ...accepted('ses_a', 'c1', ['a.ts']), partial: true as const };
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])],
      accepted: byCall(call),
    });
    expect(judgement.accepted.size).toBe(0);
  });

  it.each([0, 1, 5, 50])('marks %i bypassed calls written without review', (count) => {
    const steps = Array.from({ length: count }, (_, i) =>
      step(
        `msg_b${String(i)}`,
        [editCall(`b${String(i)}`, [`b${String(i)}.ts`])],
        [`b${String(i)}.ts`],
      ),
    );
    const judgement = judgeTurn({ ...base, steps, accepted: new Map() });
    expect(judgement.accepted.size).toBe(0);
    expect(judgement.marks.size).toBe(count);
    for (const marks of judgement.marks.values()) expect([...marks]).toEqual(['withoutReview']);
  });

  it('a call whose request another client answered once: no mark, and not accepted here', () => {
    const judgement = judgeTurn({
      ...base,
      once: (id) => id === 'c1',
      steps: [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])],
      accepted: new Map(),
    });
    expect(judgement.accepted.size).toBe(0);
    expect(judgement.marks.size).toBe(0);
  });

  it('outside "per change" an edit without a card is not marked', () => {
    const judgement = judgeTurn({
      ...base,
      perChange: false,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])],
      accepted: new Map(),
    });
    expect(judgement.marks.size).toBe(0);
  });

  it('a step whose files name a path no accepted call of it wrote: unreviewed', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_r', [tool('r', 'read')], ['a.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
    expect([...(judgement.marks.get('a.ts') ?? [])]).toEqual(['afterAccept']);
  });

  it('a rejected edit in the step (the cascade) wrote nothing: the accepted one counts', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step(
          'msg_c1',
          [
            editCall('c1', ['a.ts']),
            editCall('c2', ['b.ts'], { status: 'error', error: 'permission.rejected' }),
          ],
          ['a.ts'],
        ),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
  });

  it('another session of the tree wrote the file, or the user saved it: unreviewed', () => {
    const steps = [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])];
    const accept = byCall(accepted('ses_a', 'c1', ['a.ts']));
    expect(
      judgeTurn({ ...base, steps, accepted: accept, others: new Set(['a.ts']) }).accepted.size,
    ).toBe(0);
    expect(judgeTurn({ ...base, steps, accepted: accept, others: 'all' }).accepted.size).toBe(0);
    expect(
      judgeTurn({ ...base, steps, accepted: accept, saved: new Set(['a.ts']) }).accepted.size,
    ).toBe(0);
    expect(judgeTurn({ ...base, steps, accepted: accept, saved: 'all' }).accepted.size).toBe(0);
  });

  it('a step that did not end: nothing counts', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'], false)],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.complete).toBe(false);
    expect(judgement.accepted.size).toBe(0);
  });

  it('absolute paths of the session folder compare with the steps’ relative files', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', [`${DIR}/a.ts`])], ['a.ts'])],
      accepted: byCall({
        ...accepted('ses_a', 'c1', []),
        files: [{ path: 'a.ts', hash: hashOfPatch(`${DIR}/a.ts`, 'y') }],
      }),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
  });
});

describe('withAccepted (the overlay)', () => {
  it('adds accepted where the record has no entry, never over a discarded one', () => {
    const review = reviewOf({
      'vscodeExt.review': { turns: { msg_t: { at: 1, files: { 'b.ts': 'discarded' } } } },
    });
    const out = withAccepted(
      review,
      new Map([['msg_t', { at: 1, paths: new Set(['a.ts', 'b.ts']) }]]),
    );
    expect(out.turns.msg_t?.files['a.ts']).toBe('accepted');
    expect(out.turns.msg_t?.files['b.ts']).toBe('discarded');
    expect(review.turns.msg_t?.files['a.ts']).toBeUndefined();
    expect(withAccepted(review, undefined)).toBe(review);
    expect(withAccepted(review, new Map())).toBe(review);
  });
});

describe('displayStatus (F10)', () => {
  const flags = new Set<'review'>();
  it('a held edit waits for review; a shell request of the same session still asks first', () => {
    const input = { server: 'busy' as const, outcome: undefined, pendingForms: 0, flags };
    expect(displayStatus({ ...input, pendingPermissions: 0, heldEdits: 1 })).toBe('waiting-review');
    expect(displayStatus({ ...input, pendingPermissions: 1, heldEdits: 1 })).toBe(
      'waiting-permission',
    );
    expect(displayStatus({ ...input, pendingPermissions: 0, heldEdits: 0 })).toBe('working');
    expect(displayStatus({ ...input, pendingPermissions: 0, pendingForms: 1, heldEdits: 1 })).toBe(
      'waiting-answer',
    );
  });
});

// The class, with a fake store and a fake history.

interface Fake {
  store: PerChangeReviewStore;
  sessions: Map<string, SessionRecord>;
  status: Map<string, ServerStatus>;
  messages: Map<string, Message[]>;
  open: Set<string>;
  turns: Map<string, IndexedTurn[]>;
  fire(change: Partial<StoreChange>): void;
}

function emptyStore(): PerChangeReviewStore {
  return fake().store;
}

function fake(): Fake {
  const sessions = new Map<string, SessionRecord>();
  const status = new Map<string, ServerStatus>();
  const messages = new Map<string, Message[]>();
  const open = new Set<string>();
  const turns = new Map<string, IndexedTurn[]>();
  const listeners = new Set<(change: StoreChange) => void>();
  const children = (id: string) => [...sessions.values()].filter((one) => one.parentID === id);
  const store: PerChangeReviewStore = {
    session: (id) => sessions.get(id),
    sessions: () => [...sessions.values()],
    serverStatus: (id) => status.get(id) ?? 'idle',
    messages: (id) => messages.get(id) ?? [],
    isOpen: (id) => open.has(id),
    reviewTurns: (id) => turns.get(id) ?? [],
    ancestry: (id) => {
      const chain: string[] = [];
      let current: string | undefined = id;
      while (current !== undefined && !chain.includes(current)) {
        chain.push(current);
        current = sessions.get(current)?.parentID;
      }
      return chain;
    },
    descendants: (id) => {
      const found: { id: string; depth: number }[] = [];
      const walk = (parent: string, depth: number) => {
        for (const child of children(parent)) {
          found.push({ id: child.id, depth });
          walk(child.id, depth + 1);
        }
      };
      walk(id, 1);
      return found;
    },
    onDidChange: (listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
  const fire = (change: Partial<StoreChange>) => {
    const full: StoreChange = {
      kinds: new Set(),
      sessionIDs: new Set(),
      reset: false,
      withdrawn: { permissions: [], forms: [] },
      settled: [],
      settledForms: [],
      filesystem: [],
      committed: [],
      stepped: [],
      ...change,
    };
    for (const listener of [...listeners]) listener(full);
  };
  return { store, sessions, status, messages, open, turns, fire };
}

const session = (id: string, parentID?: string): SessionRecord => ({
  id,
  ...(parentID === undefined ? {} : { parentID }),
  directory: DIR,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  archived: false,
  metadata: {},
  time: { created: 1, updated: 1_000 },
});

const userMessage = (id: string, at = 100): Message => ({
  kind: 'user',
  id,
  text: 'go',
  time: { created: at },
});

const indexed = (id: string, paths: string[], at = 100): IndexedTurn => ({
  id,
  at,
  open: false,
  paths: new Set(paths),
  more: 0,
  steps: new Set(),
});

/** The durable record of a turn: its user message, its steps (each one edit call), the idle record. */
function durable(
  turn: string,
  calls: { id: string; paths: string[]; line?: string; name?: string }[],
  at = 100,
): Json[] {
  const out: Json[] = [{ id: turn, type: 'user', text: 'go', time: { created: at } }];
  calls.forEach((call, index) => {
    out.push({
      id: `msg_${call.id}`,
      type: 'assistant',
      time: { created: at + index + 1, completed: at + index + 2 },
      snapshot: { files: call.paths },
      content: [
        {
          type: 'tool',
          id: call.id,
          name: call.name ?? 'edit',
          state: {
            status: 'completed',
            input: { filePath: call.paths[0] },
            metadata: { files: call.paths.map((path) => fileDiff(path, call.line)) },
          },
        },
      ],
    });
  });
  out.push({ id: `idle_${turn}`, type: 'idle', time: { created: at + 100 } });
  // Newest first, as OpenCode lists a page.
  return out.reverse();
}

interface Harness {
  f: Fake;
  review: PerChangeReview;
  writes: { sessionID: string; turn: string; files: Map<string, ReviewState> }[];
  saved: { value: Json | undefined };
  pages: Map<string, Json[]>;
  fail: { next: boolean };
  flush(): Promise<void>;
}

function harness(
  options: { persisted?: Json; perChange?: (id: string) => boolean; now?: () => number } = {},
): Harness {
  const f = fake();
  const writes: Harness['writes'] = [];
  const saved: Harness['saved'] = { value: options.persisted };
  const pages = new Map<string, Json[]>();
  const fail = { next: false };
  const review = new PerChangeReview({
    store: f.store,
    client: () => ({
      messagePage: (sessionID: string, page?: { cursor?: string }) => {
        const all = pages.get(sessionID) ?? [];
        const from = page?.cursor === undefined ? 0 : Number(page.cursor);
        const messages = all.slice(from, from + 50);
        return Promise.resolve(
          from + 50 < all.length ? { messages, older: String(from + 50) } : { messages },
        );
      },
    }),
    states: {
      setStates: (sessionID, turn, files) => {
        if (fail.next) {
          fail.next = false;
          return Promise.reject(new Error('offline'));
        }
        writes.push({ sessionID, turn, files: new Map(files) });
        return Promise.resolve();
      },
      stateOf: () => 'unreviewed',
    },
    perChange: options.perChange ?? (() => true),
    persist: {
      load: () => saved.value,
      save: (value) => {
        saved.value = value;
      },
    },
    log: { debug() {}, info() {}, warn() {} },
    defer: (run) => run(),
    now: options.now ?? (() => 50),
  });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return { f, review, writes, saved, pages, fail, flush };
}

describe('PerChangeReview', () => {
  it('records an Accept before the reply and takes it back when the reply did not go', () => {
    const { review, saved } = harness();
    review.accepted(request('ses_a', 'c1', ['a.ts']));
    expect(review.acceptedCalls()).toHaveLength(1);
    expect(JSON.stringify(saved.value)).not.toContain('patch');
    review.forget(request('ses_a', 'c1', ['a.ts']));
    expect(review.acceptedCalls()).toHaveLength(0);
  });

  it('keeps at most 2,000 accepted calls, the oldest go first', () => {
    const { review } = harness();
    for (let i = 0; i <= MAX_ACCEPTED_CALLS; i++)
      review.accepted(request('ses_a', `c${String(i)}`, ['a.ts']));
    const calls = review.acceptedCalls();
    expect(calls).toHaveLength(MAX_ACCEPTED_CALLS);
    expect(calls[0]?.callID).toBe('c1');
  });

  it('keeps at most 1,000 files of one call; such a call counts in part only', () => {
    const { review } = harness();
    const paths = Array.from({ length: MAX_CALL_FILES + 5 }, (_, i) => `f${String(i)}.ts`);
    review.accepted(request('ses_a', 'c1', paths));
    const [call] = review.acceptedCalls();
    expect(call?.files).toHaveLength(MAX_CALL_FILES);
    expect(call?.partial).toBe(true);
  });

  it('judges a turn at its end from the store and writes its accepted states (one write)', async () => {
    const h = harness();
    h.f.sessions.set('ses_a', session('ses_a'));
    h.f.open.add('ses_a');
    h.f.turns.set('ses_a', [indexed('msg_t', ['a.ts', 'b.ts'])]);
    h.f.messages.set('ses_a', [
      userMessage('msg_t'),
      step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
      step('msg_b1', [editCall('b1', ['b.ts'])], ['b.ts']),
    ]);
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.f.fire({ kinds: new Set(['status']), sessionIDs: new Set(['ses_a']) });
    await h.flush();
    expect(h.writes).toEqual([
      { sessionID: 'ses_a', turn: 'msg_t', files: new Map([['a.ts', 'accepted']]) },
    ]);
    expect(h.review.marksOf('ses_a', 'msg_t')('b.ts')).toEqual(['withoutReview']);
    expect(h.review.marksOf('ses_a', 'msg_t')('a.ts')).toBeUndefined();
    // The record of the turn goes once its states are written.
    expect(h.review.acceptedCalls()).toHaveLength(0);
  });

  it('a rejected edit gives no row and no state', async () => {
    const h = harness();
    h.f.sessions.set('ses_a', session('ses_a'));
    h.f.open.add('ses_a');
    h.f.turns.set('ses_a', [indexed('msg_t', [])]);
    h.f.messages.set('ses_a', [
      userMessage('msg_t'),
      step(
        'msg_c1',
        [editCall('c1', ['a.ts'], { status: 'error', error: 'permission.rejected' })],
        [],
      ),
    ]);
    h.f.fire({ kinds: new Set(['status']), sessionIDs: new Set(['ses_a']) });
    await h.flush();
    expect(h.writes).toEqual([]);
    expect(h.review.marksOf('ses_a', 'msg_t')('a.ts')).toBeUndefined();
  });

  it('settle at the task end: the overlay reads accepted at once, until the record shows it', () => {
    const h = harness();
    h.f.sessions.set('ses_a', session('ses_a'));
    h.f.open.add('ses_a');
    h.f.turns.set('ses_a', [indexed('msg_t', ['a.ts'])]);
    h.f.messages.set('ses_a', [
      userMessage('msg_t'),
      step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
    ]);
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.review.settle('ses_a');
    const empty = reviewOf({});
    expect([...(h.review.overlay('ses_a', empty)?.get('msg_t')?.paths ?? [])]).toEqual(['a.ts']);
    expect(h.review.overlaid(['ses_a'])).toBe(true);
    // The record shows it: the overlay goes.
    h.f.sessions.set('ses_a', {
      ...session('ses_a'),
      metadata: {
        'vscodeExt.review': { turns: { msg_t: { at: 100, files: { 'a.ts': 'accepted' } } } },
      },
    });
    expect(h.review.overlaid(['ses_a'])).toBe(false);
  });

  it('a write that fails drops the overlay and keeps the records for the next try', async () => {
    const h = harness();
    const changed = vi.fn();
    h.review.onDidChange(changed);
    h.f.sessions.set('ses_a', session('ses_a'));
    h.f.open.add('ses_a');
    h.f.turns.set('ses_a', [indexed('msg_t', ['a.ts'])]);
    h.f.messages.set('ses_a', [
      userMessage('msg_t'),
      step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
    ]);
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.fail.next = true;
    h.review.settle('ses_a');
    await h.flush();
    expect(h.review.overlaid(['ses_a'])).toBe(false);
    expect(h.review.acceptedCalls()).toHaveLength(1);
    expect(changed).toHaveBeenCalledWith('ses_a');
    // The next change of the session tries again.
    h.f.fire({ kinds: new Set(['status']), sessionIDs: new Set(['ses_a']) });
    await h.flush();
    expect(h.writes).toHaveLength(1);
    expect(h.review.acceptedCalls()).toHaveLength(0);
  });

  it('a reload between Accept and the turn’s end: the record and the once answers come back', async () => {
    const first = harness({ now: () => 50 });
    first.review.accepted(request('ses_a', 'c1', ['a.ts']));
    first.f.fire({
      settled: [{ request: request('ses_a', 'o1', ['o.ts']), how: 'once' }],
    });
    first.review.dispose();
    // The window starts again at 500, after the turn started (100): the history of the tree is read.
    const h = harness({ persisted: first.saved.value, now: () => 500 });
    expect(h.review.acceptedCalls()).toHaveLength(1);
    h.f.sessions.set('ses_a', session('ses_a'));
    h.pages.set(
      'ses_a',
      durable('msg_t', [
        { id: 'c1', paths: ['a.ts'] },
        { id: 'o1', paths: ['o.ts'] },
        { id: 'b1', paths: ['b.ts'] },
      ]),
    );
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    await h.flush();
    expect(h.writes).toEqual([
      { sessionID: 'ses_a', turn: 'msg_t', files: new Map([['a.ts', 'accepted']]) },
    ]);
    const marks = h.review.marksOf('ses_a', 'msg_t');
    expect(marks('b.ts')).toEqual(['withoutReview']);
    // Answered once in another window: no mark.
    expect(marks('o.ts')).toBeUndefined();
    // The marks are kept for the next reload too.
    const again = harness({ persisted: h.saved.value });
    expect(again.review.marksOf('ses_a', 'msg_t')('b.ts')).toEqual(['withoutReview']);
  });

  it('a call that completed before the window opened (resync): its turn is read whole', async () => {
    const h = harness({ now: () => 500 });
    h.f.sessions.set('ses_a', session('ses_a'));
    // The index has the turn from the resync on; the history has the call from before.
    h.f.turns.set('ses_a', [indexed('msg_t', ['a.ts'], 100)]);
    h.pages.set('ses_a', durable('msg_t', [{ id: 'b1', paths: ['a.ts'] }]));
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    await h.flush();
    expect(h.writes).toEqual([]);
    expect(h.review.marksOf('ses_a', 'msg_t')('a.ts')).toEqual(['withoutReview']);
  });

  it('a turn of many steps is read back across history pages', async () => {
    const h = harness({ now: () => 50 });
    h.f.sessions.set('ses_a', session('ses_a'));
    const calls = Array.from({ length: 80 }, (_, i) => ({
      id: `c${String(i)}`,
      paths: [`f${String(i)}.ts`],
    }));
    for (const call of calls) h.review.accepted(request('ses_a', call.id, call.paths));
    h.pages.set('ses_a', durable('msg_t', calls));
    h.f.fire({ kinds: new Set(['status']), sessionIDs: new Set(['ses_a']) });
    await h.flush();
    expect(h.writes[0]?.files.size).toBe(80);
  });

  it.each([1, 2, 10])(
    'a subagent at depth %i: its held edit accepted in the root’s chat counts in its own session',
    async (depth) => {
      const h = harness({ now: () => 50 });
      h.f.sessions.set('ses_root', session('ses_root'));
      let parent = 'ses_root';
      for (let i = 1; i <= depth; i++) {
        const id = `ses_d${String(i)}`;
        h.f.sessions.set(id, session(id, parent));
        parent = id;
      }
      h.f.turns.set('ses_root', [{ ...indexed('msg_root', [], 90), open: true }]);
      h.f.status.set('ses_root', 'busy');
      h.review.accepted(request(parent, 'c1', ['a.ts']));
      h.pages.set(
        parent,
        durable('msg_child', [
          { id: 'c1', paths: ['a.ts'] },
          { id: 'b1', paths: ['b.ts'] },
        ]),
      );
      h.f.fire({ kinds: new Set(['status']), sessionIDs: new Set([parent]) });
      await h.flush();
      expect(h.writes).toEqual([
        { sessionID: parent, turn: 'msg_child', files: new Map([['a.ts', 'accepted']]) },
      ]);
      expect(h.review.marksOf(parent, 'msg_child')('b.ts')).toEqual(['withoutReview']);
    },
  );

  it('a subagent that wrote the root’s accepted file keeps the root’s row open', () => {
    const h = harness({ now: () => 50 });
    h.f.sessions.set('ses_root', session('ses_root'));
    h.f.sessions.set('ses_child', session('ses_child', 'ses_root'));
    h.f.open.add('ses_root');
    h.f.turns.set('ses_root', [indexed('msg_t', ['a.ts'], 100)]);
    h.f.turns.set('ses_child', [indexed('msg_ct', ['a.ts'], 120)]);
    h.f.messages.set('ses_root', [
      userMessage('msg_t'),
      step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
    ]);
    h.review.accepted(request('ses_root', 'c1', ['a.ts']));
    h.review.settle('ses_root');
    expect(h.review.overlaid(['ses_root'])).toBe(false);
    expect(h.review.marksOf('ses_root', 'msg_t')('a.ts')).toEqual(['afterAccept']);
  });

  it('a switch from "per change" to "per task" in the middle of a task: what is unresolved stays', () => {
    let perChange = true;
    const h = harness({ now: () => 50, perChange: () => perChange });
    h.f.sessions.set('ses_a', session('ses_a'));
    h.f.open.add('ses_a');
    h.f.turns.set('ses_a', [indexed('msg_t', ['a.ts', 'b.ts'])]);
    h.f.messages.set('ses_a', [
      userMessage('msg_t'),
      step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
      // After the switch: no request, no card.
      step('msg_b1', [editCall('b1', ['b.ts'])], ['b.ts']),
    ]);
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    perChange = false;
    h.review.settle('ses_a');
    const overlay = h.review.overlay('ses_a', reviewOf({}));
    expect([...(overlay?.get('msg_t')?.paths ?? [])]).toEqual(['a.ts']);
    // The turn had a card accepted: its write without one is still named.
    expect(h.review.marksOf('ses_a', 'msg_t')('b.ts')).toEqual(['withoutReview']);
  });

  it('a range key reads the marks of every judged turn of the task', async () => {
    const h = harness({ now: () => 50 });
    h.f.sessions.set('ses_a', session('ses_a'));
    h.f.open.add('ses_a');
    h.f.turns.set('ses_a', [indexed('msg_t1', ['a.ts'], 100), indexed('msg_t3', ['b.ts'], 300)]);
    h.f.messages.set('ses_a', [
      userMessage('msg_t1', 100),
      step('msg_b1', [editCall('b1', ['a.ts'])], ['a.ts']),
      userMessage('msg_t3', 300),
      step('msg_b2', [editCall('b2', ['b.ts'])], ['b.ts']),
    ]);
    h.f.fire({ kinds: new Set(['status']), sessionIDs: new Set(['ses_a']) });
    await h.flush();
    const marks = h.review.marksOf('ses_a', 'msg_t1\u0001msg_t3');
    expect(marks('a.ts')).toEqual(['withoutReview']);
    expect(marks('b.ts')).toEqual(['withoutReview']);
    expect(h.review.marksOf('ses_a', 'msg_t2\u0001msg_t3')('a.ts')).toBeUndefined();
  });

  it('a deleted session takes its records and marks along', () => {
    const h = harness();
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.f.fire({ kinds: new Set(['sessions']), sessionIDs: new Set(['ses_a']) });
    expect(h.review.acceptedCalls()).toHaveLength(0);
  });

  it('an unreadable workspace state is ignored', () => {
    for (const persisted of [
      null,
      'x',
      { calls: 'x' },
      { calls: [{ s: 1 }], once: [1], marks: [{ s: 'a' }] },
    ]) {
      const h = harness({ persisted: persisted as Json });
      expect(h.review.acceptedCalls()).toEqual([]);
    }
  });
});
