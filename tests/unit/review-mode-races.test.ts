// SPEC-CHG-11, SPEC-PERM-06 (FR-CHG-17.2, FR-CHG-21; #385): overlapping review mode switches of
// one session and the give-backs of those that fail. Every read and write of a session can be held
// and then let through or failed one by one, so each interleaving is a fixed order. The real store,
// the real modes, rules and writer, and a fake OpenCode that checks after every PATCH that a
// session whose record names "per change" holds our `edit * ask` (the invariant of #375). After
// each case nothing is left: no wish, no list of a switch, no give-back on its way. A seeded run of
// random interleavings checks the same, and that every session of the tree ends in the mode of its
// root. Each count is tried with 0, 1, n and a very large one.
import { afterEach, describe, expect, it } from 'vitest';
import type { UpdateSessionBody } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { editRulesFor, markerOf, type Rule } from '../../src/permissions/editRules';
import {
  explicitReview,
  isPerChange,
  MetadataWriter,
  type ReviewMode,
  type SwitchOutcome,
  withReview,
} from '../../src/permissions/modes';
import { PerChangeRules } from '../../src/permissions/perChange';
import { ReviewModes } from '../../src/permissions/reviewModes';
import { SessionStore } from '../../src/store/store';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: Date.now() + counter, data, raw: {} };
};

/** Lets queued promise chains and timers of 0 ms run. */
const flush = async (times = 5) => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const rule = (action: string, resource: string, effect: Rule['effect']): Rule => ({
  action,
  resource,
  effect,
});
const ALLOW_ALL = rule('*', '*', 'allow');
const BUILD = [ALLOW_ALL, rule('edit', 'cfg/*', 'deny')];
const REVIEWER = [ALLOW_ALL, rule('edit', 'cfg/*', 'deny'), rule('edit', '*', 'deny')];
const MODES: readonly ReviewMode[] = ['perChange', 'perTask', 'none'];

/** What OpenCode keeps of a session. */
interface Record_ {
  agent?: string;
  metadata?: Json;
  permissions?: unknown[];
  parentID?: string;
}

/** A read or write that waits to be let through or failed. */
interface Op {
  kind: 'GET' | 'PATCH';
  sessionID: string;
  settle: (ok: boolean) => void;
}

/**
 * A fake OpenCode whose reads and writes of the sessions `parked` names wait in `pending` until a
 * test lets them through or fails them. After every PATCH it checks the invariant.
 */
class FakeOpenCode {
  readonly sessions = new Map<string, Record_>();
  readonly agents = new Map<string, Rule[]>([
    ['build', BUILD],
    ['reviewer', REVIEWER],
  ]);
  readonly pending: Op[] = [];
  /** Whether the reads and writes of a session wait in `pending`. */
  parked: (sessionID: string) => boolean = () => false;
  /** `<session> after PATCH <session>`: a record that names "per change" without our `edit * ask`. */
  readonly breaches: string[] = [];
  /** Called with each PATCH that lands (a trace for a failing seed). */
  onPatch?: (sessionID: string, body: UpdateSessionBody) => void;
  constructor(private readonly store: () => SessionStore) {}

  private wait(kind: Op['kind'], sessionID: string): Promise<boolean> {
    if (!this.parked(sessionID)) return Promise.resolve(true);
    return new Promise((settle) => this.pending.push({ kind, sessionID, settle }));
  }

  async session(sessionID: string): Promise<Json | undefined> {
    if (!(await this.wait('GET', sessionID))) {
      throw new OpenCodeError(500, 'UnknownError', 'boom', {});
    }
    const record = this.sessions.get(sessionID);
    if (!record) throw new OpenCodeError(404, 'SessionNotFoundError', 'gone', {});
    return structuredClone({ id: sessionID, ...record });
  }

  async updateSession(sessionID: string, body: UpdateSessionBody): Promise<void> {
    if (!(await this.wait('PATCH', sessionID))) {
      throw new OpenCodeError(500, 'UnknownError', 'boom', {});
    }
    const record = this.sessions.get(sessionID) ?? {};
    const events: ApiEvent[] = [];
    if (body.permissions !== undefined && body.permissions !== null) {
      record.permissions = structuredClone(body.permissions);
      events.push(
        ev('session.permissions', { sessionID, permissions: structuredClone(body.permissions) }),
      );
    }
    if (body.metadata !== undefined) {
      record.metadata = structuredClone(body.metadata as Json);
      events.push(
        ev('session.metadata.updated', { sessionID, metadata: structuredClone(body.metadata) }),
      );
    }
    this.sessions.set(sessionID, record);
    this.onPatch?.(sessionID, body);
    for (const [id, each] of this.sessions) {
      const asks = ((each.permissions ?? []) as Rule[]).some(
        (one) => one.action === 'edit' && one.resource === '*' && one.effect === 'ask',
      );
      if (isPerChange(each.metadata) && !asks) this.breaches.push(`${id} after PATCH ${sessionID}`);
    }
    for (const event of events) this.store().applyEvent(event);
  }

  agentList(): Json[] {
    return [...this.agents].map(([id, permissions]) => ({ id, permissions }));
  }
}

/** The state of `ReviewModes` that must be empty once nothing is on its way. */
interface Internals {
  wanted: Map<string, unknown>;
  walks: Map<number, unknown>;
  following: Map<string, unknown>;
  givingBack: Map<string, unknown>;
  running: Map<number, unknown>;
  live: Set<number>;
}

/** A small seeded generator (mulberry32): the same seed gives the same choices. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ids = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i)}`);
const agentOf = (i: number) => (i % 2 ? 'reviewer' : 'build');

describe('overlapping review mode switches (#385, SPEC-CHG-11)', { timeout: 120_000 }, () => {
  let store: SessionStore;
  let opencode: FakeOpenCode;
  let rules: PerChangeRules | undefined;
  let modes: ReviewModes | undefined;
  let lines: string[] = [];
  /** Agent lists wait for this while set (the rules of "per change" read them first). */
  let agentsGate: Promise<void> | undefined;
  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    info: (message: string) => lines.push(`info ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };

  /** A fresh store, fake OpenCode and window, with `ses_p` (agent build) and its `tree`. */
  const start = (tree: [id: string, parentID: string, agent: string][] = [], mode?: ReviewMode) => {
    rules?.dispose();
    modes?.dispose();
    lines = [];
    agentsGate = undefined;
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    opencode = new FakeOpenCode(() => store);
    opencode.onPatch = (sessionID, body) =>
      lines.push(
        `PATCH ${sessionID} ${String(explicitReview(body.metadata))}${body.permissions === undefined ? '' : ` rules ${String((body.permissions as unknown[]).length)}`}`,
      );
    const metadata = mode === undefined ? undefined : withReview({}, mode);
    const sessions: Json[] = [];
    for (const [id, parentID, agent] of [['ses_p', '', 'build'] as const, ...tree]) {
      const record: Record_ = {
        agent,
        ...(parentID === '' ? {} : { parentID }),
        ...(metadata === undefined ? {} : { metadata }),
      };
      opencode.sessions.set(id, structuredClone(record));
      sessions.push({
        id,
        time: { created: 1, updated: 1 },
        location: { directory: '/work' },
        ...record,
      });
    }
    store.applySnapshot({
      sessions: structuredClone(sessions),
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    const writer = new MetadataWriter(() => opencode);
    const perChange = new PerChangeRules({
      store,
      client: () => ({
        agents: async () => {
          await agentsGate;
          return opencode.agentList();
        },
        config: () => Promise.resolve([]),
        message: () => Promise.resolve(undefined),
      }),
      writer,
      broker: { rejectByRule: () => Promise.resolve('approved') },
      holds: (id) => modes?.perChange(id) ?? false,
      wanted: (id) => modes?.wantedMode(id),
      retryMs: 5,
      leftoverMs: 0,
      rootFolder: () => '/work',
      log,
      catalogWaitMs: 20,
      recheckMs: 5,
    });
    rules = perChange;
    const review = new ReviewModes({
      store,
      writer,
      log,
      defaultMode: () => 'perTask',
      rules: perChange,
      retryMs: 5,
    });
    modes = review;
    return review;
  };

  /** A child OpenCode creates: it copies the parent's metadata and rules (P4, OS-1). */
  const spawn = (childID: string, parentID: string, agent = 'build') => {
    const parent = opencode.sessions.get(parentID) ?? {};
    const record: Record_ = {
      agent,
      parentID,
      ...(parent.metadata ? { metadata: structuredClone(parent.metadata) } : {}),
      ...(parent.permissions ? { permissions: structuredClone(parent.permissions) } : {}),
    };
    opencode.sessions.set(childID, record);
    store.applyEvent(
      ev('session.created', { sessionID: childID, location: { directory: '/work' }, ...record }),
    );
  };

  /** Holds the reads and writes of these sessions (none: of all); lets the others' through. */
  const hold = async (...sessionIDs: string[]) => {
    opencode.parked =
      sessionIDs.length === 0 ? () => true : (sessionID) => sessionIDs.includes(sessionID);
    for (const op of [...opencode.pending]) {
      if (opencode.parked(op.sessionID)) continue;
      opencode.pending.splice(opencode.pending.indexOf(op), 1);
      op.settle(true);
    }
    await flush();
  };
  /** Waits until a read or write of the session waits, then lets it through or fails it. */
  const step = async (kind: Op['kind'], sessionID: string, ok = true) => {
    for (let round = 0; round < 300; round++) {
      const index = opencode.pending.findIndex(
        (op) => op.kind === kind && op.sessionID === sessionID,
      );
      if (index >= 0) {
        const [op] = opencode.pending.splice(index, 1);
        op?.settle(ok);
        await flush();
        return;
      }
      await flush(1);
    }
    throw new Error(
      `no ${kind} ${sessionID} waits; waiting: ${opencode.pending.map((op) => `${op.kind} ${op.sessionID}`).join(', ')}`,
    );
  };
  /** A whole write of the session: its read, then its PATCH. */
  const write = async (sessionID: string, ok = true) => {
    await step('GET', sessionID);
    await step('PATCH', sessionID, ok);
  };
  /** Waits until `done` holds, a macrotask at a time. */
  const until = async (done: () => boolean) => {
    for (let round = 0; round < 500 && !done(); round++) await flush(1);
    expect(done()).toBe(true);
  };
  const internals = () => modes as unknown as Internals;
  const quiet = () => {
    const state = internals();
    return (
      state.wanted.size === 0 &&
      state.walks.size === 0 &&
      state.following.size === 0 &&
      state.givingBack.size === 0 &&
      state.running.size === 0 &&
      state.live.size === 0
    );
  };
  /** Holds nothing any more and lets everything through, until nothing is on its way. */
  const drain = async (...switches: Promise<SwitchOutcome>[]) => {
    opencode.parked = () => false;
    let done = false;
    const all = Promise.all(switches).then(() => {
      done = true;
    });
    for (let round = 0; round < 2000; round++) {
      for (const op of opencode.pending.splice(0)) op.settle(true);
      await flush(2);
      if (done && opencode.pending.length === 0 && quiet()) break;
    }
    await all;
    // Leftover passes and rechecks of the rules (timers of a few ms).
    await new Promise((resolve) => setTimeout(resolve, 30));
    await flush(10);
  };
  /** Nothing is left once everything settled, and the invariant held after every PATCH. */
  const settled = () => {
    const state = internals();
    expect(opencode.breaches).toEqual([]);
    expect([...state.wanted.keys()], 'wishes').toEqual([]);
    expect([...state.walks.keys()], 'lists').toEqual([]);
    expect([...state.following.keys()], 'following').toEqual([]);
    expect([...state.givingBack.keys()], 'give-backs').toEqual([]);
    expect([...state.running.keys()], 'switches').toEqual([]);
    expect([...state.live], 'live').toEqual([]);
  };
  const modeOf = (id: string) => explicitReview(opencode.sessions.get(id)?.metadata);
  /** The session is in `mode`; in "per change" with the rules of its agent, else without ours. */
  const inMode = (id: string, mode: ReviewMode | undefined, why = '') => {
    const record = opencode.sessions.get(id);
    expect(modeOf(id), `${why} ${id}`).toBe(mode);
    if (mode === 'perChange') {
      expect(record?.permissions, `${why} ${id}`).toEqual(
        editRulesFor(record?.agent === 'reviewer' ? REVIEWER : BUILD),
      );
    } else expect(markerOf(record?.metadata), `${why} ${id}`).toBeUndefined();
  };

  afterEach(() => {
    rules?.dispose();
    modes?.dispose();
    rules = undefined;
    modes = undefined;
  });

  describe('m2-1, m-D (b): the list of a failed switch stays while a follower may still go back', () => {
    /**
     * A fails for ses_p with `n` children created during it; a retry B to the same mode, which
     * holds them, is still on its way when A has ended.
     */
    const failedThenHeld = async (n: number) => {
      const review = start([], 'perTask');
      await hold();
      const a = review.set('ses_p', 'none');
      await flush();
      const children = ids('ses_c', n);
      for (const id of children) spawn(id, 'ses_p');
      await flush();
      for (const id of children) await write(id);
      // B holds the children; its write of ses_p waits behind A's, which fails.
      const b = review.set('ses_p', 'none');
      await flush();
      await write('ses_p', false);
      expect((await a).ok).toBe(false);
      for (const id of children) expect(modeOf(id), id).toBe('none');
      return { review, b, children };
    };

    it('a pick of the first or the last of 1, 5 and 50 children after A ended takes it over: B fails, that child keeps the pick, the others go back', async () => {
      for (const n of [1, 5, 50]) {
        const { review, b, children } = await failedThenHeld(n);
        const picked = [...new Set([children[0]!, children.at(-1)!])];
        // It has "none" through the failed switch, held by B: picking it is a write.
        for (const id of picked) expect(review.needsWrite(id, 'none'), id).toBe(true);
        const picks = picked.map((id) => review.set(id, 'none'));
        for (const id of picked) await step('GET', id);
        for (const outcome of await Promise.all(picks)) expect(outcome).toEqual({ ok: true });
        await step('GET', 'ses_p', false);
        await drain(b);
        expect((await b).ok).toBe(false);
        for (const id of children)
          expect(modeOf(id), id).toBe(picked.includes(id) ? 'none' : 'perTask');
        expect(modeOf('ses_p')).toBe('perTask');
        for (const id of picked) expect(review.needsWrite(id, 'none'), id).toBe(false);
        settled();
      }
    });

    it('0, 1, 5 and 50 grandchildren created under a held child after A ended, and a chain to depth 10, follow it back when B fails', async () => {
      for (const shape of [0, 1, 5, 50, 'chain'] as const) {
        const { b, children } = await failedThenHeld(3);
        const below = ids('ses_g', shape === 'chain' ? 9 : shape);
        for (const [i, id] of below.entries()) {
          spawn(id, shape === 'chain' && i > 0 ? below[i - 1]! : children[1]!);
        }
        await flush();
        await step('GET', 'ses_p', false);
        await drain(b);
        expect((await b).ok).toBe(false);
        for (const id of ['ses_p', ...children, ...below]) {
          expect(modeOf(id), `${String(shape)} ${id}`).toBe('perTask');
        }
        settled();
      }
    });

    it('B goes through: the held children and a child created under one after A ended keep "none"', async () => {
      const { b, children } = await failedThenHeld(5);
      spawn('ses_g', children[0]!);
      await flush();
      await write('ses_p');
      expect(await b).toEqual({ ok: true });
      await drain();
      for (const id of ['ses_p', ...children, 'ses_g']) expect(modeOf(id), id).toBe('none');
      settled();
    });
  });

  describe('m-D (a): a child created under a follower that a newer switch writes', () => {
    /**
     * A: ses_p from "per task" to "none", its read back, its PATCH waiting; ses_c created during
     * it has "none"; B: ses_p to `newer`, which targets ses_c; children created under ses_c then.
     */
    const twoSwitches = async (newer: ReviewMode, shape: number | 'chain') => {
      const review = start([], 'perTask');
      await hold();
      const a = review.set('ses_p', 'none');
      await flush();
      spawn('ses_c', 'ses_p');
      await flush();
      await write('ses_c');
      await step('GET', 'ses_p');
      const b = review.set('ses_p', newer);
      await flush();
      const below = ids('ses_g', shape === 'chain' ? 10 : shape);
      for (const [i, id] of below.entries()) {
        spawn(id, shape === 'chain' && i > 0 ? below[i - 1]! : 'ses_c', agentOf(i));
      }
      await flush();
      for (const id of below) expect(review.intent(id), id).toBe(newer);
      return { review, a, b, below };
    };

    it('follows that follower back when both switches fail: B to "per change" and "per task"; 1, 5 and 50 children, a chain to depth 10', async () => {
      for (const newer of ['perChange', 'perTask'] as const) {
        for (const shape of [1, 5, 50, 'chain'] as const) {
          const { a, b, below } = await twoSwitches(newer, shape);
          await step('PATCH', 'ses_p', false);
          expect((await a).ok).toBe(false);
          await step('GET', 'ses_p', false);
          await drain(b);
          expect((await b).ok).toBe(false);
          for (const id of ['ses_p', 'ses_c', ...below])
            inMode(id, 'perTask', `${newer} ${String(shape)}`);
          settled();
        }
      }
    }, 60_000);

    it('A goes through and B fails: they go back with B to what they copied, "none"; B goes through: they keep its mode', async () => {
      for (const ends of ['fails', 'goes through'] as const) {
        for (const shape of [1, 5, 'chain'] as const) {
          const { a, b, below } = await twoSwitches('perTask', shape);
          await step('PATCH', 'ses_p');
          expect(await a).toEqual({ ok: true });
          await step('GET', 'ses_p', ends === 'goes through');
          await drain(b);
          const end = ends === 'fails' ? 'none' : 'perTask';
          for (const id of ['ses_p', 'ses_c', ...below])
            inMode(id, end, `${ends} ${String(shape)}`);
          settled();
        }
      }
    }, 60_000);
  });

  describe('m2-2: picking the mode a held or lost child has', () => {
    it('is a write while a newer switch in progress holds the child, and holds when that switch fails: 1, 5 and 50 children, the first and the last picked', async () => {
      for (const n of [1, 5, 50]) {
        const review = start([], 'perTask');
        await hold();
        const a = review.set('ses_p', 'none');
        await flush();
        const children = ids('ses_c', n);
        for (const id of children) spawn(id, 'ses_p');
        await flush();
        for (const id of children) await write(id);
        // B, a retry, holds the children (they have its mode): it writes only ses_p.
        const b = review.set('ses_p', 'none');
        await flush();
        const picked = [...new Set([children[0]!, children.at(-1)!])];
        for (const id of picked) expect(review.needsWrite(id, 'none'), id).toBe(true);
        const picks = picked.map((id) => review.set(id, 'none'));
        for (const id of picked) await step('GET', id);
        for (const outcome of await Promise.all(picks)) expect(outcome).toEqual({ ok: true });
        // Both switches of ses_p fail.
        await write('ses_p', false);
        expect((await a).ok).toBe(false);
        await step('GET', 'ses_p', false);
        await drain(b);
        for (const id of children) {
          expect(modeOf(id), id).toBe(picked.includes(id) ? 'none' : 'perTask');
        }
        // The pick went through and holds the child: picking it again writes nothing.
        for (const id of picked) expect(review.needsWrite(id, 'none'), id).toBe(false);
        settled();
      }
    });

    it('is a write while a lost give-back of the child waits for its holder, and holds when the holder fails', async () => {
      const review = start([], 'perTask');
      await hold();
      const a = review.set('ses_p', 'none');
      await flush();
      spawn('ses_c', 'ses_p');
      await flush();
      await write('ses_c');
      await write('ses_p', false);
      // A's give-back of ses_c reads its record while B, a retry, holds the child: lost.
      const b = review.set('ses_p', 'none');
      await flush();
      await step('GET', 'ses_c');
      expect((await a).ok).toBe(false);
      expect(modeOf('ses_c')).toBe('none');
      expect(review.needsWrite('ses_c', 'none')).toBe(true);
      const pick = review.set('ses_c', 'none');
      await step('GET', 'ses_c');
      expect(await pick).toEqual({ ok: true });
      await step('GET', 'ses_p', false);
      await drain(b);
      expect(modeOf('ses_c')).toBe('none');
      expect(modeOf('ses_p')).toBe('perTask');
      settled();
    });
  });

  describe('m2-3: a switch whose write of its session a newer one took over', () => {
    it('gives back the children created during it when the newer one fails too: 0, 1, 5 and 50, with "per task" and "per change" before', async () => {
      for (const before of ['perTask', 'perChange'] as const) {
        for (const n of [0, 1, 5, 50]) {
          const review = start([], before === 'perTask' ? 'perTask' : undefined);
          if (before === 'perChange') {
            expect(await review.set('ses_p', 'perChange')).toEqual({ ok: true });
          }
          await hold();
          // B: ses_p to "none"; its read of ses_p waits.
          const b = review.set('ses_p', 'none');
          await flush();
          const children = ids('ses_c', n);
          for (const [i, id] of children.entries()) spawn(id, 'ses_p', agentOf(i));
          await flush();
          // D: ses_p to "per task" takes B's write over, then fails for ses_p.
          const d = review.set('ses_p', 'perTask');
          await flush();
          await step('GET', 'ses_p');
          expect(await b).toEqual({ ok: true });
          await step('GET', 'ses_p', false);
          await drain(d);
          expect((await d).ok).toBe(false);
          for (const id of ['ses_p', ...children]) inMode(id, before, `${before} ${String(n)}`);
          settled();
        }
      }
    }, 60_000);
  });

  describe('m2-4, open point 4 of #384: a newer switch that fails puts the older wish back', () => {
    it('an older switch that went through for the session still writes the children the newer one took over: 1, 5 and 50 children, the newer one coming at the first or the last child', async () => {
      for (const at of ['first', 'last'] as const) {
        for (const n of [1, 5, 50]) {
          const children = ids('ses_c', n);
          const review = start(
            children.map((id, i) => [id, 'ses_p', agentOf(i)]),
            'perTask',
          );
          await hold();
          const b = review.set('ses_p', 'none');
          await write('ses_p');
          for (const id of at === 'first' ? [] : children.slice(0, -1)) await write(id);
          const d = review.set('ses_p', 'perChange');
          await flush();
          await step('GET', 'ses_p', false);
          await drain(b, d);
          expect(await b).toEqual({ ok: true });
          expect((await d).ok).toBe(false);
          for (const id of ['ses_p', ...children]) inMode(id, 'none', `${at} ${String(n)}`);
          settled();
        }
      }
    }, 60_000);

    it("a child's own write of the mode of a switch that went through, taken over by a newer switch that fails, goes on: 1, 5 and 50 children", async () => {
      for (const n of [1, 5, 50]) {
        const review = start([], 'none');
        await hold();
        const c = review.set('ses_p', 'perChange');
        await step('GET', 'ses_p');
        const children = ids('ses_c', n);
        for (const [i, id] of children.entries()) spawn(id, 'ses_p', agentOf(i));
        await flush();
        // D takes the children over, then C's write of ses_p lands and D's fails.
        const d = review.set('ses_p', 'perTask');
        await flush();
        await step('PATCH', 'ses_p');
        expect(await c).toEqual({ ok: true });
        await step('GET', 'ses_p', false);
        await drain(d);
        expect((await d).ok).toBe(false);
        for (const id of ['ses_p', ...children]) inMode(id, 'perChange', String(n));
        settled();
      }
    }, 60_000);
  });

  describe('open point 3 of #384: a switch to "per change" that took a give-back over', () => {
    it('writes that give-back again where the give-back and its own write of the child fail: the child does not stay "per task" under a parent in "per change"', async () => {
      const review = start([], undefined);
      expect(await review.set('ses_p', 'perChange')).toEqual({ ok: true });
      await hold('ses_p');
      const a = review.set('ses_p', 'perTask');
      await flush();
      spawn('ses_c', 'ses_p', 'reviewer');
      // The child's own switch away goes through: its mode, then its rules go.
      await until(
        () =>
          modeOf('ses_c') === 'perTask' &&
          markerOf(opencode.sessions.get('ses_c')?.metadata) === undefined,
      );
      await hold('ses_p', 'ses_c');
      await write('ses_p', false);
      // The give-back of the child waits at its read; D to "per change" takes it over.
      await until(() => review.wantedMode('ses_c') === 'perChange');
      expect(review.needsWrite('ses_p', 'perChange')).toBe(true);
      const d = review.set('ses_p', 'perChange');
      await flush();
      // The give-back's write fails, D's read of ses_p finds it right, D's write of ses_c fails.
      await write('ses_c', false);
      await step('GET', 'ses_p');
      await write('ses_c', false);
      await drain(a, d);
      expect((await a).ok).toBe(false);
      expect((await d).ok).toBe(false);
      inMode('ses_p', 'perChange');
      inMode('ses_c', 'perChange');
      settled();
    });
  });

  describe('the `lost` redo of a give-back of the metadata alone', () => {
    it('a retry that fails writes it again; a retry that went through keeps the child: 1, 5 and 50 children, the first or the last lost', async () => {
      for (const retry of ['fails', 'goes through'] as const) {
        for (const which of ['first', 'last'] as const) {
          for (const n of [1, 5, 50]) {
            const review = start([], 'perTask');
            await hold();
            const a = review.set('ses_p', 'none');
            await flush();
            const children = ids('ses_c', n);
            for (const id of children) spawn(id, 'ses_p');
            await flush();
            for (const id of children) await write(id);
            await write('ses_p', false);
            const lost = which === 'first' ? children[0]! : children.at(-1)!;
            // The give-backs before it land.
            for (const id of children.slice(0, children.indexOf(lost))) await write(id);
            // The retry starts while the give-back's read of that child waits: it reads under
            // the hold and writes nothing.
            const b = review.set('ses_p', 'none');
            await flush();
            await step('GET', lost);
            expect((await a).ok).toBe(false);
            expect(modeOf(lost)).toBe('none');
            await step('GET', 'ses_p', retry === 'goes through');
            await drain(b);
            expect((await b).ok).toBe(retry === 'goes through');
            const end = retry === 'fails' ? 'perTask' : 'none';
            for (const id of ['ses_p', ...children]) {
              expect(modeOf(id), `${retry} ${which} ${String(n)} ${id}`).toBe(end);
            }
            settled();
          }
        }
      }
    }, 60_000);
  });

  describe('m-B on the `enter` path, and in the other order', () => {
    /** ses_p in "per change"; A away from it fails; `n` children created during A wait to go back. */
    const failedAway = async (n: number) => {
      const review = start([], undefined);
      expect(await review.set('ses_p', 'perChange')).toEqual({ ok: true });
      await hold('ses_p');
      const a = review.set('ses_p', 'perTask');
      await flush();
      const children = ids('ses_c', n);
      for (const [i, id] of children.entries()) spawn(id, 'ses_p', agentOf(i));
      await until(() => children.every((id) => modeOf(id) === 'perTask'));
      await flush(10);
      await hold();
      await write('ses_p', false);
      return { review, a, children };
    };

    it('a retry to "per change" whose read of the session comes back after a newer switch took it over lets go; that one fails: every child gets "per change" back; 1, 5 and 50 children', async () => {
      for (const n of [1, 5, 50]) {
        const { review, a, children } = await failedAway(n);
        const retry = review.set('ses_p', 'perChange');
        await flush(10);
        const newer = review.set('ses_p', 'none');
        await flush(10);
        await step('GET', 'ses_p');
        expect(await retry).toEqual({ ok: true });
        await step('GET', 'ses_p', false);
        await drain(a, newer);
        expect((await newer).ok).toBe(false);
        for (const id of ['ses_p', ...children]) inMode(id, 'perChange', String(n));
        settled();
      }
    }, 60_000);

    it('the other order: the newer switch fails before the retry to "per change" reads the session (it waits for the agent list): the retry goes through and keeps every child; 1, 5 and 50 children', async () => {
      for (const n of [1, 5, 50]) {
        const { review, a, children } = await failedAway(n);
        let open = () => undefined as void;
        agentsGate = new Promise<void>((resolve) => {
          open = resolve;
        });
        (rules as unknown as { catalogs: Map<string, unknown> }).catalogs.clear();
        const retry = review.set('ses_p', 'perChange');
        const newer = review.set('ses_p', 'none');
        await flush(10);
        await step('GET', 'ses_p', false);
        expect((await newer).ok).toBe(false);
        agentsGate = undefined;
        open();
        await drain(a, retry);
        expect(await retry).toEqual({ ok: true });
        for (const id of ['ses_p', ...children]) inMode(id, 'perChange', String(n));
        settled();
      }
    }, 60_000);
  });

  describe('two holders letting go', () => {
    it('in either order: both failing, every child goes back; the second going through, what it holds keeps the mode; 1, 5 and 50 children, a chain to depth 10', async () => {
      for (const order of ['parent first', 'child first'] as const) {
        for (const second of ['fails', 'goes through'] as const) {
          for (const shape of [1, 5, 50, 'chain'] as const) {
            const review = start([], 'perTask');
            await hold();
            const a = review.set('ses_p', 'none');
            await flush();
            const children = ids('ses_c', shape === 'chain' ? 10 : shape);
            for (const [i, id] of children.entries()) {
              spawn(id, shape === 'chain' && i > 0 ? children[i - 1]! : 'ses_p');
            }
            await flush();
            for (const id of children) await write(id);
            // Two holders: one of the parent (all), one of the first child (its subtree).
            const h1 = review.set('ses_p', 'none');
            const h2 = review.set(children[0]!, 'none');
            await flush();
            await write('ses_p', false);
            expect((await a).ok).toBe(false);
            const ok = second === 'goes through';
            if (order === 'parent first') {
              await step('GET', 'ses_p', false);
              await step('GET', children[0]!, ok);
            } else {
              await step('GET', children[0]!, false);
              await step('GET', 'ses_p', ok);
            }
            await drain(h1, h2);
            for (const id of children) {
              const inSubtree = shape === 'chain' || id === children[0];
              const keeps = ok && (order === 'child first' || inSubtree);
              expect(modeOf(id), `${order} ${second} ${String(shape)} ${id}`).toBe(
                keeps ? 'none' : 'perTask',
              );
            }
            settled();
          }
        }
      }
    }, 60_000);
  });

  describe('n2-3: a grandchild reads the newest result of its parent', () => {
    it('three switches: the grandchild waits for its parent while that one is lost; the parent is written again, and the grandchild follows', async () => {
      const review = start([], 'perTask');
      await hold();
      const a = review.set('ses_p', 'none');
      await flush();
      spawn('ses_c', 'ses_p');
      spawn('ses_g', 'ses_c');
      await flush();
      await write('ses_c');
      await write('ses_g');
      // Z holds the grandchild only.
      const z = review.set('ses_g', 'none');
      await flush();
      // A fails: its give-back of ses_c waits at its read; the grandchild is held.
      await write('ses_p', false);
      // Z fails: its walk reaches the grandchild, which waits for its parent's result.
      await step('GET', 'ses_g', false);
      // E holds the child: the give-back reads under its hold and writes nothing (lost).
      const e = review.set('ses_c', 'none');
      await flush();
      await step('GET', 'ses_c');
      expect((await a).ok).toBe(false);
      // E fails and lets go: the child and the grandchild are written again.
      await step('GET', 'ses_c', false);
      await drain(e, z);
      expect((await z).ok).toBe(false);
      for (const id of ['ses_p', 'ses_c', 'ses_g']) expect(modeOf(id), id).toBe('perTask');
      settled();
    });
  });

  describe('0, 1, n and 1,000 overlapping switches of one session', () => {
    for (const count of [0, 1, 5, 1000]) {
      it(`${String(count)} switches at once, every other write of the parent failing, children created between them: every session ends in the parent's mode`, async () => {
        const review = start([['ses_c0', 'ses_p', 'build']], 'perTask');
        await hold();
        const switches: Promise<SwitchOutcome>[] = [];
        const next = random(count + 1);
        let children = 1;
        for (let i = 0; i < count; i++) {
          switches.push(review.set('ses_p', MODES[Math.floor(next() * 3)]!));
          if (i % Math.max(1, Math.floor(count / 20)) === 0 && children < 30) {
            spawn(
              `ses_c${String(children)}`,
              `ses_c${String(Math.floor(next() * children))}`,
              agentOf(children),
            );
            children++;
          }
        }
        await flush();
        for (let round = 0, fail = false; round < 20_000 && opencode.pending.length > 0; round++) {
          const op = opencode.pending.shift()!;
          if (op.sessionID === 'ses_p') fail = !fail;
          op.settle(op.sessionID !== 'ses_p' || !fail);
          await flush(1);
        }
        await drain(...switches);
        const end = modeOf('ses_p');
        for (let i = 0; i < children; i++) inMode(`ses_c${String(i)}`, end, String(count));
        settled();
      }, 300_000);
    }
  });

  describe('seeded random interleavings', () => {
    /**
     * One run: switches of the root (in `mixed` also of its descendants), children created under
     * any session of the tree, and the waiting reads and writes let through or failed in a random
     * order. In `root` only the root is switched and only its reads and writes fail: every session
     * of the tree ends in the root's mode.
     */
    const run = async (seed: number, kind: 'root' | 'mixed') => {
      const next = random(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
      const review = start([], pick(['perTask', 'none'] as const));
      if (next() < 0.3) expect((await review.set('ses_p', 'perChange')).ok).toBe(true);
      await hold();
      const tree = ['ses_p'];
      const switches: Promise<SwitchOutcome>[] = [];
      const trace: string[] = [];
      const steps = 20 + Math.floor(next() * 60);
      for (let i = 0; i < steps; i++) {
        const r = next();
        if (r < 0.18 && switches.length < 8) {
          const target = kind === 'root' || next() < 0.6 ? 'ses_p' : pick(tree);
          const mode = pick(MODES);
          trace.push(`set ${target} ${mode}`);
          lines.push(`>> set ${target} ${mode}`);
          switches.push(review.set(target, mode));
        } else if (r < 0.32 && tree.length < 12) {
          const id = `ses_${String(tree.length)}`;
          const parent = pick(tree);
          trace.push(`spawn ${id} under ${parent}`);
          lines.push(`>> spawn ${id} under ${parent}`);
          spawn(id, parent, next() < 0.5 ? 'build' : 'reviewer');
          tree.push(id);
        } else if (opencode.pending.length > 0) {
          const index = Math.floor(next() * opencode.pending.length);
          const op = opencode.pending[index]!;
          const fails =
            (kind === 'mixed' || op.sessionID === 'ses_p') &&
            next() < (op.kind === 'GET' ? 0.2 : 0.3);
          opencode.pending.splice(index, 1);
          trace.push(`${fails ? 'fail' : 'let'} ${op.kind} ${op.sessionID}`);
          lines.push(`>> ${fails ? 'fail' : 'let'} ${op.kind} ${op.sessionID}`);
          op.settle(!fails);
        }
        await flush(1 + Math.floor(next() * 3));
      }
      await drain(...switches);
      const where = `seed ${String(seed)} (${kind}): ${trace.join('; ')}`;
      if (process.env.REVIEW_RACES_DEBUG !== undefined) {
        console.log(`${where}\n${lines.join('\n')}`);
      }
      expect(opencode.breaches, where).toEqual([]);
      const state = internals();
      expect(
        quiet(),
        `${where}; left: ${JSON.stringify({
          wanted: [...state.wanted.keys()],
          walks: state.walks.size,
          following: [...state.following.keys()],
          givingBack: [...state.givingBack.keys()],
          running: state.running.size,
          live: state.live.size,
        })}`,
      ).toBe(true);
      if (kind === 'root') {
        const end = modeOf('ses_p');
        const differ = tree.filter((id) => modeOf(id) !== end);
        expect(
          differ.map((id) => `${id} ${String(modeOf(id))}`),
          `${where}; root ${String(end)}`,
        ).toEqual([]);
      }
    };

    // A longer run: REVIEW_RACES_SEEDS=<count> REVIEW_RACES_FIRST_SEED=<n>.
    const seeds = Number(process.env.REVIEW_RACES_SEEDS ?? '100');
    const first = Number(process.env.REVIEW_RACES_FIRST_SEED ?? '1');
    for (const kind of ['root', 'mixed'] as const) {
      it(`${String(seeds)} seeds from ${String(first)}, ${kind}: the invariant after every PATCH, nothing left${kind === 'root' ? ", every session in the root's mode" : ''}`, async () => {
        for (let seed = first; seed < first + seeds; seed++) await run(seed, kind);
      }, 1_800_000);
    }
  });
});
