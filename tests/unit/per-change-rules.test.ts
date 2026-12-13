// SPEC-PERM-06, SPEC-PERM-03, SPEC-PERM-04 AC-3, SPEC-CHG-11 (FR-CHG-21, FR-PERM-09, FR-CHG-17.2;
// #357): review mode "per change" on the broker side. The rules are written before the mode and
// restored exactly after it (AC-3), or left with a warning when another client changed them (F6);
// every descendant gets the rules of its own agent, parents first (F5); a held edit is never
// answered by a grant, unattended mode or the broker, and one its agent denies is rejected (the
// race). A real session store, the real modes and writer, a fake OpenCode. Each list is tried with
// 0, 1, n and a very large one.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PermissionReplyBody, UpdateSessionBody } from '../../src/api/client';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { PermissionBroker, type AutoOutcome } from '../../src/permissions/broker';
import {
  editEffect,
  editRulesFor,
  keepsResidue,
  MARKER_KEY,
  markerOf,
  withMarker,
  type Rule,
} from '../../src/permissions/editRules';
import { SessionGrants } from '../../src/permissions/grants';
import {
  ApprovalModes,
  isPerChange,
  MetadataWriter,
  MODES_KEY,
  namesPerChange,
  PER_CHANGE,
  reviewOf,
  withReview,
} from '../../src/permissions/modes';
import {
  AGENT_DENIED,
  catalogAgrees,
  PerChangeRules,
  type PerChangeDeps,
  type RulesFailure,
} from '../../src/permissions/perChange';
import { ReviewModes } from '../../src/permissions/reviewModes';
import { UnattendedResponder } from '../../src/permissions/unattended';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: Date.now() + counter, data, raw: {} };
};

const flush = async (times = 5) => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Waits until `done` holds, a macrotask at a time; fails after `ms`. */
const waitUntil = async (done: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
};

const rule = (action: string, resource: string, effect: Rule['effect']): Rule => ({
  action,
  resource,
  effect,
});
const ALLOW_ALL = rule('*', '*', 'allow');
const BUILD = [ALLOW_ALL, rule('edit', 'cfg/*', 'deny')];
const REVIEWER = [ALLOW_ALL, rule('edit', 'cfg/*', 'deny'), rule('edit', '*', 'deny')];
const PER_CHANGE_MODE = { [MODES_KEY]: { review: 'perChange' } };

/** What OpenCode keeps of a session. */
interface Record_ {
  agent?: string;
  metadata?: Json;
  permissions?: unknown[];
  parentID?: string;
}

/** A fake OpenCode: sessions with agent, metadata and rules, the agent list, the config. */
class FakeOpenCode {
  readonly sessions = new Map<string, Record_>();
  readonly agents = new Map<string, Rule[]>([
    ['build', BUILD],
    ['reviewer', REVIEWER],
    ['general', BUILD],
  ]);
  config: Json[] = [];
  readonly calls: string[] = [];
  /** `modeOn`: the PATCH set the mode "per change" where the record did not name it (#375). */
  readonly patches: { sessionID: string; body: UpdateSessionBody; modeOn: boolean }[] = [];
  readonly failing = new Set<string>();
  failStatus = 500;
  connected = true;
  /** Events come a macrotask after the PATCH, as over the event stream (M2 interleavings). */
  asyncEvents = false;
  /** A PATCH of these sessions waits until its gate opens. */
  readonly gates = new Map<string, Promise<void>>();
  constructor(private readonly store: () => SessionStore) {}

  session(sessionID: string): Promise<Json | undefined> {
    this.calls.push(`GET ${sessionID}`);
    const record = this.sessions.get(sessionID);
    if (!record) return Promise.reject(new OpenCodeError(404, 'SessionNotFoundError', 'gone', {}));
    return Promise.resolve(structuredClone({ id: sessionID, ...record }) as Json);
  }

  async updateSession(sessionID: string, body: UpdateSessionBody): Promise<void> {
    this.calls.push(`PATCH ${sessionID}`);
    await this.gates.get(sessionID);
    if (this.failing.has(sessionID)) {
      throw new OpenCodeError(this.failStatus, 'InvalidRequestError', 'no', {});
    }
    const record = this.sessions.get(sessionID) ?? {};
    const modeOn =
      body.metadata !== undefined && isPerChange(body.metadata) && !isPerChange(record.metadata);
    this.patches.push({ sessionID, body: structuredClone(body), modeOn });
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
    const deliver = () => {
      for (const event of events) this.store().applyEvent(event);
    };
    if (this.asyncEvents) setTimeout(deliver, 0);
    else deliver();
  }

  /** Messages `GET /api/session/{id}/message/{messageID}` answers, by message ID. */
  readonly messages = new Map<string, Json>();
  /** Extra fields of an agent entry (`mode`, `hidden`). */
  readonly entries = new Map<string, Json>();

  agentList(): Json[] {
    return [...this.agents].map(([id, permissions]) => ({
      id,
      permissions,
      ...this.entries.get(id),
    }));
  }
}

/**
 * The PATCHes in order: with rules, with rules that set the mode "per change" too (#375), and those
 * without rules (a mode).
 */
const kinds = (opencode: FakeOpenCode) =>
  opencode.patches.map(({ sessionID, body, modeOn }) =>
    body.permissions === undefined
      ? `mode ${sessionID}`
      : modeOn
        ? `rules+mode ${sessionID}`
        : `rules ${sessionID}`,
  );

describe('review mode "per change" (gate on)', () => {
  let store: SessionStore;
  let opencode: FakeOpenCode;
  let writer: MetadataWriter;
  let modes: ReviewModes;
  let rules: PerChangeRules;
  let lines: string[];
  let rejected: { requestID: string; message: string }[];
  let rejectOutcomes: AutoOutcome[];
  let failures: { ids: readonly string[]; reason: RulesFailure }[];
  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    info: (message: string) => lines.push(`info ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };

  /** Adds a session to OpenCode and to the store's snapshot list. */
  const sessions: Json[] = [];
  const add = (id: string, record: Record_ = {}) => {
    opencode.sessions.set(id, structuredClone(record));
    sessions.push({
      id,
      time: { created: 1, updated: 1 },
      location: { directory: '/work' },
      ...record,
    });
  };
  const snapshot = (permissions: Json[] = []) =>
    store.applySnapshot({
      sessions: structuredClone(sessions),
      active: {},
      permissions,
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  /** A child OpenCode creates: it copies the parent's metadata and rules (P4, OS-1). */
  const spawn = (childID: string, parentID: string, agent: string) => {
    const parent = opencode.sessions.get(parentID) ?? {};
    const record: Record_ = {
      agent,
      parentID,
      ...(parent.metadata ? { metadata: structuredClone(parent.metadata) } : {}),
      ...(parent.permissions ? { permissions: structuredClone(parent.permissions) } : {}),
    };
    opencode.sessions.set(childID, record);
    store.applyEvent(
      ev('session.created', {
        sessionID: childID,
        location: { directory: '/work' },
        ...record,
      }),
    );
  };
  const ask = (
    id: string,
    sessionID: string,
    resources: string[],
    action = 'edit',
    messageID = `msg_${id}`,
  ) =>
    store.applyEvent(
      ev('permission.asked', {
        id,
        sessionID,
        action,
        resources,
        save: ['*'],
        source: { type: 'tool', messageID, id: `call_${id}` },
      }),
    );
  /** One window; `leftoverMs`: how long a leftover waits for its later pass (R2; 0: the next tick). */
  const start = (retryMs = 60_000, leftoverMs = 0, extra: Partial<PerChangeDeps> = {}) => {
    writer = new MetadataWriter(() => (opencode.connected ? opencode : undefined));
    rules = new PerChangeRules({
      store,
      client: () =>
        opencode.connected
          ? {
              agents: () => Promise.resolve(opencode.agentList()),
              config: () => Promise.resolve(structuredClone(opencode.config)),
              message: (_sessionID: string, messageID: string) =>
                Promise.resolve(opencode.messages.get(messageID)),
            }
          : undefined,
      writer,
      broker: {
        rejectByRule: (requestID, message) => {
          rejected.push({ requestID, message });
          return Promise.resolve(rejectOutcomes.shift() ?? 'approved');
        },
      },
      holds: (id) => modes.perChange(id),
      wanted: (id) => modes.wantedMode(id),
      retryMs,
      leftoverMs,
      rootFolder: () => '/work',
      log,
      catalogWaitMs: 20,
      recheckMs: 5,
      ...extra,
    });
    rules.onDidFail((ids, reason) => failures.push({ ids, reason }));
    modes = new ReviewModes({
      store,
      writer,
      log,
      defaultMode: () => 'perTask',
      rules,
      retryMs,
    });
  };

  beforeEach(() => {
    PER_CHANGE.enabled = true;
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    opencode = new FakeOpenCode(() => store);
    lines = [];
    rejected = [];
    rejectOutcomes = [];
    failures = [];
    sessions.length = 0;
  });

  afterEach(() => {
    rules.dispose();
    modes.dispose();
    PER_CHANGE.enabled = false;
  });

  describe('enter and leave (AC-2, AC-3)', () => {
    it('writes the rules, the marker and the mode in one PATCH (#375); leaving writes the mode, then restores the rules exactly', async () => {
      const own = [rule('shell', 'rm *', 'deny'), rule('edit', 'secret/*', 'deny')];
      add('ses_a', { agent: 'build', permissions: own, metadata: { other: 'kept' } });
      snapshot();
      start();
      // The snapshot has the session with the default mode: nothing to write.
      await flush();
      expect(opencode.patches).toEqual([]);

      expect(await modes.set('ses_a', 'perChange')).toEqual({ ok: true });
      expect(kinds(opencode)).toEqual(['rules+mode ses_a']);
      const ours = editRulesFor([...BUILD, ...own]);
      const record = opencode.sessions.get('ses_a');
      expect(record?.permissions).toEqual([...own, ...ours]);
      expect(record?.metadata).toEqual({
        other: 'kept',
        [MARKER_KEY]: { agent: 'build', rules: ours },
        [MODES_KEY]: { review: 'perChange' },
      });
      expect(modes.perChange('ses_a')).toBe(true);
      // The picker shows "per task" until #360 offers "per change".
      expect(modes.mode('ses_a')).toBe('perTask');

      opencode.patches.length = 0;
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      expect(kinds(opencode)).toEqual(['mode ses_a', 'rules ses_a']);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(own);
      expect(opencode.sessions.get('ses_a')?.metadata).toEqual({
        other: 'kept',
        [MODES_KEY]: { review: 'perTask' },
      });
      expect(store.session('ses_a')?.permissions).toEqual(own);
      // Logs name IDs and counts, never a rule or a path.
      expect(lines.join('\n')).not.toMatch(/secret|cfg\/|rm \*/);
    });

    it('a session without rules gets `[]` back (OpenCode treats it as none; a list cannot be unset, P3)', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      await modes.set('ses_a', 'none');
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([]);
    });

    it('0, 1, 30 and 1,000 own rules come back the same', async () => {
      for (const n of [0, 1, 30, 1000]) {
        const id = `ses_${String(n)}`;
        const own = Array.from({ length: n }, (_, i) => rule('shell', `c${String(i)} *`, 'deny'));
        add(id, { agent: 'build', permissions: own });
      }
      snapshot();
      start();
      for (const n of [0, 1, 30, 1000]) {
        const id = `ses_${String(n)}`;
        expect(await modes.set(id, 'perChange')).toEqual({ ok: true });
        expect(opencode.sessions.get(id)?.permissions).toHaveLength(n + editRulesFor(BUILD).length);
        expect(await modes.set(id, 'perTask')).toEqual({ ok: true });
        expect(opencode.sessions.get(id)?.permissions).toHaveLength(n);
      }
    });

    it('B1, F6: a rule another client appended after ours: ours are cut out and go after it again (its allow asks, no doubling); leaving gives back the list with its rule', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      const foreign = rule('edit', 'x', 'allow');
      for (let round = 0; round < 3; round++) {
        const record = opencode.sessions.get('ses_a');
        await opencode.updateSession('ses_a', {
          permissions: [...((record?.permissions ?? []) as Rule[]), foreign],
        });
        await flush();
      }
      // Its `allow` is not copied (N1): `edit * ask` covers it.
      const again = editRulesFor(BUILD);
      const list = [foreign, foreign, foreign, ...again];
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(list);
      expect(editEffect([...BUILD, ...list], 'x')).toBe('ask');
      expect(editEffect([...BUILD, ...list], 'cfg/a')).toBe('deny');
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toEqual({
        agent: 'build',
        rules: again,
      });
      opencode.patches.length = 0;
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      await flush();
      expect(kinds(opencode)).toEqual(['mode ses_a', 'rules ses_a']);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([foreign, foreign, foreign]);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toBeUndefined();
      expect(failures).toEqual([]);
    });

    it("B1: after another client's rule, a switch to an agent that denies edits keeps them denied, and the race check rejects", async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      const record = opencode.sessions.get('ses_a');
      await opencode.updateSession('ses_a', {
        permissions: [...((record?.permissions ?? []) as Rule[]), rule('shell', 'x', 'ask')],
      });
      await flush();
      opencode.sessions.get('ses_a')!.agent = 'reviewer';
      store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent: 'reviewer' }));
      await flush();
      const list = opencode.sessions.get('ses_a')?.permissions as Rule[];
      expect(editEffect([...REVIEWER, ...list], 'a.ts')).toBe('deny');
      // A request asked before the rules landed is rejected.
      ask('req_1', 'ses_a', ['a.ts']);
      await flush();
      expect(rejected).toEqual([{ requestID: 'req_1', message: AGENT_DENIED }]);
    });

    it('F6, N1: our rules changed by another client: ours go after them without copying its non-deny edit rules; leaving cuts ours out, keeps a marker without rules, says so, and the session stays held and checked', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      // Another client rewrites our block (its first rule narrowed) and keeps the marker.
      const record = opencode.sessions.get('ses_a');
      const changed = ((record?.permissions ?? []) as Rule[]).map((each, i) =>
        i === 0 ? rule('edit', 'src/*', 'ask') : each,
      );
      await opencode.updateSession('ses_a', { permissions: changed });
      await flush();
      const written = opencode.sessions.get('ses_a')?.permissions as Rule[];
      // Ours went after it again; the copy source left out its edit rules that do not deny (they
      // may be an altered old copy of ours), also at the syncs after (`changed` stays, B1).
      const again = editRulesFor([...BUILD, rule('edit', 'cfg/*', 'deny')]);
      expect(written).toEqual([...changed, ...again]);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toEqual({
        agent: 'build',
        rules: again,
        changed: true,
      });
      expect(editEffect([...BUILD, ...written], 'cfg/a')).toBe('deny');
      expect(editEffect([...BUILD, ...written], 'free')).toBe('ask');
      // A switch to an agent that denies edits: the altered copy's `edit * ask` is not copied after
      // the deny; the race check rejects.
      opencode.sessions.get('ses_a')!.agent = 'reviewer';
      store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent: 'reviewer' }));
      await flush();
      const switched = opencode.sessions.get('ses_a')?.permissions as Rule[];
      expect(switched).toEqual([
        ...changed,
        ...editRulesFor([...REVIEWER, rule('edit', 'cfg/*', 'deny')]),
      ]);
      expect(editEffect([...REVIEWER, ...switched], 'free')).toBe('deny');
      ask('req_1', 'ses_a', ['free']);
      await flush();
      expect(rejected).toEqual([{ requestID: 'req_1', message: AGENT_DENIED }]);
      // Leaving cuts out ours; altered copies of ours may stay (`edit src/* ask`), so a marker
      // without rules stays with `changed` (N1, R9), the user is told, and the session stays held
      // and checked.
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(changed);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toEqual({
        agent: 'reviewer',
        rules: [],
        changed: true,
      });
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'changed' }]);
      ask('req_2', 'ses_a', ['free']);
      await flush();
      expect(rules.held(store.permission('req_2')!)).toBe(true);
      expect(rejected.map((each) => each.requestID)).toEqual(['req_1', 'req_2']);
      // In again: still nothing copied from the list; denied again under reviewer.
      expect(await modes.set('ses_a', 'perChange')).toEqual({ ok: true });
      const back = opencode.sessions.get('ses_a')?.permissions as Rule[];
      expect(back).toEqual([
        ...changed,
        ...editRulesFor([...REVIEWER, rule('edit', 'cfg/*', 'deny')]),
      ]);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toMatchObject({
        changed: true,
      });
    });

    it('N1: a marker another client dropped: a new window copies nothing of the old block, and an agent that denies edits stays denied', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      const old = opencode.sessions.get('ses_a')?.permissions as Rule[];
      // Another client writes the metadata without our key; then a new window (no memory).
      await opencode.updateSession('ses_a', {
        metadata: { ...PER_CHANGE_MODE } as unknown as NonNullable<UpdateSessionBody['metadata']>,
      });
      rules.dispose();
      modes.dispose();
      opencode.sessions.get('ses_a')!.agent = 'reviewer';
      store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent: 'reviewer' }));
      start();
      await flush();
      const list = opencode.sessions.get('ses_a')?.permissions as Rule[];
      // The old block counts as the session's own: only its deny is copied (N1).
      expect(list).toEqual([...old, ...editRulesFor([...REVIEWER, rule('edit', 'cfg/*', 'deny')])]);
      expect(editEffect([...REVIEWER, ...list], 'free')).toBe('deny');
      ask('req_1', 'ses_a', ['free']);
      await flush();
      expect(rejected).toEqual([{ requestID: 'req_1', message: AGENT_DENIED }]);
      // R1: a switch away cuts out only the new block. The old one, with its `edit * ask`, would
      // turn the agent's deny into an ask (an automatic allow under unattended mode or a grant):
      // a marker without rules stays, the user is told, and a new request is held and rejected.
      failures.length = 0;
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(old);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toEqual({
        agent: 'reviewer',
        rules: [],
        changed: true,
      });
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'changed' }]);
      ask('req_2', 'ses_a', ['free']);
      // Held, and nothing allows it before its check (which rejects it).
      expect(rules.held(store.permission('req_2')!)).toBe(true);
      expect(rules.allowable(store.permission('req_2')!)).toBe(false);
      await flush();
      expect(rejected).toEqual([
        { requestID: 'req_1', message: AGENT_DENIED },
        { requestID: 'req_2', message: AGENT_DENIED },
      ]);
    });

    it('R8, R1, R3: without the marker and the mode, the window that wrote ours cuts them out by itself; a list left with `edit * ask` keeps a marker without rules, which goes once no `edit … ask` is left', async () => {
      // The session's own `edit * ask`: a second copy of ours cannot be told from it (over-hold).
      const own = [rule('edit', '*', 'ask'), rule('edit', 'secret/*', 'deny')];
      add('ses_a', { agent: 'build', permissions: own });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      failures.length = 0;
      // Another client writes the metadata without our key and without the mode; this window
      // remembers its rules (m4) and removes them on its next pass, with no switch (R8).
      await opencode.updateSession('ses_a', { metadata: {} });
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(own);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toEqual({
        agent: 'build',
        rules: [],
        changed: true,
      });
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'changed' }]);
      ask('req_1', 'ses_a', ['free']);
      expect(rules.held(store.permission('req_1')!)).toBe(true);
      // A new window keeps it while the list can let an edit through: no write.
      rules.dispose();
      modes.dispose();
      opencode.patches.length = 0;
      start();
      await flush();
      expect(opencode.patches).toEqual([]);
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toBeDefined();
      // Another client leaves only a deny and a rule of another action: a new window drops the
      // marker, nothing else; the next request is not held, and nothing is reported.
      const left = [rule('edit', 'secret/*', 'deny'), rule('shell', '*', 'allow')];
      await opencode.updateSession('ses_a', { permissions: left });
      rules.dispose();
      modes.dispose();
      failures.length = 0;
      start();
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(left);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toBeUndefined();
      expect(failures).toEqual([]);
      ask('req_2', 'ses_a', ['free']);
      expect(rules.held(store.permission('req_2')!)).toBe(false);
    });

    it('R3, R9, R11: a residue of ours not found is kept while the list holds an `edit … ask` (with `changed` also one matching only without case), and goes once it holds 0 such rules, only allows (never ours), or only denies of 1,000', async () => {
      for (const [list, kept] of [
        [[rule('edit', 'notes/*', 'ask')], true],
        [[rule('E*', 'x', 'ask')], true],
        [[rule('shell', '*', 'allow'), rule('edit', 'p'.repeat(4000), 'ask')], true],
        [[rule('edit', '*', 'allow')], false],
        [[rule('E*', 'x', 'allow')], false],
        [[], false],
        [Array.from({ length: 1000 }, (_, i) => rule('edit', `d${String(i)}/*`, 'deny')), false],
      ] as const) {
        sessions.length = 0;
        opencode.sessions.clear();
        add('ses_a', {
          agent: 'build',
          permissions: [...list],
          metadata: withMarker(
            {},
            { agent: 'reviewer', rules: editRulesFor(REVIEWER), changed: true },
          ),
        });
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        snapshot();
        rules?.dispose();
        modes?.dispose();
        failures.length = 0;
        start();
        await flush();
        expect(opencode.sessions.get('ses_a')?.permissions).toEqual(list);
        expect(markerOf(opencode.sessions.get('ses_a')?.metadata) !== undefined).toBe(kept);
        expect(failures).toEqual(kept ? [{ ids: ['ses_a'], reason: 'changed' }] : []);
        ask('req_1', 'ses_a', ['free']);
        expect(rules.held(store.permission('req_1')!)).toBe(kept);
      }
    });

    it('F6: a list changed while this window could not write: leaving leaves it, marks it `changed` and says so; it stays held', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      opencode.connected = false;
      const changed = [rule('edit', 'notes/*', 'ask')];
      await opencode.updateSession('ses_a', { permissions: changed });
      await flush();
      opencode.connected = true;
      opencode.patches.length = 0;
      failures.length = 0;
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      await flush();
      // The mode, then the marker with `changed` (no rules written).
      expect(kinds(opencode)).toEqual(['mode ses_a', 'mode ses_a']);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(changed);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toMatchObject({
        changed: true,
      });
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'changed' }]);
      ask('req_1', 'ses_a', ['free']);
      expect(rules.held(store.permission('req_1')!)).toBe(true);
    });

    it('a failed rule write (offline, 4xx) leaves the mode as it was and says so', async () => {
      add('ses_a', { agent: 'build' });
      add('ses_b', { agent: 'build' });
      snapshot();
      start();
      opencode.failing.add('ses_a');
      opencode.failStatus = 400;
      const outcome = await modes.set('ses_a', 'perChange');
      expect(outcome.ok).toBe(false);
      expect(kinds(opencode)).toEqual([]);
      expect(isPerChange(opencode.sessions.get('ses_a')?.metadata)).toBe(false);
      expect(modes.perChange('ses_a')).toBe(false);

      opencode.connected = false;
      const offline = await modes.set('ses_b', 'perChange');
      expect(offline).toMatchObject({ ok: false, failed: 1 });
      expect(isPerChange(opencode.sessions.get('ses_b')?.metadata)).toBe(false);
      // Said at warning level with the session ID and the error type only.
      expect(
        lines.filter((line) => line.startsWith('warn Writing the review rules and mode')),
      ).toEqual([
        'warn Writing the review rules and mode of session ses_a failed: InvalidRequestError',
        'warn Writing the review rules and mode of session ses_b failed: Error',
      ]);
    });

    it('an agent that is not listed, or rules that cannot be read, are not written', async () => {
      add('ses_a', { agent: 'ghost' });
      add('ses_b', {
        agent: 'build',
        permissions: [{ action: 'edit', resource: '*', effect: 'maybe' }],
      });
      snapshot();
      start();
      expect((await modes.set('ses_a', 'perChange')).ok).toBe(false);
      expect((await modes.set('ses_b', 'perChange')).ok).toBe(false);
      expect(opencode.patches).toEqual([]);
    });

    it('a session without an agent gets the rules of the config default agent if OpenCode runs it, else of build (m5)', async () => {
      add('ses_a');
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toMatchObject({
        agent: 'build',
      });
      await modes.set('ses_a', 'perTask');
      opencode.config = [{ type: 'document', info: { default_agent: 'reviewer' } }];
      rules.dispose();
      modes.dispose();
      start();
      await modes.set('ses_a', 'perChange');
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toMatchObject({
        agent: 'reviewer',
        rules: editRulesFor(REVIEWER),
      });
      // One OpenCode does not run (m5): a subagent, a hidden agent, an unknown one: build.
      opencode.agents.set('sub', REVIEWER);
      opencode.entries.set('sub', { mode: 'subagent' });
      opencode.agents.set('hid', REVIEWER);
      opencode.entries.set('hid', { mode: 'primary', hidden: true });
      for (const named of ['sub', 'hid', 'nope']) {
        await modes.set('ses_a', 'perTask');
        opencode.config = [{ type: 'document', info: { default_agent: named } }];
        rules.dispose();
        modes.dispose();
        start();
        await modes.set('ses_a', 'perChange');
        expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toMatchObject({
          agent: 'build',
        });
      }
    });
  });

  describe('agents and children (F5)', () => {
    it('an agent switch rewrites the rules for the new agent', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      opencode.patches.length = 0;
      opencode.sessions.get('ses_a')!.agent = 'reviewer';
      store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent: 'reviewer' }));
      await flush();
      expect(kinds(opencode)).toEqual(['rules ses_a']);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(editRulesFor(REVIEWER));
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toMatchObject({
        agent: 'reviewer',
      });
    });

    it('a child of another agent gets its own rules in place of the copied ones; one of the same agent needs no write', async () => {
      add('ses_p', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_p', 'perChange');
      opencode.patches.length = 0;
      spawn('ses_same', 'ses_p', 'build');
      spawn('ses_rev', 'ses_p', 'reviewer');
      await flush();
      expect(kinds(opencode)).toEqual(['rules ses_rev']);
      expect(opencode.sessions.get('ses_rev')?.permissions).toEqual(editRulesFor(REVIEWER));
      expect(opencode.sessions.get('ses_same')?.permissions).toEqual(editRulesFor(BUILD));
    });

    it('a switch writes 0, 1, 5 and 50 children: each rule list with its mode in one PATCH, parents first (M1, #375)', async () => {
      for (const n of [0, 1, 5, 50]) {
        sessions.length = 0;
        opencode.sessions.clear();
        add(`ses_p${String(n)}`, { agent: 'build' });
        for (let i = 0; i < n; i++)
          add(`ses_${String(n)}_${String(i)}`, {
            agent: i % 2 ? 'reviewer' : 'general',
            parentID: `ses_p${String(n)}`,
          });
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        snapshot();
        rules?.dispose();
        modes?.dispose();
        start();
        opencode.patches.length = 0;
        expect(await modes.set(`ses_p${String(n)}`, 'perChange')).toEqual({ ok: true });
        const order = kinds(opencode);
        // One PATCH per session: no session has the mode without its rules (a child created
        // meanwhile copies rules, never a mode without them), and none the rules' marker without
        // the mode (another window would take it for a leftover, #375).
        expect(order).toEqual([
          `rules+mode ses_p${String(n)}`,
          ...Array.from({ length: n }, (_, i) => `rules+mode ses_${String(n)}_${String(i)}`),
        ]);
        for (let i = 0; i < n; i++) {
          const id = `ses_${String(n)}_${String(i)}`;
          expect(isPerChange(opencode.sessions.get(id)?.metadata)).toBe(true);
          expect(opencode.sessions.get(id)?.permissions).toEqual(
            editRulesFor(i % 2 ? REVIEWER : BUILD),
          );
        }
      }
    });

    it('depth 1, 2 and 10: every level written before the one below it', async () => {
      add('ses_d0', { agent: 'build' });
      for (let depth = 1; depth <= 10; depth++) {
        add(`ses_d${String(depth)}`, {
          agent: depth % 2 ? 'reviewer' : 'build',
          parentID: `ses_d${String(depth - 1)}`,
        });
      }
      snapshot();
      start();
      expect(await modes.set('ses_d0', 'perChange')).toEqual({ ok: true });
      const order = kinds(opencode).filter((k) => k.startsWith('rules'));
      expect(order).toEqual(Array.from({ length: 11 }, (_, d) => `rules+mode ses_d${String(d)}`));
    });

    it('1,000 descendants: each written once, the switch over 100 sessions logged with IDs and counts', async () => {
      add('ses_root', { agent: 'build' });
      for (let i = 0; i < 1000; i++)
        add(`ses_x${String(i)}`, {
          agent: 'reviewer',
          parentID: i < 10 ? 'ses_root' : `ses_x${String(i % 10)}`,
        });
      snapshot();
      start();
      expect(await modes.set('ses_root', 'perChange')).toEqual({ ok: true });
      // One PATCH each, rules and mode together (#375).
      expect(kinds(opencode)).toHaveLength(1001);
      expect(kinds(opencode).every((k) => k.startsWith('rules+mode '))).toBe(true);
      expect(lines.some((line) => line.includes('writes 1001 sessions'))).toBe(true);
      // Leaving restores all of them.
      expect(await modes.set('ses_root', 'none')).toEqual({ ok: true });
      for (let i = 0; i < 1000; i += 97) {
        expect(opencode.sessions.get(`ses_x${String(i)}`)?.permissions).toEqual([]);
      }
    });
  });

  describe('the race (F5): held requests checked against their agent', () => {
    it("a child's edit its agent denies is rejected with the message; one it allows stays held", async () => {
      add('ses_p', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_p', 'perChange');
      // The child's rules are not written yet: it asks under the copied `edit * ask`.
      opencode.failing.add('ses_rev');
      spawn('ses_rev', 'ses_p', 'reviewer');
      spawn('ses_gen', 'ses_p', 'general');
      ask('req_denied', 'ses_rev', ['src/a.ts']);
      ask('req_allowed', 'ses_gen', ['src/a.ts']);
      ask('req_cfg', 'ses_gen', ['cfg/x']);
      await flush();
      expect(rejected).toEqual([
        { requestID: 'req_denied', message: AGENT_DENIED },
        { requestID: 'req_cfg', message: AGENT_DENIED },
      ]);
      expect(rules.held(store.permission('req_allowed')!)).toBe(true);
    });

    it('a request of a session not in "per change" is neither held nor checked', async () => {
      add('ses_a', { agent: 'reviewer' });
      snapshot();
      start();
      ask('req_1', 'ses_a', ['src/a.ts']);
      await flush();
      expect(rules.held(store.permission('req_1')!)).toBe(false);
      expect(rejected).toEqual([]);
    });
  });

  describe('a mode set elsewhere, a resync, two windows', () => {
    it('a session that has the mode from elsewhere gets its rules; a second window writes nothing once they match', async () => {
      add('ses_a', { agent: 'build', metadata: PER_CHANGE_MODE });
      snapshot();
      start();
      await flush();
      expect(kinds(opencode)).toEqual(['rules ses_a']);
      // A second window on the same OpenCode.
      const second = new SessionStore({ debug: () => undefined, warn: () => undefined });
      second.applySnapshot({
        sessions: [
          {
            id: 'ses_a',
            time: { created: 1, updated: 1 },
            location: { directory: '/work' },
            ...opencode.sessions.get('ses_a'),
          },
        ],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      const other = new PerChangeRules({
        store: second,
        client: () => ({
          agents: () => Promise.resolve(opencode.agentList()),
          config: () => Promise.resolve([]),
        }),
        writer: new MetadataWriter(() => opencode),
        broker: { rejectByRule: () => Promise.resolve('settled') },
        holds: (id) => isPerChange(second.session(id)?.metadata),
        rootFolder: () => '/work',
        log,
      });
      await flush();
      other.dispose();
      expect(kinds(opencode)).toEqual(['rules ses_a']);
    });

    it('a resync writes only what differs', async () => {
      add('ses_a', { agent: 'build', metadata: PER_CHANGE_MODE });
      add('ses_b', { agent: 'build' });
      snapshot();
      start();
      await flush();
      opencode.patches.length = 0;
      sessions.length = 0;
      for (const [id, record] of opencode.sessions)
        sessions.push({
          id,
          time: { created: 1, updated: 1 },
          location: { directory: '/work' },
          ...record,
        });
      snapshot();
      await flush();
      expect(opencode.patches).toEqual([]);
    });

    it('rules this window cannot write are reported once per session with the reason, and Retry writes them', async () => {
      add('ses_a', { agent: 'build', metadata: PER_CHANGE_MODE });
      opencode.failing.add('ses_a');
      snapshot();
      start();
      await flush();
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'unset' }]);
      store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title: 'T' }));
      await flush();
      expect(failures).toHaveLength(1);
      opencode.failing.delete('ses_a');
      rules.retry(['ses_a']);
      await flush();
      expect(kinds(opencode)).toEqual(['rules ses_a']);
    });

    it('agent.updated and config.updated check every session again, at most once per interval', async () => {
      add('ses_a', { agent: 'build', metadata: PER_CHANGE_MODE });
      snapshot();
      start();
      await flush();
      opencode.patches.length = 0;
      opencode.agents.set('build', [...BUILD, rule('edit', 'new/*', 'deny')]);
      store.applyEvent(ev('config.updated', {}));
      store.applyEvent(ev('agent.updated', {}));
      store.applyEvent(ev('agent.updated', {}));
      await new Promise((resolve) => setTimeout(resolve, 30));
      await flush();
      expect(kinds(opencode)).toEqual(['rules ses_a']);
      expect(opencode.sessions.get('ses_a')?.permissions).toContainEqual(
        rule('edit', 'new/*', 'deny'),
      );
    });

    it('an agent list read before the catalog loaded (it lacks the config rules): after the wait, the config denies are added; agent.updated reads it again (M4)', async () => {
      opencode.config = [
        { type: 'document', info: { permissions: [rule('edit', 'cfg2/*', 'deny')] } },
      ];
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      // The catalog did not load in time: written anyway, with the config's deny added (no failure).
      expect(await modes.set('ses_a', 'perChange')).toEqual({ ok: true });
      const strict = editRulesFor([...BUILD, rule('edit', 'cfg2/*', 'deny')]);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(strict);
      expect(failures).toEqual([]);
      // Loaded now: the entry holds the config's rule; the same rules, nothing written again.
      opencode.agents.set('build', [...BUILD, rule('edit', 'cfg2/*', 'deny')]);
      opencode.patches.length = 0;
      store.applyEvent(ev('agent.updated', {}));
      await new Promise((resolve) => setTimeout(resolve, 30));
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(strict);
      expect(kinds(opencode)).toEqual([]);
    });
  });

  describe('leaving, toggling, checks that fail, two windows (B2, M1–M3, M6)', () => {
    /** Makes every PATCH with rules fail while `on` is true (the mode PATCHes still go). */
    const failRuleWrites = () => {
      const state = { on: true };
      const original = opencode.updateSession.bind(opencode);
      opencode.updateSession = (sessionID: string, body: UpdateSessionBody) =>
        state.on && body.permissions !== undefined
          ? Promise.reject(new OpenCodeError(500, 'InvalidRequestError', 'no', {}))
          : original(sessionID, body);
      return state;
    };

    it('B2: a removal that failed is reported as `left`; the session stays held and checked until Retry removes the rules', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      const failing = failRuleWrites();
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      await flush();
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'left' }]);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toBeDefined();
      // Not in "per change" any more, but our rules are there: held, and checked against its agent.
      opencode.sessions.get('ses_a')!.agent = 'reviewer';
      store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent: 'reviewer' }));
      ask('req_1', 'ses_a', ['a.ts']);
      await flush();
      expect(rules.held(store.permission('req_1')!)).toBe(true);
      expect(rejected).toEqual([{ requestID: 'req_1', message: AGENT_DENIED }]);
      // Retry removes them; the session is not held any more.
      failing.on = false;
      rules.retry(['ses_a']);
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([]);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toBeUndefined();
      ask('req_2', 'ses_a', ['a.ts']);
      expect(rules.held(store.permission('req_2')!)).toBe(false);
    });

    it('B2: a removal that failed offline goes again after a resync', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      const failing = failRuleWrites();
      await modes.set('ses_a', 'none');
      await flush();
      failing.on = false;
      sessions.length = 0;
      for (const [id, record] of opencode.sessions)
        sessions.push({
          id,
          time: { created: 1, updated: 1 },
          location: { directory: '/work' },
          ...record,
        });
      snapshot();
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([]);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toBeUndefined();
    });

    for (const asyncEvents of [false, true]) {
      it(`M2: a switch away while the rules are on their way, and back while they are removed, ends as the last switch says (events ${asyncEvents ? 'later' : 'at once'})`, async () => {
        opencode.asyncEvents = asyncEvents;
        add('ses_a', { agent: 'build' });
        snapshot();
        start();
        // In, then away before the rules PATCH is through.
        let open = () => undefined as void;
        opencode.gates.set('ses_a', new Promise<void>((resolve) => (open = resolve)));
        const entering = modes.set('ses_a', 'perChange');
        await flush();
        const leaving = modes.set('ses_a', 'perTask');
        await flush();
        opencode.gates.delete('ses_a');
        open();
        await Promise.all([entering, leaving]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        await flush();
        expect(opencode.sessions.get('ses_a')?.permissions ?? []).toEqual([]);
        expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toBeUndefined();
        expect(modes.perChange('ses_a')).toBe(false);
        // In again; away; back before the removal is through.
        await modes.set('ses_a', 'perChange');
        opencode.gates.set('ses_a', new Promise<void>((resolve) => (open = resolve)));
        const away = modes.set('ses_a', 'perTask');
        await flush();
        const back = modes.set('ses_a', 'perChange');
        await flush();
        opencode.gates.delete('ses_a');
        open();
        await Promise.all([away, back]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        await flush();
        expect(modes.perChange('ses_a')).toBe(true);
        expect(opencode.sessions.get('ses_a')?.permissions).toEqual(editRulesFor(BUILD));
        expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toEqual({
          agent: 'build',
          rules: editRulesFor(BUILD),
        });
      });
    }

    it('M1: a new child of a parent in "per change" gets its rules with its mode, never the mode first, and is held meanwhile', async () => {
      add('ses_p', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_p', 'perChange');
      opencode.patches.length = 0;
      let open = () => undefined as void;
      opencode.gates.set('ses_c', new Promise<void>((resolve) => (open = resolve)));
      // A client that copies neither the mode nor the rules.
      opencode.sessions.set('ses_c', { agent: 'reviewer', parentID: 'ses_p' });
      store.applyEvent(
        ev('session.created', {
          sessionID: 'ses_c',
          location: { directory: '/work' },
          agent: 'reviewer',
          parentID: 'ses_p',
        }),
      );
      ask('req_1', 'ses_c', ['a.ts']);
      expect(rules.held(store.permission('req_1')!)).toBe(true);
      opencode.gates.delete('ses_c');
      open();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await flush();
      expect(kinds(opencode)).toEqual(['rules+mode ses_c']);
      expect(opencode.sessions.get('ses_c')?.permissions).toEqual(editRulesFor(REVIEWER));
    });

    it('M3: a held request is not allowable until its deny check passed; a failed check is tried again on agent.updated', async () => {
      add('ses_a', { agent: 'build' });
      add('ses_r', { agent: 'reviewer' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      await modes.set('ses_r', 'perChange');
      ask('req_ok', 'ses_a', ['src/a.ts']);
      expect(rules.allowable(store.permission('req_ok')!)).toBe(false);
      await flush();
      expect(rules.allowable(store.permission('req_ok')!)).toBe(true);
      // The reject does not go (offline): still held, never allowable.
      rejectOutcomes.push('offline');
      ask('req_denied', 'ses_r', ['src/a.ts']);
      await flush();
      expect(rejected).toEqual([{ requestID: 'req_denied', message: AGENT_DENIED }]);
      expect(rules.held(store.permission('req_denied')!)).toBe(true);
      expect(rules.allowable(store.permission('req_denied')!)).toBe(false);
      expect(
        lines.some((line) => line.startsWith('warn Checking held edit request req_denied')),
      ).toBe(true);
      store.applyEvent(ev('agent.updated', {}));
      await flush();
      expect(rejected).toHaveLength(2);
      // A request that is not held is always allowable.
      ask('req_shell', 'ses_a', ['ls'], 'bash');
      expect(rules.allowable(store.permission('req_shell')!)).toBe(true);
    });

    it('M6: another window that keeps writing other rules is overwritten twice, then left with one warning; rules at least as strict are left at once', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      const theirs = [rule('edit', '*', 'ask'), rule('edit', 'x/*', 'ask')];
      const writeTheirs = async () => {
        const record = opencode.sessions.get('ses_a')!;
        await opencode.updateSession('ses_a', {
          permissions: theirs,
          metadata: withMarker(record.metadata, { agent: 'build', rules: theirs }) as NonNullable<
            UpdateSessionBody['metadata']
          >,
        });
        await flush();
      };
      opencode.patches.length = 0;
      for (let i = 0; i < 4; i++) await writeTheirs();
      const ours = opencode.patches.filter(
        ({ body }) =>
          body.permissions !== undefined &&
          JSON.stringify(body.permissions) !== JSON.stringify(theirs),
      );
      expect(ours).toHaveLength(2);
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'contested' }]);
      ask('req_1', 'ses_a', ['a.ts']);
      expect(rules.held(store.permission('req_1')!)).toBe(true);
      // Retry takes it up again.
      rules.retry(['ses_a']);
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(editRulesFor(BUILD));
      // Stricter rules of another window (ours plus a deny) are left alone.
      const stricter = [...editRulesFor(BUILD), rule('edit', 'y/*', 'deny')];
      opencode.patches.length = 0;
      const record = opencode.sessions.get('ses_a')!;
      await opencode.updateSession('ses_a', {
        permissions: stricter,
        metadata: withMarker(record.metadata, { agent: 'build', rules: stricter }) as NonNullable<
          UpdateSessionBody['metadata']
        >,
      });
      await flush();
      expect(opencode.patches).toHaveLength(1);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(stricter);
    });

    it('R6: another window that keeps writing rules for another agent of the session counts as a fight; agent switches with another window writing first do not (N10)', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      // A window that resolves `reviewer` for the session (its catalog differs).
      const writeFor = async (agent: string, list: Rule[]) => {
        const record = opencode.sessions.get('ses_a')!;
        await opencode.updateSession('ses_a', {
          permissions: list,
          metadata: withMarker(record.metadata, { agent, rules: list }) as NonNullable<
            UpdateSessionBody['metadata']
          >,
        });
        await flush();
      };
      opencode.patches.length = 0;
      for (let i = 0; i < 4; i++) await writeFor('reviewer', editRulesFor(REVIEWER));
      const ours = opencode.patches.filter(
        ({ body }) => JSON.stringify(body.permissions) === JSON.stringify(editRulesFor(BUILD)),
      );
      expect(ours).toHaveLength(2);
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'contested' }]);

      // Three agent switches within a minute, another window (another version) writing first for
      // the new agent each time: this window's last write was for the old agent, so none counts.
      rules.retry(['ses_a']);
      await flush();
      failures.length = 0;
      const theirs = [rule('edit', '*', 'ask'), rule('edit', 'x/*', 'ask')];
      for (const agent of ['reviewer', 'build', 'reviewer']) {
        opencode.sessions.get('ses_a')!.agent = agent;
        await writeFor(agent, theirs);
        store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent }));
        await flush();
      }
      expect(failures).toEqual([]);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(editRulesFor(REVIEWER));
    });

    it("R4: a child created during a parent's switch that fails stops waiting for its rules and never gets the mode", async () => {
      add('ses_p', { agent: 'build' });
      snapshot();
      start(5);
      let open = () => undefined as void;
      opencode.gates.set(
        'ses_p',
        new Promise<void>((resolve) => {
          open = resolve;
        }),
      );
      opencode.failing.add('ses_p');
      const switching = modes.set('ses_p', 'perChange');
      await flush();
      // Created while the parent's rules are on their way; its own rules fail for now.
      opencode.failing.add('ses_c');
      spawn('ses_c', 'ses_p', 'reviewer');
      await flush();
      expect(modes.perChange('ses_c')).toBe(true);
      open();
      expect((await switching).ok).toBe(false);
      // Online again: no rules and no mode follow for the child.
      opencode.failing.delete('ses_c');
      await new Promise((resolve) => setTimeout(resolve, 60));
      await flush();
      const child = opencode.sessions.get('ses_c');
      expect(isPerChange(child?.metadata)).toBe(false);
      expect(markerOf(child?.metadata)).toBeUndefined();
      expect(child?.permissions).toBeUndefined();
      expect(modes.perChange('ses_c')).toBe(false);
      expect(kinds(opencode).filter((each) => each.endsWith('ses_c'))).toEqual([]);
    });
  });

  describe('round 2: catalog trust, leftovers, children, the step agent, checks that cannot pass (N2–N8)', () => {
    /** Makes every PATCH with rules fail while `on` is true (the mode PATCHes still go). */
    const failRuleWrites = () => {
      const state = { on: true };
      const original = opencode.updateSession.bind(opencode);
      opencode.updateSession = (sessionID: string, body: UpdateSessionBody) =>
        state.on && body.permissions !== undefined
          ? Promise.reject(new OpenCodeError(500, 'InvalidRequestError', 'no', {}))
          : original(sessionID, body);
      return state;
    };

    it('N2: catalogAgrees needs the rules a document gives an agent in its entry', () => {
      const doc = (permissions: Rule[]): Json => ({
        type: 'document',
        info: { agents: { build: { permissions } } },
      });
      const secret = rule('edit', 'secret/*', 'deny');
      expect(catalogAgrees([{ id: 'build', permissions: BUILD }], [doc([secret])])).toBe(false);
      expect(
        catalogAgrees([{ id: 'build', permissions: [...BUILD, secret] }], [doc([secret])]),
      ).toBe(true);
      expect(catalogAgrees([{ id: 'build', permissions: BUILD }], [doc([])])).toBe(true);
    });

    it('N2: a deny check in flight when agent.updated comes goes again on the new catalog', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      store.applyEvent(ev('config.updated', {}));
      // The check reads the old list; the catalog loads while it runs.
      ask('req_1', 'ses_a', ['src/a.ts']);
      opencode.agents.set('build', [...BUILD, rule('edit', 'src/*', 'deny')]);
      store.applyEvent(ev('agent.updated', {}));
      await flush(10);
      expect(rejected).toEqual([{ requestID: 'req_1', message: AGENT_DENIED }]);
    });

    it('N4: our rules left in a session not in "per change" (a removal before a reload failed) are removed by a new window', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      const failing = failRuleWrites();
      await modes.set('ses_a', 'perTask');
      await flush();
      failing.on = false;
      // A reload: a new window, nothing in memory.
      rules.dispose();
      modes.dispose();
      failures.length = 0;
      start();
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([]);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toBeUndefined();
      expect(failures).toEqual([]);
    });

    it('N4: a marker without rules (`changed`) over a list that may hold an altered copy of ours that asks (R3, R9) is reported once by a new window; the session stays held', async () => {
      add('ses_a', {
        agent: 'build',
        // An altered copy of ours (its action's case changed): counts only with `changed`.
        permissions: [rule('Edit', '*', 'ask')],
        metadata: { [MARKER_KEY]: { agent: 'build', rules: [], changed: true } },
      });
      snapshot();
      start();
      await flush();
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'changed' }]);
      expect(kinds(opencode)).toEqual([]);
      ask('req_1', 'ses_a', ['a.ts']);
      expect(rules.held(store.permission('req_1')!)).toBe(true);
    });

    it('N5: a new child whose rules cannot be written gets no mode, stays held, and gets rules with its mode once they can be', async () => {
      add('ses_p', { agent: 'build' });
      snapshot();
      start(5);
      await modes.set('ses_p', 'perChange');
      opencode.patches.length = 0;
      opencode.failing.add('ses_c');
      opencode.sessions.set('ses_c', { agent: 'reviewer', parentID: 'ses_p' });
      store.applyEvent(
        ev('session.created', {
          sessionID: 'ses_c',
          location: { directory: '/work' },
          agent: 'reviewer',
          parentID: 'ses_p',
        }),
      );
      ask('req_1', 'ses_c', ['a.ts']);
      await new Promise((resolve) => setTimeout(resolve, 40));
      await flush();
      expect(rules.held(store.permission('req_1')!)).toBe(true);
      expect(modes.perChange('ses_c')).toBe(true);
      expect(opencode.sessions.get('ses_c')?.metadata).toBeUndefined();
      // Said once at warning level, with the session ID and the error type only (R5).
      expect(
        lines.filter((line) =>
          line.startsWith('warn Writing the review rules of subagent session ses_c failed'),
        ),
      ).toHaveLength(1);
      opencode.failing.delete('ses_c');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await flush();
      expect(kinds(opencode).filter((k) => k.endsWith('ses_c'))).toEqual(['rules+mode ses_c']);
    });

    it('N5: a failed rule write keeps being tried after the first five tries', async () => {
      add('ses_a', { agent: 'build', metadata: PER_CHANGE_MODE });
      opencode.failing.add('ses_a');
      snapshot();
      start(1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const tries = opencode.calls.filter((call) => call === 'PATCH ses_a').length;
      expect(tries).toBeGreaterThan(6);
      opencode.failing.delete('ses_a');
      await new Promise((resolve) => setTimeout(resolve, 300));
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(editRulesFor(BUILD));
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'unset' }]);
    });

    it('N6: the step agent comes from its message, loaded when the store does not keep it; without it the strictest of the session, our rules and the parent counts', async () => {
      add('ses_p', { agent: 'reviewer' });
      add('ses_c', { agent: 'general', parentID: 'ses_p' });
      snapshot();
      start();
      await modes.set('ses_p', 'perChange');
      // Loaded: the step ran under `general`, which allows the edit.
      opencode.messages.set('msg_ok', { id: 'msg_ok', type: 'assistant', agent: 'general' });
      ask('req_ok', 'ses_c', ['src/a.ts'], 'edit', 'msg_ok');
      // Not loadable: the parent's `reviewer` denies it.
      ask('req_unknown', 'ses_c', ['src/a.ts'], 'edit', 'msg_gone');
      // Loaded: the step ran under `reviewer` although the session now runs `general` (P5).
      opencode.messages.set('msg_old', { id: 'msg_old', type: 'assistant', agent: 'reviewer' });
      ask('req_old', 'ses_c', ['src/a.ts'], 'edit', 'msg_old');
      await flush(10);
      expect(rejected.map((each) => each.requestID).sort()).toEqual(['req_old', 'req_unknown']);
      expect(rules.allowable(store.permission('req_ok')!)).toBe(true);
    });

    it('N8: a check that cannot pass (the agent is not listed) says so: only Reject', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      opencode.agents.delete('build');
      store.applyEvent(ev('agent.updated', {}));
      ask('req_1', 'ses_a', ['src/a.ts']);
      await flush(10);
      expect(rules.allowable(store.permission('req_1')!)).toBe(false);
      expect(rules.checkFailing(store.permission('req_1')!)).toBe(true);
    });
  });

  describe('leftovers without the marker, a lost `changed`, two windows, children (R8, R9, R2, R5, R6)', () => {
    /** Another client writes the session's metadata without our keys (marker and modes, R8). */
    const dropKeys = (id: string) => opencode.updateSession(id, { metadata: {} });
    const selectAgent = (id: string, agent: string) => {
      opencode.sessions.get(id)!.agent = agent;
      store.applyEvent(ev('session.agent.selected', { sessionID: id, agent }));
    };

    it('R8: both keys dropped in "per change", then a switch to an agent that denies edits: a new edit request is held and rejected in the same window, in a fresh one, and for a child created after the drop', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      // Leftovers wait for their later pass: what holds the session meanwhile is its list.
      start(60_000, 60_000);
      await modes.set('ses_a', 'perChange');
      await dropKeys('ses_a');
      await flush();
      selectAgent('ses_a', 'reviewer');
      await flush();
      // Our block is still there: without a hold, its `edit * ask` turns the deny into an ask.
      const list = opencode.sessions.get('ses_a')?.permissions as Rule[];
      expect(list).toEqual(editRulesFor(BUILD));
      expect(editEffect([...REVIEWER, ...list], 'free')).toBe('ask');
      ask('req_1', 'ses_a', ['free']);
      expect(rules.held(store.permission('req_1')!)).toBe(true);
      expect(rules.allowable(store.permission('req_1')!)).toBe(false);
      // A child created after the drop copies the rules (and no key), with an agent that denies.
      spawn('ses_c', 'ses_a', 'reviewer');
      ask('req_c', 'ses_c', ['free']);
      expect(rules.held(store.permission('req_c')!)).toBe(true);
      await flush();
      expect(rejected).toEqual([
        { requestID: 'req_1', message: AGENT_DENIED },
        { requestID: 'req_c', message: AGENT_DENIED },
      ]);
      // A fresh window, nothing in memory: held and rejected the same way.
      rules.dispose();
      modes.dispose();
      start(60_000, 60_000);
      ask('req_2', 'ses_a', ['free']);
      ask('req_c2', 'ses_c', ['zz9.txt']);
      expect(rules.held(store.permission('req_2')!)).toBe(true);
      expect(rules.held(store.permission('req_c2')!)).toBe(true);
      await flush();
      // The requests still pending are checked again by the fresh window, and rejected again.
      expect(new Set(rejected.map((each) => each.requestID))).toEqual(
        new Set(['req_1', 'req_c', 'req_2', 'req_c2']),
      );
      expect(opencode.patches.filter(({ body }) => body.permissions !== undefined)).toHaveLength(1);
      // On its later pass a window without memory leaves a marker without rules in both, so every
      // window holds them, and says so once.
      rules.dispose();
      modes.dispose();
      failures.length = 0;
      start(60_000, 0);
      await flush();
      for (const id of ['ses_a', 'ses_c']) {
        expect(opencode.sessions.get(id)?.permissions).toEqual(editRulesFor(BUILD));
        expect(markerOf(opencode.sessions.get(id)?.metadata)).toEqual({
          agent: 'reviewer',
          rules: [],
          changed: true,
        });
      }
      expect(failures.every((each) => each.reason === 'changed')).toBe(true);
      expect(failures.flatMap((each) => each.ids).sort()).toEqual(['ses_a', 'ses_c']);
      // Logs: IDs and counts only.
      expect(lines.join('\n')).not.toMatch(/free|zz9|cfg\//);
    });

    it('R8: the window that wrote them cuts ours out on its later pass (0, 1, 30 and 1,000 own rules and a 4,000-character pattern come back the same); a window without memory leaves a marker without rules', async () => {
      const long = rule('shell', 'x'.repeat(4000), 'deny');
      const owns = [0, 1, 30, 1000].map((n) => [
        ...Array.from({ length: n }, (_, i) => rule('shell', `c${String(i)} *`, 'deny')),
        ...(n === 1000 ? [long] : []),
      ]);
      for (const [i, own] of owns.entries())
        add(`ses_${String(i)}`, { agent: 'build', permissions: own });
      snapshot();
      start();
      for (const i of owns.keys()) {
        const id = `ses_${String(i)}`;
        expect(await modes.set(id, 'perChange')).toEqual({ ok: true });
        await dropKeys(id);
      }
      await flush();
      for (const [i, own] of owns.entries()) {
        const id = `ses_${String(i)}`;
        expect(opencode.sessions.get(id)?.permissions).toEqual(own);
        expect(opencode.sessions.get(id)?.metadata).toEqual({});
        ask(`req_${String(i)}`, id, ['free']);
        expect(rules.held(store.permission(`req_${String(i)}`)!)).toBe(false);
      }
      expect(failures).toEqual([]);
      // The same, read by a fresh window: our block cannot be told from the session's own rules,
      // so it stays, held, with a marker without rules.
      for (const [i, own] of owns.entries()) {
        await opencode.updateSession(`ses_${String(i)}`, {
          permissions: [...own, ...editRulesFor(BUILD)],
        });
      }
      rules.dispose();
      modes.dispose();
      start();
      await flush();
      for (const [i, own] of owns.entries()) {
        const id = `ses_${String(i)}`;
        expect(opencode.sessions.get(id)?.permissions).toEqual([...own, ...editRulesFor(BUILD)]);
        expect(markerOf(opencode.sessions.get(id)?.metadata)).toEqual({
          agent: 'build',
          rules: [],
          changed: true,
        });
      }
    });

    it("R9: ours changed by another client (the action's case of each ask), then the marker lost with the mode kept: this window keeps `changed`, and a switch away leaves a marker without rules; so does a removal after both keys are lost", async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      // No `edit … ask` is left: only `changed` tells the altered copy from the session's own rules.
      const head = rule('Edit', 'notes/*', 'ask');
      const altered = editRulesFor(BUILD).map((each) => (each.effect === 'ask' ? head : each));
      const alter = async () => {
        const record = opencode.sessions.get('ses_a');
        await opencode.updateSession('ses_a', {
          permissions: ((record?.permissions ?? []) as Rule[]).map((each) =>
            each.effect === 'ask' ? head : each,
          ),
        });
        await flush();
      };
      await alter();
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toMatchObject({ changed: true });
      // The marker goes, the mode stays: the next write brings `changed` back from memory.
      await opencode.updateSession('ses_a', {
        metadata: { ...PER_CHANGE_MODE } as unknown as NonNullable<UpdateSessionBody['metadata']>,
      });
      await flush();
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toMatchObject({ changed: true });
      selectAgent('ses_a', 'reviewer');
      await flush();
      failures.length = 0;
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      await flush();
      const left = opencode.sessions.get('ses_a')?.permissions as Rule[];
      expect(left).toEqual(altered);
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toEqual({
        agent: 'reviewer',
        rules: [],
        changed: true,
      });
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'changed' }]);
      // Under a case-insensitive reading the altered copy would ask where the agent denies.
      expect(editEffect([...REVIEWER, ...left], 'notes/a', { ignoreCase: true })).toBe('ask');
      ask('req_1', 'ses_a', ['notes/a']);
      expect(rules.held(store.permission('req_1')!)).toBe(true);
      await flush();
      expect(rejected).toEqual([{ requestID: 'req_1', message: AGENT_DENIED }]);

      // Both keys lost after the alteration: the window that wrote ours cuts them out and keeps a
      // marker without rules for the altered copy.
      await opencode.updateSession('ses_a', { permissions: [], metadata: {} });
      selectAgent('ses_a', 'build');
      expect(await modes.set('ses_a', 'perChange')).toEqual({ ok: true });
      await alter();
      await dropKeys('ses_a');
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(altered);
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toEqual({
        agent: 'build',
        rules: [],
        changed: true,
      });
    });

    it("R8: ours changed by another client (the action's case of each ask), a switch away (a marker without rules), then both keys lost: the session stays held and its deny is kept in the same window and a fresh one; a window without memory leaves a marker without rules again", async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start(60_000, 60_000);
      await modes.set('ses_a', 'perChange');
      const head = rule('Edit', 'notes/*', 'ask');
      const altered = editRulesFor(BUILD).map((each) => (each.effect === 'ask' ? head : each));
      await opencode.updateSession('ses_a', { permissions: altered });
      await flush();
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toMatchObject({ changed: true });
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      await flush();
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toEqual({
        agent: 'build',
        rules: [],
        changed: true,
      });
      // Both keys lost: only an `Edit … ask` is left, which `changed` alone told from the
      // session's own rules.
      await dropKeys('ses_a');
      await flush();
      selectAgent('ses_a', 'reviewer');
      await flush();
      const left = opencode.sessions.get('ses_a')?.permissions as Rule[];
      expect(left).toEqual(altered);
      expect(keepsResidue(left, false)).toBe(false);
      expect(editEffect([...REVIEWER, ...left], 'notes/a', { ignoreCase: true })).toBe('ask');
      ask('req_1', 'ses_a', ['notes/a']);
      expect(rules.held(store.permission('req_1')!)).toBe(true);
      expect(rules.allowable(store.permission('req_1')!)).toBe(false);
      await flush();
      expect(rejected).toEqual([{ requestID: 'req_1', message: AGENT_DENIED }]);
      // A fresh window, nothing in memory: held and rejected the same way.
      rules.dispose();
      modes.dispose();
      start(60_000, 60_000);
      ask('req_2', 'ses_a', ['notes/b']);
      expect(rules.held(store.permission('req_2')!)).toBe(true);
      await flush();
      expect(new Set(rejected.map((each) => each.requestID))).toEqual(new Set(['req_1', 'req_2']));
      // On its pass a window without memory writes the marker without rules again.
      rules.dispose();
      modes.dispose();
      failures.length = 0;
      start(60_000, 0);
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(altered);
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toEqual({
        agent: 'reviewer',
        rules: [],
        changed: true,
      });
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'changed' }]);
      expect(lines.join('\n')).not.toMatch(/notes/);
    });

    it('R2, #375: two windows and a slow server: while window A switches a tree of 0, 1, 5, 50 and 1,000 children to "per change", no record carries the marker without the mode, so window B (a grace of 0) removes nothing and holds what A wrote; a real leftover goes on a later pass', async () => {
      for (const n of [0, 1, 5, 50, 1000]) {
        sessions.length = 0;
        opencode.sessions.clear();
        opencode.patches.length = 0;
        opencode.calls.length = 0;
        const root = `ses_p${String(n)}`;
        const ids = [root, ...Array.from({ length: n }, (_, i) => `ses_${String(n)}_${String(i)}`)];
        add(root, { agent: 'build' });
        for (const id of ids.slice(1)) add(id, { agent: 'reviewer', parentID: root });
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        snapshot();
        rules?.dispose();
        modes?.dispose();
        start();
        // Each record as it is after each PATCH: never the marker without the mode, never the mode
        // without our `edit * ask`.
        const torn: string[] = [];
        const original = opencode.updateSession.bind(opencode);
        opencode.updateSession = async (sessionID: string, body: UpdateSessionBody) => {
          await original(sessionID, body);
          const record = opencode.sessions.get(sessionID);
          const metadata = record?.metadata;
          const asks = ((record?.permissions ?? []) as Rule[]).some(
            (each) => each.action === 'edit' && each.resource === '*' && each.effect === 'ask',
          );
          if (markerOf(metadata) !== undefined && !isPerChange(metadata)) torn.push(sessionID);
          if (isPerChange(metadata) && !asks) torn.push(sessionID);
        };
        // A slow server: the PATCH of one target in the middle of the tree waits, far longer than
        // window B's grace.
        const middle = ids[Math.ceil(n / 2)]!;
        let open = () => undefined as void;
        opencode.gates.set(middle, new Promise<void>((resolve) => (open = resolve)));
        const switching = modes.set(root, 'perChange');
        await waitUntil(() => opencode.calls.includes(`PATCH ${middle}`));
        const written = ids.filter((id) => isPerChange(opencode.sessions.get(id)?.metadata));
        expect(written.length).toBeLessThan(ids.length);
        // Window B on the same OpenCode and store, its grace 0: it passes at once and again.
        const other = new PerChangeRules({
          store,
          client: () => ({
            agents: () => Promise.resolve(opencode.agentList()),
            config: () => Promise.resolve([]),
          }),
          writer: new MetadataWriter(() => opencode),
          broker: { rejectByRule: () => Promise.resolve('settled') },
          holds: (id) => isPerChange(store.session(id)?.metadata),
          rootFolder: () => '/work',
          log,
          leftoverMs: 0,
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        await flush(10);
        expect(torn).toEqual([]);
        // B wrote nothing: what A wrote is at least as strict as its own (M6), nothing is left over.
        expect(kinds(opencode)).toEqual(written.map((id) => `rules+mode ${id}`));
        for (const [i, id] of written.entries()) {
          ask(`req_${String(n)}_${String(i)}`, id, ['a.ts']);
          expect(other.held(store.permission(`req_${String(n)}_${String(i)}`)!)).toBe(true);
        }
        opencode.gates.delete(middle);
        open();
        expect(await switching).toEqual({ ok: true });
        await new Promise((resolve) => setTimeout(resolve, 30));
        await flush(10);
        other.dispose();
        opencode.updateSession = original;
        expect(torn).toEqual([]);
        expect(kinds(opencode).sort()).toEqual(ids.map((id) => `rules+mode ${id}`).sort());
        for (const id of ids) {
          expect(isPerChange(opencode.sessions.get(id)?.metadata)).toBe(true);
          expect(markerOf(opencode.sessions.get(id)?.metadata)).toBeDefined();
          expect(opencode.sessions.get(id)?.permissions).toEqual(
            editRulesFor(id === root ? BUILD : REVIEWER),
          );
        }
        // Another client switches the tree away without knowing the marker (B2): window C removes
        // the rules on its later pass, not on first sight.
        for (const id of ids) {
          const record = opencode.sessions.get(id)!;
          await opencode.updateSession(id, {
            metadata: {
              ...(record.metadata as object),
              [MODES_KEY]: { review: 'perTask' },
            } as unknown as NonNullable<UpdateSessionBody['metadata']>,
          });
        }
        rules.dispose();
        modes.dispose();
        start(60_000, 100);
        await flush();
        for (const id of ids) expect(markerOf(opencode.sessions.get(id)?.metadata)).toBeDefined();
        await waitUntil(() =>
          ids.every((id) => markerOf(opencode.sessions.get(id)?.metadata) === undefined),
        );
        for (const id of ids) {
          expect(markerOf(opencode.sessions.get(id)?.metadata)).toBeUndefined();
          expect(opencode.sessions.get(id)?.permissions).toEqual([]);
        }
      }
    }, 60_000);

    it('#375: a sync during a switch writes no rules where the record lacks the mode; the switch writes them, for the agent the session has by then, with the mode', async () => {
      add('ses_p', { agent: 'build' });
      add('ses_c', { agent: 'build', parentID: 'ses_p' });
      snapshot();
      start();
      let open = () => undefined as void;
      opencode.gates.set('ses_p', new Promise<void>((resolve) => (open = resolve)));
      const switching = modes.set('ses_p', 'perChange');
      await waitUntil(() => opencode.calls.includes('PATCH ses_p'));
      // The child, not written yet, gets another agent, and the catalog changes: both sync it.
      opencode.sessions.get('ses_c')!.agent = 'reviewer';
      store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_c', agent: 'reviewer' }));
      store.applyEvent(ev('agent.updated', {}));
      await new Promise((resolve) => setTimeout(resolve, 30));
      await flush();
      expect(kinds(opencode)).toEqual([]);
      opencode.gates.delete('ses_p');
      open();
      expect(await switching).toEqual({ ok: true });
      await flush();
      expect(kinds(opencode)).toEqual(['rules+mode ses_p', 'rules+mode ses_c']);
      expect(opencode.sessions.get('ses_c')?.permissions).toEqual(editRulesFor(REVIEWER));
      expect(markerOf(opencode.sessions.get('ses_c')?.metadata)?.agent).toBe('reviewer');
    });

    it('#375: a switch over rules that are right already writes the mode with the list as read, so a removal by another window that crosses it lands whole or not at all: never "per change" without its rules', async () => {
      const ours = editRulesFor(BUILD);
      for (const removalLast of [true, false]) {
        sessions.length = 0;
        opencode.sessions.clear();
        opencode.patches.length = 0;
        opencode.calls.length = 0;
        // Our rules and marker, left by an earlier switch, with the mode "per task".
        add('ses_a', {
          agent: 'build',
          permissions: ours,
          metadata: withMarker(
            { [MODES_KEY]: { review: 'perTask' } },
            { agent: 'build', rules: ours },
          ),
        });
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        snapshot();
        rules?.dispose();
        modes?.dispose();
        // Window A waits long before it removes a leftover itself.
        start(60_000, 60_000);
        await flush();
        let open = () => undefined as void;
        opencode.gates.set('ses_a', new Promise<void>((resolve) => (open = resolve)));
        const other = () =>
          new PerChangeRules({
            store,
            client: () => ({
              agents: () => Promise.resolve(opencode.agentList()),
              config: () => Promise.resolve([]),
            }),
            writer: new MetadataWriter(() => opencode),
            broker: { rejectByRule: () => Promise.resolve('settled') },
            holds: (id) => isPerChange(store.session(id)?.metadata),
            rootFolder: () => '/work',
            log,
            leftoverMs: 0,
          });
        let windowB: PerChangeRules;
        let switching: Promise<unknown>;
        if (removalLast) {
          // B reads the leftover and its removal waits; A reads, writes, and lands first.
          windowB = other();
          await waitUntil(() => opencode.calls.includes('PATCH ses_a'));
          opencode.gates.delete('ses_a');
          switching = modes.set('ses_a', 'perChange');
          await switching;
          expect(kinds(opencode)).toEqual(['rules+mode ses_a']);
          expect(opencode.patches[0]?.body.permissions).toEqual(ours);
          open();
        } else {
          // A reads and its write waits; B reads, removes, and lands first.
          switching = modes.set('ses_a', 'perChange');
          await waitUntil(() => opencode.calls.includes('PATCH ses_a'));
          opencode.gates.delete('ses_a');
          windowB = other();
          await waitUntil(() => opencode.patches.length === 1);
          expect(opencode.sessions.get('ses_a')?.permissions).toEqual([]);
          open();
          await switching;
        }
        await waitUntil(() => opencode.patches.length === 2);
        await flush();
        windowB.dispose();
        const record = opencode.sessions.get('ses_a');
        if (removalLast) {
          // Undone whole: not in "per change", and so shown.
          expect(record?.permissions).toEqual([]);
          expect(markerOf(record?.metadata)).toBeUndefined();
          expect(isPerChange(record?.metadata)).toBe(false);
          expect(modes.perChange('ses_a')).toBe(false);
        } else {
          // Written whole, as A read it: "per change" with its rules.
          expect(record?.permissions).toEqual(ours);
          expect(markerOf(record?.metadata)).toEqual({ agent: 'build', rules: ours });
          expect(isPerChange(record?.metadata)).toBe(true);
        }
      }
    });

    it('#375 (review M1): a removal of ours without the marker (R8) that crosses another window’s switch to "per change" lands whole or not at all, in both orders: after every PATCH a session that names the mode holds our `edit * ask`', async () => {
      const ASK_ALL = rule('edit', '*', 'ask');
      for (const removalLast of [true, false]) {
        sessions.length = 0;
        opencode.sessions.clear();
        opencode.patches.length = 0;
        opencode.calls.length = 0;
        add('ses_a', { agent: 'build' });
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        snapshot();
        rules?.dispose();
        modes?.dispose();
        // Window B writes the rules (it remembers them), then another client drops both keys.
        start(60_000, 0);
        expect(await modes.set('ses_a', 'perChange')).toEqual({ ok: true });
        // After every PATCH from here on: the mode means our `edit * ask` is in the list.
        const torn: string[] = [];
        const original = opencode.updateSession.bind(opencode);
        opencode.updateSession = async (sessionID: string, body: UpdateSessionBody) => {
          await original(sessionID, body);
          const record = opencode.sessions.get(sessionID);
          const list = (record?.permissions ?? []) as Rule[];
          const asks = list.some(
            (each) =>
              each.action === ASK_ALL.action &&
              each.resource === ASK_ALL.resource &&
              each.effect === ASK_ALL.effect,
          );
          if (isPerChange(record?.metadata) && !asks) torn.push(JSON.stringify(record));
        };
        const patchCount = () => opencode.calls.filter((call) => call === 'PATCH ses_a').length;
        await dropKeys('ses_a');
        // B's removal on its pass (grace 0): its read is done, its write waits.
        let openB = () => undefined as void;
        opencode.gates.set('ses_a', new Promise<void>((resolve) => (openB = resolve)));
        const dropped = patchCount();
        await waitUntil(() => patchCount() > dropped);
        opencode.gates.delete('ses_a');
        // Window A, without memory, switches the session to "per change"; its write may wait too.
        let openA = () => undefined as void;
        const holdA = removalLast
          ? Promise.resolve()
          : new Promise<void>((resolve) => (openA = resolve));
        let waitingA = false;
        const client = {
          session: (id: string) => opencode.session(id),
          updateSession: async (id: string, body: UpdateSessionBody) => {
            waitingA = true;
            await holdA;
            return opencode.updateSession(id, body);
          },
        };
        const writerA = new MetadataWriter(() => client);
        const boxA: { modes?: ReviewModes } = {};
        const rulesA = new PerChangeRules({
          store,
          client: () => ({
            agents: () => Promise.resolve(opencode.agentList()),
            config: () => Promise.resolve([]),
          }),
          writer: writerA,
          broker: { rejectByRule: () => Promise.resolve('settled') },
          holds: (id) => boxA.modes?.perChange(id) === true,
          wanted: (id) => boxA.modes?.wantedMode(id),
          rootFolder: () => '/work',
          log,
          leftoverMs: 60_000,
          catalogWaitMs: 20,
        });
        const modesA = new ReviewModes({
          store,
          writer: writerA,
          log,
          defaultMode: () => 'perTask',
          rules: rulesA,
        });
        boxA.modes = modesA;
        const switching = modesA.set('ses_a', 'perChange');
        if (removalLast) {
          // A reads, writes and lands; then B's write lands over it.
          expect(await switching).toEqual({ ok: true });
          const before = opencode.patches.length;
          openB();
          await waitUntil(() => opencode.patches.length > before);
        } else {
          // A has read and waits; B's write lands; then A's.
          await waitUntil(() => waitingA);
          const before = opencode.patches.length;
          openB();
          await waitUntil(() => opencode.patches.length > before);
          openA();
          expect(await switching).toEqual({ ok: true });
        }
        await flush();
        rulesA.dispose();
        modesA.dispose();
        opencode.updateSession = original;
        expect(torn).toEqual([]);
        const record = opencode.sessions.get('ses_a');
        if (removalLast) {
          // Undone whole: neither the mode nor the marker nor our rules, and shown so.
          expect(isPerChange(record?.metadata)).toBe(false);
          expect(markerOf(record?.metadata)).toBeUndefined();
          expect(record?.permissions).toEqual([]);
          expect(modes.perChange('ses_a')).toBe(false);
        } else {
          // Written whole as A read it: "per change", its marker, and its rules after B's block
          // (A took that block, read without its marker, for the session's own, R1).
          const marker = markerOf(record?.metadata);
          expect(isPerChange(record?.metadata)).toBe(true);
          expect(marker?.rules[0]).toEqual(ASK_ALL);
          expect(record?.permissions).toEqual([...editRulesFor(BUILD), ...(marker?.rules ?? [])]);
        }
      }
    });

    it('#375: a removal never takes our rules from a record that names "per change" again: another window switched it back between this window’s switch away and its removal', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      expect(await modes.set('ses_a', 'perChange')).toEqual({ ok: true });
      // This window's switch away: its mode lands, then another window switches the session back
      // (its rules are right, so only the mode changes) before this window's removal reads it.
      const original = opencode.updateSession.bind(opencode);
      opencode.updateSession = async (sessionID: string, body: UpdateSessionBody) => {
        await original(sessionID, body);
        const metadata = opencode.sessions.get(sessionID)?.metadata;
        if (body.permissions === undefined && !isPerChange(metadata)) {
          await original(sessionID, {
            metadata: {
              ...(metadata as object),
              [MODES_KEY]: { review: 'perChange' },
            } as unknown as NonNullable<UpdateSessionBody['metadata']>,
          });
        }
      };
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      opencode.updateSession = original;
      await flush();
      const record = opencode.sessions.get('ses_a');
      expect(isPerChange(record?.metadata)).toBe(true);
      expect(record?.permissions).toEqual(editRulesFor(BUILD));
      expect(markerOf(record?.metadata)).toBeDefined();
    });

    it('#375: the grace of a leftover counts on a monotonic clock: the wall clock set 5 minutes ahead never makes one due early, nor 5 minutes back late', async () => {
      const ours = editRulesFor(BUILD);
      // The wall clock (`now`) and the monotonic one (`clock`), both set by hand; the passes run
      // every 20 ms of real time, each deciding by `clock`.
      let skew = 0;
      let mono = 0;
      const clocks = { now: () => Date.now() + skew, clock: () => mono };
      const passes = () => new Promise((resolve) => setTimeout(resolve, 80));
      add('ses_a', {
        agent: 'build',
        permissions: ours,
        metadata: withMarker({}, { agent: 'build', rules: ours }),
      });
      add('ses_b', { agent: 'build' });
      snapshot();
      start(60_000, 20, clocks);
      await flush();
      // A second leftover, seen 10 ms into the grace of the first: ours without marker and mode
      // (R8); this window has no memory of them, so its pass leaves a marker without rules there.
      mono = 10;
      await opencode.updateSession('ses_b', { permissions: ours });
      await flush();
      skew = 5 * 60_000;
      await passes();
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toBeDefined();
      expect(markerOf(opencode.sessions.get('ses_b')?.metadata)).toBeUndefined();
      // The first is due, the second (seen 15 ms ago) not yet.
      mono = 25;
      await waitUntil(() => markerOf(opencode.sessions.get('ses_a')?.metadata) === undefined);
      await passes();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([]);
      expect(markerOf(opencode.sessions.get('ses_b')?.metadata)).toBeUndefined();
      mono = 40;
      await waitUntil(() => markerOf(opencode.sessions.get('ses_b')?.metadata) !== undefined);
      expect(opencode.sessions.get('ses_b')?.permissions).toEqual(ours);
      // The wall clock set back 5 minutes: a leftover still goes after the grace, not 5 minutes on.
      rules.dispose();
      modes.dispose();
      await opencode.updateSession('ses_a', {
        permissions: ours,
        metadata: withMarker({}, { agent: 'build', rules: ours }) as NonNullable<
          UpdateSessionBody['metadata']
        >,
      });
      skew = 0;
      mono = 0;
      start(60_000, 20, clocks);
      await flush();
      skew = -5 * 60_000;
      mono = 25;
      await waitUntil(() => markerOf(opencode.sessions.get('ses_a')?.metadata) === undefined, 3000);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([]);
    });

    it('R2: a leftover whose marker changes before its pass is seen anew and removed only on a pass after that', async () => {
      add('ses_a', {
        agent: 'build',
        permissions: editRulesFor(BUILD),
        metadata: withMarker({}, { agent: 'build', rules: editRulesFor(BUILD) }),
      });
      snapshot();
      start(60_000, 200);
      await flush();
      // Another window writes other rules of ours (a switch on its way, mode not yet).
      const other = editRulesFor(REVIEWER);
      await opencode.updateSession('ses_a', {
        permissions: other,
        metadata: withMarker({}, { agent: 'reviewer', rules: other }) as NonNullable<
          UpdateSessionBody['metadata']
        >,
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(other);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([]);
      expect(markerOf(opencode.sessions.get('ses_a')?.metadata)).toBeUndefined();
    });

    it('R5: a child created while this window switches its parent away from "per change" has the rules and marker it copied removed after its mode, whether it copied the old mode or the new one', async () => {
      for (const copiesNewMode of [false, true]) {
        sessions.length = 0;
        opencode.sessions.clear();
        add('ses_p', { agent: 'build' });
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        snapshot();
        rules?.dispose();
        modes?.dispose();
        start();
        await modes.set('ses_p', 'perChange');
        let open = () => undefined as void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        const original = opencode.updateSession.bind(opencode);
        // Old mode copied: the parent's mode PATCH waits. New mode: its rules PATCH waits.
        opencode.updateSession = async (sessionID: string, body: UpdateSessionBody) => {
          const waits = copiesNewMode ? body.permissions !== undefined : true;
          if (sessionID === 'ses_p' && waits) await gate;
          return original(sessionID, body);
        };
        const away = modes.set('ses_p', 'perTask');
        await flush();
        spawn('ses_c', 'ses_p', 'reviewer');
        expect(markerOf(opencode.sessions.get('ses_c')?.metadata)).toBeDefined();
        expect(isPerChange(opencode.sessions.get('ses_c')?.metadata)).toBe(!copiesNewMode);
        await flush(10);
        open();
        expect(await away).toEqual({ ok: true });
        await flush(10);
        opencode.updateSession = original;
        const child = opencode.sessions.get('ses_c');
        expect(reviewOf(child?.metadata, 'none')).toBe('perTask');
        expect(markerOf(child?.metadata)).toBeUndefined();
        expect(child?.permissions).toEqual([]);
        ask('req_c', 'ses_c', ['a.ts']);
        expect(rules.held(store.permission('req_c')!)).toBe(false);
      }
    });

    it('R6: rules of another window left as at least as strict count as its last for the agent: its laxer rules for that agent are overwritten twice, then left with one warning', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      const writeFor = async (agent: string, list: Rule[]) => {
        const record = opencode.sessions.get('ses_a')!;
        await opencode.updateSession('ses_a', {
          permissions: list,
          metadata: withMarker(record.metadata, { agent, rules: list }) as NonNullable<
            UpdateSessionBody['metadata']
          >,
        });
        await flush();
      };
      // An agent switch, another window first with stricter rules for the new agent: left.
      const stricter = [...editRulesFor(REVIEWER), rule('edit', 'y/*', 'deny')];
      opencode.sessions.get('ses_a')!.agent = 'reviewer';
      await writeFor('reviewer', stricter);
      store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent: 'reviewer' }));
      await flush();
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(stricter);
      // Then it writes laxer rules for the same agent, again and again.
      opencode.patches.length = 0;
      const lax = [rule('edit', '*', 'ask'), rule('edit', 'x/*', 'ask')];
      for (let i = 0; i < 3; i++) await writeFor('reviewer', lax);
      const ours = opencode.patches.filter(
        ({ body }) => JSON.stringify(body.permissions) === JSON.stringify(editRulesFor(REVIEWER)),
      );
      expect(ours).toHaveLength(2);
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'contested' }]);
    });
  });

  describe('#379: a failed switch away gives back "per change" with its rules', () => {
    const EDIT_ASK = rule('edit', '*', 'ask');
    /**
     * Checks after every PATCH that lands: every session whose record names "per change" holds our
     * `edit * ask`. Returns the breaches, as `<session> after PATCH <session>`.
     */
    const watchInvariant = (): string[] => {
      const broken: string[] = [];
      const original = opencode.updateSession.bind(opencode);
      opencode.updateSession = async (sessionID: string, body: UpdateSessionBody) => {
        await original(sessionID, body);
        for (const [id, record] of opencode.sessions) {
          const list = (record.permissions ?? []) as Rule[];
          const asks = list.some(
            (each) =>
              each.action === EDIT_ASK.action &&
              each.resource === EDIT_ASK.resource &&
              each.effect === EDIT_ASK.effect,
          );
          if (namesPerChange(record.metadata) && !asks)
            broken.push(`${id} after PATCH ${sessionID}`);
        }
      };
      return broken;
    };
    /**
     * A parent in "per change" with a chain of `depth - 1` descendants below it, all with their
     * rules; then a switch away whose PATCH of the parent waits, and fails. Returns the session the
     * new children go under, the open of the gate and the switch.
     */
    const failingSwitchAway = async (depth: number) => {
      add('ses_p', { agent: 'build' });
      for (let d = 1; d < depth; d++) {
        add(`ses_e${String(d)}`, {
          agent: d % 2 ? 'reviewer' : 'build',
          parentID: d === 1 ? 'ses_p' : `ses_e${String(d - 1)}`,
        });
      }
      snapshot();
      start();
      expect(await modes.set('ses_p', 'perChange')).toEqual({ ok: true });
      let open = () => undefined as void;
      opencode.gates.set(
        'ses_p',
        new Promise<void>((resolve) => {
          open = resolve;
        }),
      );
      opencode.failing.add('ses_p');
      const away = modes.set('ses_p', 'perTask');
      await flush();
      return { under: depth === 1 ? 'ses_p' : `ses_e${String(depth - 1)}`, open, away };
    };
    const agentOf = (i: number) => (i % 2 ? 'reviewer' : 'general');
    const rulesOf = (i: number) => editRulesFor(i % 2 ? REVIEWER : BUILD);
    /** Waits until the child's switch away is done: its mode written, its copied rules removed. */
    const leftByTheSwitch = (id: string) => {
      const record = opencode.sessions.get(id);
      return (
        reviewOf(record?.metadata, 'none') === 'perTask' &&
        markerOf(record?.metadata) === undefined &&
        Array.isArray(record?.permissions) &&
        record.permissions.length === 0
      );
    };

    it('0, 1, 5 and 50 children whose own switch away went through: each gets "per change" back with the rules of its own agent in one PATCH, never the mode alone', async () => {
      for (const n of [0, 1, 5, 50]) {
        sessions.length = 0;
        opencode = new FakeOpenCode(() => store);
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        rules?.dispose();
        modes?.dispose();
        lines = [];
        const { under, open, away } = await failingSwitchAway(1);
        const broken = watchInvariant();
        const ids = Array.from({ length: n }, (_, i) => `ses_c${String(n)}_${String(i)}`);
        for (const [i, id] of ids.entries()) spawn(id, under, agentOf(i));
        await waitUntil(() => ids.every(leftByTheSwitch));
        opencode.patches.length = 0;
        open();
        const outcome = await away;
        expect(outcome.ok).toBe(false);
        await flush(10);
        expect(broken).toEqual([]);
        // The parent's switch failed: it keeps "per change" and its rules.
        expect(isPerChange(opencode.sessions.get('ses_p')?.metadata)).toBe(true);
        expect(opencode.sessions.get('ses_p')?.permissions).toEqual(editRulesFor(BUILD));
        // One PATCH per child, rules, marker and mode together.
        expect(kinds(opencode)).toEqual(ids.map((id) => `rules+mode ${id}`));
        for (const [i, id] of ids.entries()) {
          const record = opencode.sessions.get(id);
          expect(isPerChange(record?.metadata)).toBe(true);
          expect(record?.permissions).toEqual(rulesOf(i));
          expect(markerOf(record?.metadata)?.agent).toBe(agentOf(i));
          expect(modes.perChange(id)).toBe(true);
          ask(`req_${id}`, id, ['a.ts']);
          expect(rules.held(store.permission(`req_${id}`)!)).toBe(true);
        }
        // Logs name session IDs only.
        expect(lines.filter((line) => line.includes('a.ts'))).toEqual([]);
      }
    });

    it('depth 1, 2 and 10: a child created under a descendant of the failed switch gets its rules with the mode back', async () => {
      for (const depth of [1, 2, 10]) {
        sessions.length = 0;
        opencode = new FakeOpenCode(() => store);
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        rules?.dispose();
        modes?.dispose();
        const { under, open, away } = await failingSwitchAway(depth);
        const broken = watchInvariant();
        spawn('ses_c', under, 'reviewer');
        await waitUntil(() => leftByTheSwitch('ses_c'));
        open();
        expect((await away).ok).toBe(false);
        await flush(10);
        expect(broken).toEqual([]);
        expect(isPerChange(opencode.sessions.get('ses_c')?.metadata)).toBe(true);
        expect(opencode.sessions.get('ses_c')?.permissions).toEqual(editRulesFor(REVIEWER));
        // The descendants the switch never reached keep "per change" with their rules.
        for (let d = 1; d < depth; d++) {
          const record = opencode.sessions.get(`ses_e${String(d)}`);
          expect(isPerChange(record?.metadata)).toBe(true);
          expect(record?.permissions).toEqual(editRulesFor(d % 2 ? REVIEWER : BUILD));
        }
      }
    });

    it("a child whose own mode write is still on its way when the parent's fails: its rules and mode follow that write, and its removal of the copied rules leaves them", async () => {
      const { under, open, away } = await failingSwitchAway(1);
      const broken = watchInvariant();
      let openChild = () => undefined as void;
      opencode.gates.set(
        'ses_c',
        new Promise<void>((resolve) => {
          openChild = resolve;
        }),
      );
      spawn('ses_c', under, 'reviewer');
      await flush(10);
      open();
      await flush(10);
      // The parent's write failed; the give-back waits behind the child's own write, and the child
      // is held meanwhile (over-hold).
      expect(isPerChange(opencode.sessions.get('ses_c')?.metadata)).toBe(true);
      expect(modes.perChange('ses_c')).toBe(true);
      openChild();
      expect((await away).ok).toBe(false);
      await waitUntil(() => isPerChange(opencode.sessions.get('ses_c')?.metadata));
      await flush(10);
      expect(broken).toEqual([]);
      expect(opencode.sessions.get('ses_c')?.permissions).toEqual(editRulesFor(REVIEWER));
      expect(markerOf(opencode.sessions.get('ses_c')?.metadata)?.agent).toBe('reviewer');
      expect(kinds(opencode).filter((each) => each.endsWith('ses_c'))).toEqual([
        'mode ses_c',
        'rules+mode ses_c',
      ]);
    });

    it('a give-back write that fails leaves the child as the failed switch left it and says so, with no write of the mode alone and no retry', async () => {
      const { under, open, away } = await failingSwitchAway(1);
      const broken = watchInvariant();
      spawn('ses_c', under, 'reviewer');
      await waitUntil(() => leftByTheSwitch('ses_c'));
      opencode.failing.add('ses_c');
      opencode.patches.length = 0;
      open();
      expect((await away).ok).toBe(false);
      await flush(10);
      expect(lines).toContain(
        'warn Giving back the review mode of session ses_c failed: InvalidRequestError',
      );
      // Online again: nothing follows.
      opencode.failing.delete('ses_c');
      await new Promise((resolve) => setTimeout(resolve, 30));
      await flush(10);
      expect(broken).toEqual([]);
      expect(kinds(opencode)).toEqual([]);
      expect(leftByTheSwitch('ses_c')).toBe(true);
      expect(modes.perChange('ses_c')).toBe(false);
    });

    it('a child another client switched meanwhile, or a newer switch took over, keeps that mode', async () => {
      for (const by of ['client', 'switch'] as const) {
        sessions.length = 0;
        opencode = new FakeOpenCode(() => store);
        store = new SessionStore({ debug: () => undefined, warn: () => undefined });
        rules?.dispose();
        modes?.dispose();
        const { under, open, away } = await failingSwitchAway(1);
        const broken = watchInvariant();
        spawn('ses_c', under, 'reviewer');
        await waitUntil(() => leftByTheSwitch('ses_c'));
        let newer: Promise<unknown> | undefined;
        if (by === 'client') {
          await opencode.updateSession('ses_c', {
            metadata: withReview({}, 'none') as NonNullable<UpdateSessionBody['metadata']>,
          });
        } else {
          newer = modes.set('ses_c', 'none');
        }
        opencode.patches.length = 0;
        open();
        expect((await away).ok).toBe(false);
        await newer;
        await flush(10);
        expect(broken).toEqual([]);
        expect(reviewOf(opencode.sessions.get('ses_c')?.metadata, 'perTask')).toBe('none');
        expect(opencode.sessions.get('ses_c')?.permissions).toEqual([]);
        expect(kinds(opencode).filter((each) => each.startsWith('rules'))).toEqual([]);
      }
    });

    it('gate off: a child that copied a stored "perChange" (an unknown value) gets no mode of its own back, metadata only, as before', async () => {
      PER_CHANGE.enabled = false;
      add('ses_p', { agent: 'build', metadata: PER_CHANGE_MODE });
      snapshot();
      start();
      let open = () => undefined as void;
      opencode.gates.set(
        'ses_p',
        new Promise<void>((resolve) => {
          open = resolve;
        }),
      );
      opencode.failing.add('ses_p');
      const away = modes.set('ses_p', 'perTask');
      await flush();
      spawn('ses_c', 'ses_p', 'reviewer');
      await waitUntil(
        () => reviewOf(opencode.sessions.get('ses_c')?.metadata, 'none') === 'perTask',
      );
      open();
      expect((await away).ok).toBe(false);
      await flush(10);
      expect(kinds(opencode)).toEqual(['mode ses_c', 'mode ses_c']);
      expect(opencode.sessions.get('ses_c')?.metadata).toEqual({});
      expect(opencode.sessions.get('ses_c')?.permissions).toBeUndefined();
    });

    /** A fresh store, fake OpenCode and window state, for a loop over cases. */
    const fresh = () => {
      sessions.length = 0;
      opencode = new FakeOpenCode(() => store);
      store = new SessionStore({ debug: () => undefined, warn: () => undefined });
      rules?.dispose();
      modes?.dispose();
      lines = [];
    };
    /** Makes the reads of a session wait until the returned function is called. */
    const holdGet = (id: string) => {
      let open = () => undefined as void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const original = opencode.session.bind(opencode);
      opencode.session = async (sessionID: string) => {
        if (sessionID === id) await gate;
        return original(sessionID);
      };
      return open;
    };
    /** Makes the next PATCH of a session fail (500), and only that one. */
    const failNext = (id: string) => {
      let armed = true;
      const original = opencode.updateSession.bind(opencode);
      opencode.updateSession = (sessionID: string, body: UpdateSessionBody) => {
        if (sessionID === id && armed) {
          armed = false;
          return Promise.reject(new OpenCodeError(500, 'InvalidRequestError', 'no', {}));
        }
        return original(sessionID, body);
      };
    };
    const endsWith = (id: string) => kinds(opencode).filter((each) => each.endsWith(` ${id}`));

    it('m1: a newer switch to "per change" while a give-back is on its way writes the child itself when the give-back fails or is refused', async () => {
      for (const ends of ['fails', 'refused'] as const) {
        fresh();
        const { under, open, away } = await failingSwitchAway(1);
        const broken = watchInvariant();
        spawn('ses_c', under, 'reviewer');
        await waitUntil(() => leftByTheSwitch('ses_c'));
        const openGet = holdGet('ses_c');
        open();
        await flush(10);
        // The give-back's read of the child waits; it wants "per change" for the child, which a
        // newer switch does not count as the child's mode.
        expect(modes.wantedMode('ses_c')).toBe('perChange');
        opencode.failing.delete('ses_p');
        expect(modes.targets('ses_p', 'perChange')).toEqual(['ses_p', 'ses_c']);
        expect(modes.needsWrite('ses_c', 'perChange')).toBe(true);
        const newer = modes.set('ses_p', 'perChange');
        await flush(10);
        if (ends === 'fails') failNext('ses_c');
        else {
          await opencode.updateSession('ses_c', {
            metadata: withReview({}, 'none') as NonNullable<UpdateSessionBody['metadata']>,
          });
        }
        openGet();
        expect(await newer).toEqual({ ok: true });
        expect((await away).ok).toBe(false);
        await flush(10);
        expect(broken).toEqual([]);
        expect(isPerChange(opencode.sessions.get('ses_c')?.metadata)).toBe(true);
        expect(opencode.sessions.get('ses_c')?.permissions).toEqual(editRulesFor(REVIEWER));
        expect(
          lines.some((line) =>
            line.startsWith('warn Giving back the review mode of session ses_c failed'),
          ),
        ).toBe(ends === 'fails');
        // n1: no line says it gave the mode back where nothing was written.
        expect(
          lines.some((line) => line.includes('Gave back the review mode of session ses_c')),
        ).toBe(false);
      }
    });

    it('m2: a grandchild created under a child of the failed switch, whether it copied the old mode or the new one, follows that child back with the rules of its own agent', async () => {
      for (const copiesNewMode of [false, true]) {
        fresh();
        const { under, open, away } = await failingSwitchAway(1);
        const broken = watchInvariant();
        spawn('ses_c', under, 'reviewer');
        if (copiesNewMode) await waitUntil(() => leftByTheSwitch('ses_c'));
        spawn('ses_g', 'ses_c', 'general');
        expect(isPerChange(opencode.sessions.get('ses_g')?.metadata)).toBe(!copiesNewMode);
        await waitUntil(() => leftByTheSwitch('ses_c') && leftByTheSwitch('ses_g'));
        opencode.patches.length = 0;
        open();
        expect((await away).ok).toBe(false);
        await flush(10);
        expect(broken).toEqual([]);
        // The child first, then its child.
        expect(kinds(opencode)).toEqual(['rules+mode ses_c', 'rules+mode ses_g']);
        expect(opencode.sessions.get('ses_c')?.permissions).toEqual(editRulesFor(REVIEWER));
        expect(opencode.sessions.get('ses_g')?.permissions).toEqual(editRulesFor(BUILD));
        expect(markerOf(opencode.sessions.get('ses_g')?.metadata)?.agent).toBe('general');
        expect(lines).toContain('debug Gave back the review mode of session ses_g with its rules');
      }
    });

    it('m2: a child created under the parent while the give-back runs follows the parent, not the failed switch', async () => {
      const { under, open, away } = await failingSwitchAway(1);
      spawn('ses_c', under, 'reviewer');
      await waitUntil(() => leftByTheSwitch('ses_c'));
      const broken = watchInvariant();
      const openGet = holdGet('ses_c');
      open();
      await flush(10);
      spawn('ses_d', 'ses_p', 'reviewer');
      await flush(10);
      expect(modes.wantedMode('ses_d')).toBeUndefined();
      expect(modes.perChange('ses_d')).toBe(true);
      openGet();
      expect((await away).ok).toBe(false);
      await waitUntil(
        () => markerOf(opencode.sessions.get('ses_d')?.metadata)?.agent === 'reviewer',
      );
      await flush(10);
      expect(broken).toEqual([]);
      // Its own rules by a sync, no mode of the failed switch on the way.
      expect(endsWith('ses_d')).toEqual(['rules ses_d']);
      expect(opencode.sessions.get('ses_d')?.permissions).toEqual(editRulesFor(REVIEWER));
      expect(isPerChange(opencode.sessions.get('ses_c')?.metadata)).toBe(true);
    });

    it('m2: a switch of another session during the give-back keeps the followers added after it: a grandchild created then is given back too', async () => {
      const { under, open, away } = await failingSwitchAway(1);
      const broken = watchInvariant();
      spawn('ses_c1', under, 'reviewer');
      spawn('ses_c2', under, 'general');
      await waitUntil(() => leftByTheSwitch('ses_c1') && leftByTheSwitch('ses_c2'));
      opencode.sessions.set('ses_q', { agent: 'build' });
      store.applyEvent(
        ev('session.created', {
          sessionID: 'ses_q',
          location: { directory: '/work' },
          agent: 'build',
        }),
      );
      const openGet = holdGet('ses_c1');
      open();
      await flush(10);
      expect(await modes.set('ses_q', 'none')).toEqual({ ok: true });
      spawn('ses_g', 'ses_c2', 'reviewer');
      await waitUntil(() => leftByTheSwitch('ses_g'));
      openGet();
      expect((await away).ok).toBe(false);
      await flush(10);
      expect(broken).toEqual([]);
      for (const [id, list] of [
        ['ses_c1', REVIEWER],
        ['ses_c2', BUILD],
        ['ses_g', REVIEWER],
      ] as const) {
        expect(isPerChange(opencode.sessions.get(id)?.metadata)).toBe(true);
        expect(opencode.sessions.get(id)?.permissions).toEqual(editRulesFor(list));
      }
    });

    it('n3: a child whose own mode write had not read its record yet: that write sees the give-back\'s wish and goes nowhere; the give-back finds "per change" and writes the child\'s own rules', async () => {
      const { under, open, away } = await failingSwitchAway(1);
      const broken = watchInvariant();
      const openGet = holdGet('ses_c');
      spawn('ses_c', under, 'reviewer');
      await flush(10);
      open();
      await flush(10);
      openGet();
      expect((await away).ok).toBe(false);
      await flush(10);
      expect(broken).toEqual([]);
      expect(endsWith('ses_c')).toEqual(['rules ses_c']);
      expect(isPerChange(opencode.sessions.get('ses_c')?.metadata)).toBe(true);
      expect(opencode.sessions.get('ses_c')?.permissions).toEqual(editRulesFor(REVIEWER));
      expect(markerOf(opencode.sessions.get('ses_c')?.metadata)?.agent).toBe('reviewer');
    });

    it('n3: a child deleted while its give-back is on its way: nothing is written, one warning, no wish left', async () => {
      const { under, open, away } = await failingSwitchAway(1);
      spawn('ses_c', under, 'reviewer');
      await waitUntil(() => leftByTheSwitch('ses_c'));
      opencode.patches.length = 0;
      const openGet = holdGet('ses_c');
      open();
      await flush(10);
      opencode.sessions.delete('ses_c');
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_c' }));
      openGet();
      expect((await away).ok).toBe(false);
      await flush(10);
      expect(kinds(opencode)).toEqual([]);
      expect(
        lines.filter((line) =>
          line.startsWith('warn Giving back the review mode of session ses_c failed'),
        ),
      ).toHaveLength(1);
      expect(modes.wantedMode('ses_c')).toBeUndefined();
      expect(modes.perChange('ses_c')).toBe(false);
    });

    it('M1: a retry of the failed switch ("per task", "none") while the give-back of the last of 0, 1, 5 and 50 children is on its way takes that child over: the parent and the children end in the retried mode without rules', async () => {
      for (const retry of ['perTask', 'none'] as const) {
        const other = retry === 'perTask' ? 'none' : 'perTask';
        for (const n of [0, 1, 5, 50]) {
          fresh();
          const { under, open, away } = await failingSwitchAway(1);
          const broken = watchInvariant();
          const ids = Array.from({ length: n }, (_, i) => `ses_c${String(i)}`);
          for (const [i, id] of ids.entries()) spawn(id, under, agentOf(i));
          await waitUntil(() => ids.every(leftByTheSwitch));
          // The last child's give-back waits at its read (the others are given back before it).
          const last = ids.at(-1);
          const openGet = last === undefined ? () => undefined : holdGet(last);
          open();
          if (last !== undefined) {
            await waitUntil(() => modes.wantedMode(last) === 'perChange');
            await flush(10);
            expect(modes.needsWrite(last, retry)).toBe(true);
            expect(modes.targets('ses_p', retry)).toContain(last);
          } else await flush(10);
          opencode.failing.delete('ses_p');
          const again = modes.set('ses_p', retry);
          await flush(10);
          openGet();
          expect(await again).toEqual({ ok: true });
          expect((await away).ok).toBe(false);
          await flush(10);
          expect(broken).toEqual([]);
          for (const id of ['ses_p', ...ids]) {
            const record = opencode.sessions.get(id);
            expect(reviewOf(record?.metadata, other)).toBe(retry);
            expect(markerOf(record?.metadata)).toBeUndefined();
            expect(record?.permissions).toEqual([]);
            expect(modes.perChange(id)).toBe(false);
          }
        }
      }
    });

    it('M1: the child itself switched to the failed mode while its give-back is on its way keeps that mode', async () => {
      const { under, open, away } = await failingSwitchAway(1);
      const broken = watchInvariant();
      spawn('ses_c', under, 'reviewer');
      await waitUntil(() => leftByTheSwitch('ses_c'));
      opencode.patches.length = 0;
      const openGet = holdGet('ses_c');
      open();
      await waitUntil(() => modes.wantedMode('ses_c') === 'perChange');
      expect(modes.needsWrite('ses_c', 'perTask')).toBe(true);
      const own = modes.set('ses_c', 'perTask');
      await flush(10);
      openGet();
      expect(await own).toEqual({ ok: true });
      expect((await away).ok).toBe(false);
      await flush(10);
      expect(broken).toEqual([]);
      expect(leftByTheSwitch('ses_c')).toBe(true);
      expect(endsWith('ses_c').filter((each) => each.startsWith('rules'))).toEqual([]);
    });

    it('m4.2: children created under a child whose give-back has started (0, 1, 5 and 50) follow its record as it is then, not the give-back, whether the give-back lands or fails', async () => {
      for (const lands of [true, false]) {
        for (const k of [0, 1, 5, 50]) {
          fresh();
          const { under, open, away } = await failingSwitchAway(1);
          const broken = watchInvariant();
          spawn('ses_c', under, 'reviewer');
          await waitUntil(() => leftByTheSwitch('ses_c'));
          const openGet = holdGet('ses_c');
          if (!lands) failNext('ses_c');
          open();
          await waitUntil(() => modes.wantedMode('ses_c') === 'perChange');
          opencode.patches.length = 0;
          const below = Array.from({ length: k }, (_, i) => `ses_g${String(i)}`);
          for (const [i, id] of below.entries()) spawn(id, 'ses_c', agentOf(i));
          await flush(10);
          for (const id of below) expect(modes.wantedMode(id)).toBeUndefined();
          openGet();
          expect((await away).ok).toBe(false);
          await flush(10);
          expect(broken).toEqual([]);
          expect(isPerChange(opencode.sessions.get('ses_c')?.metadata)).toBe(lands);
          expect(endsWith('ses_c')).toEqual(lands ? ['rules+mode ses_c'] : []);
          for (const id of below) {
            expect(leftByTheSwitch(id)).toBe(true);
            expect(endsWith(id)).toEqual([]);
          }
        }
      }
    });

    it('m2: below a child of the failed switch, a chain to depth 10 and 0, 1, 5 and 50 grandchildren follow it back, each with the rules of its own agent', async () => {
      for (const shape of ['chain', 0, 1, 5, 50] as const) {
        fresh();
        const { under, open, away } = await failingSwitchAway(1);
        const broken = watchInvariant();
        spawn('ses_c', under, 'reviewer');
        await waitUntil(() => leftByTheSwitch('ses_c'));
        const below = Array.from(
          { length: shape === 'chain' ? 9 : shape },
          (_, i) => `ses_g${String(i)}`,
        );
        for (const [i, id] of below.entries()) {
          spawn(id, shape === 'chain' && i > 0 ? `ses_g${String(i - 1)}` : 'ses_c', agentOf(i));
        }
        await waitUntil(() => below.every(leftByTheSwitch));
        opencode.patches.length = 0;
        open();
        expect((await away).ok).toBe(false);
        await flush(10);
        expect(broken).toEqual([]);
        // Parents before their children, one PATCH each.
        expect(kinds(opencode)).toEqual(['ses_c', ...below].map((id) => `rules+mode ${id}`));
        for (const [i, id] of below.entries()) {
          expect(opencode.sessions.get(id)?.permissions).toEqual(rulesOf(i));
          expect(markerOf(opencode.sessions.get(id)?.metadata)?.agent).toBe(agentOf(i));
        }
      }
    });

    /** Makes every read of a session fail (500) until the returned function is called. */
    const failGet = (id: string) => {
      let on = true;
      const original = opencode.session.bind(opencode);
      opencode.session = (sessionID: string) =>
        on && sessionID === id
          ? Promise.reject(new OpenCodeError(500, 'InvalidRequestError', 'no', {}))
          : original(sessionID);
      return () => {
        on = false;
      };
    };
    /**
     * The failed switch with 0, 1, n children (or a chain of 10) whose own switch away went through, the give-back of the
     * first or the last one waiting at its read, the walk on its way (#382).
     */
    const waitingWalk = async (shape: number | 'chain', held: 'first' | 'last') => {
      const { under, open, away } = await failingSwitchAway(1);
      const broken = watchInvariant();
      // "chain": 10 children, each under the one before (depth 10 below the parent).
      const ids = Array.from(
        { length: shape === 'chain' ? 10 : shape },
        (_, i) => `ses_c${String(i)}`,
      );
      for (const [i, id] of ids.entries()) {
        spawn(id, shape === 'chain' && i > 0 ? ids[i - 1]! : under, agentOf(i));
      }
      await waitUntil(() => ids.every(leftByTheSwitch));
      const waiting = held === 'first' ? ids[0] : ids.at(-1);
      const openGet = waiting === undefined ? () => undefined : holdGet(waiting);
      open();
      if (waiting !== undefined) await waitUntil(() => modes.wantedMode(waiting) === 'perChange');
      await flush(10);
      return { ids, openGet, away, broken };
    };
    /** The session is in "per task" or "none", without our rules or marker, and not held. */
    const inMode = (id: string, mode: 'perTask' | 'none') => {
      const record = opencode.sessions.get(id);
      expect(reviewOf(record?.metadata, mode === 'perTask' ? 'none' : 'perTask'), id).toBe(mode);
      expect(markerOf(record?.metadata), id).toBeUndefined();
      expect(record?.permissions, id).toEqual([]);
      expect(modes.perChange(id), id).toBe(false);
    };
    /** The `i`th child (`agentOf(i)`) is in "per change" with the rules of its own agent. */
    const withOwnRules = (id: string, i: number) => {
      const record = opencode.sessions.get(id);
      expect(isPerChange(record?.metadata), id).toBe(true);
      expect(record?.permissions, id).toEqual(rulesOf(i));
      expect(markerOf(record?.metadata)?.agent, id).toBe(agentOf(i));
    };

    for (const retry of ['perTask', 'none', 'perChange'] as const) {
      it(`#382 M1-r, n7: a retry to "${retry}" while the give-back of the first or the last of 1, 5 and 50 children waits takes over the parent and every child, also those still waiting in the walk: all end in "${retry}"`, async () => {
        for (const held of ['first', 'last'] as const) {
          for (const n of [1, 5, 50]) {
            fresh();
            const { ids, openGet, away, broken } = await waitingWalk(n, held);
            opencode.failing.delete('ses_p');
            expect(modes.needsWrite('ses_p', retry)).toBe(true);
            const again = modes.set('ses_p', retry);
            await flush(10);
            openGet();
            expect(await again).toEqual({ ok: true });
            expect((await away).ok).toBe(false);
            await flush(10);
            expect(broken).toEqual([]);
            if (retry === 'perChange') {
              expect(opencode.sessions.get('ses_p')?.permissions).toEqual(editRulesFor(BUILD));
              for (const [i, id] of ids.entries()) withOwnRules(id, i);
            } else for (const id of ['ses_p', ...ids]) inMode(id, retry);
            for (const id of ['ses_p', ...ids]) expect(modes.wantedMode(id)).toBeUndefined();
          }
        }
      }, 60_000);
    }

    it('#382 M1-r: a child still waiting in the give-back walk, switched itself to the mode it has ("per task"), keeps it; the others of 5 and 50 children get "per change" back', async () => {
      for (const n of [5, 50]) {
        fresh();
        const { ids, openGet, away, broken } = await waitingWalk(n, 'first');
        const own = ids[2]!;
        // It has the mode already, but the give-back would take it away: a switch writes.
        expect(modes.needsWrite(own, 'perTask')).toBe(true);
        expect(await modes.set(own, 'perTask')).toEqual({ ok: true });
        expect(modes.needsWrite(own, 'perTask')).toBe(false);
        openGet();
        expect((await away).ok).toBe(false);
        await flush(10);
        expect(broken).toEqual([]);
        inMode(own, 'perTask');
        for (const [i, id] of ids.entries()) if (id !== own) withOwnRules(id, i);
      }
    }, 60_000);

    for (const retry of ['perTask', 'none', 'perChange'] as const) {
      it(`#382 m3, m10, n8: a retry to "${retry}" that fails for the parent again, while the give-back of the first or the last of 1, 5 and 50 children waits, cancels no give-back: every child gets "per change" back with the rules of its own agent`, async () => {
        for (const held of ['first', 'last'] as const) {
          for (const n of [1, 5, 50]) {
            fresh();
            const { ids, openGet, away, broken } = await waitingWalk(n, held);
            // Its read of the parent fails: also a switch to "per change", which needs no PATCH of
            // a parent that has it, fails for the parent.
            const restore = failGet('ses_p');
            const again = modes.set('ses_p', retry);
            await flush(10);
            openGet();
            expect((await again).ok).toBe(false);
            restore();
            expect((await away).ok).toBe(false);
            await flush(10);
            expect(broken).toEqual([]);
            expect(isPerChange(opencode.sessions.get('ses_p')?.metadata)).toBe(true);
            expect(opencode.sessions.get('ses_p')?.permissions).toEqual(editRulesFor(BUILD));
            for (const [i, id] of ids.entries()) withOwnRules(id, i);
            for (const id of ['ses_p', ...ids]) expect(modes.wantedMode(id)).toBeUndefined();
          }
        }
      }, 60_000);
    }

    it('#382 n8: 0, 1, 5 and 50 grandchildren created under a waiting child while a retry that holds it is on its way follow that child: given back with it when the retry fails for the parent, kept in "per task" when it goes through', async () => {
      for (const fails of [true, false]) {
        for (const k of [0, 1, 5, 50]) {
          fresh();
          const { ids, openGet, away, broken } = await waitingWalk(5, 'first');
          // The retry's write of the parent waits.
          let openParent = () => undefined as void;
          opencode.gates.set(
            'ses_p',
            new Promise<void>((resolve) => {
              openParent = resolve;
            }),
          );
          if (!fails) opencode.failing.delete('ses_p');
          const again = modes.set('ses_p', 'perTask');
          await flush(10);
          const below = Array.from({ length: k }, (_, i) => `ses_g${String(i)}`);
          for (const [i, id] of below.entries()) spawn(id, ids[2]!, agentOf(i));
          await flush(10);
          openGet();
          openParent();
          expect((await again).ok).toBe(!fails);
          expect((await away).ok).toBe(false);
          await flush(10);
          expect(broken).toEqual([]);
          if (fails) {
            for (const [i, id] of ids.entries()) withOwnRules(id, i);
            for (const [i, id] of below.entries()) withOwnRules(id, i);
          } else for (const id of ['ses_p', ...ids, ...below]) inMode(id, 'perTask');
          for (const id of below) expect(modes.wantedMode(id)).toBeUndefined();
        }
      }
    }, 60_000);

    it('#382 n8: a newer switch that fails for the parent too, while the failed switch still writes it, lets go of the 1, 5 and 50 children it took over: they get "per change" back', async () => {
      for (const retry of ['perTask', 'none'] as const) {
        for (const n of [1, 5, 50]) {
          fresh();
          const { under, open, away } = await failingSwitchAway(1);
          const broken = watchInvariant();
          const ids = Array.from({ length: n }, (_, i) => `ses_c${String(i)}`);
          for (const [i, id] of ids.entries()) spawn(id, under, agentOf(i));
          await waitUntil(() => ids.every(leftByTheSwitch));
          // Its write of the parent waits behind the failed switch's.
          const again = modes.set('ses_p', retry);
          await flush(10);
          open();
          expect((await again).ok).toBe(false);
          expect((await away).ok).toBe(false);
          await flush(10);
          expect(broken).toEqual([]);
          for (const [i, id] of ids.entries()) withOwnRules(id, i);
        }
      }
    }, 60_000);

    it('#382 M1-r, m10: followers in a chain to depth 1, 2 and 10, the first one\'s give-back waiting: a retry to "per task" keeps them all in it; one that fails again gives them all back with their own rules', async () => {
      for (const fails of [false, true]) {
        for (const depth of [1, 2, 10]) {
          fresh();
          const { under, open, away } = await failingSwitchAway(1);
          const broken = watchInvariant();
          const ids = Array.from({ length: depth }, (_, i) => `ses_c${String(i)}`);
          for (const [i, id] of ids.entries()) spawn(id, i === 0 ? under : ids[i - 1]!, agentOf(i));
          await waitUntil(() => ids.every(leftByTheSwitch));
          const openGet = holdGet(ids[0]!);
          open();
          await waitUntil(() => modes.wantedMode(ids[0]!) === 'perChange');
          await flush(10);
          let restore = () => undefined as void;
          if (fails) restore = failGet('ses_p');
          else opencode.failing.delete('ses_p');
          const again = modes.set('ses_p', 'perTask');
          await flush(10);
          openGet();
          expect((await again).ok).toBe(!fails);
          restore();
          expect((await away).ok).toBe(false);
          await flush(10);
          expect(broken).toEqual([]);
          if (fails) for (const [i, id] of ids.entries()) withOwnRules(id, i);
          else for (const id of ['ses_p', ...ids]) inMode(id, 'perTask');
        }
      }
    }, 60_000);

    it('#382 m4.1: below a child whose give-back fails or is refused, a chain to depth 10 and 0, 1, 5 and 50 grandchildren keep the failed mode with it: no rules, no "per change"', async () => {
      for (const ends of ['fails', 'refused'] as const) {
        for (const shape of ['chain', 0, 1, 5, 50] as const) {
          fresh();
          const { under, open, away } = await failingSwitchAway(1);
          const broken = watchInvariant();
          spawn('ses_c', under, 'reviewer');
          await waitUntil(() => leftByTheSwitch('ses_c'));
          const below = Array.from(
            { length: shape === 'chain' ? 9 : shape },
            (_, i) => `ses_g${String(i)}`,
          );
          for (const [i, id] of below.entries()) {
            spawn(id, shape === 'chain' && i > 0 ? `ses_g${String(i - 1)}` : 'ses_c', agentOf(i));
          }
          await waitUntil(() => below.every(leftByTheSwitch));
          if (ends === 'fails') failNext('ses_c');
          else {
            // Another window chose "none" for the child: its give-back is refused.
            await opencode.updateSession('ses_c', {
              metadata: withReview(opencode.sessions.get('ses_c')?.metadata, 'none') as NonNullable<
                UpdateSessionBody['metadata']
              >,
            });
          }
          opencode.patches.length = 0;
          open();
          expect((await away).ok).toBe(false);
          await flush(10);
          expect(broken).toEqual([]);
          expect(kinds(opencode)).toEqual([]);
          if (ends === 'fails') expect(leftByTheSwitch('ses_c')).toBe(true);
          else expect(reviewOf(opencode.sessions.get('ses_c')?.metadata, 'perTask')).toBe('none');
          for (const id of below) {
            expect(leftByTheSwitch(id), id).toBe(true);
            expect(modes.wantedMode(id), id).toBeUndefined();
            expect(modes.perChange(id), id).toBe(false);
          }
          if (below[0] !== undefined) {
            expect(lines).toContain(
              `debug The review mode of session ${below[0]} stays: session ses_c was not given back`,
            );
          }
        }
      }
    }, 60_000);

    /** Makes the next read of a session fail (500), and only that one. */
    const failNextGet = (id: string) => {
      let armed = true;
      const original = opencode.session.bind(opencode);
      opencode.session = (sessionID: string) => {
        if (sessionID === id && armed) {
          armed = false;
          return Promise.reject(new OpenCodeError(500, 'InvalidRequestError', 'no', {}));
        }
        return original(sessionID);
      };
    };
    /** The session is in "per task", not held, and no switch wants a mode for it. */
    const leftInPerTask = (id: string) => {
      const record = opencode.sessions.get(id);
      expect(reviewOf(record?.metadata, 'none'), id).toBe('perTask');
      expect(isPerChange(record?.metadata), id).toBe(false);
      expect(modes.perChange(id), id).toBe(false);
      expect(modes.wantedMode(id), id).toBeUndefined();
    };

    it('#382 review m-A: a still newer switch that fails for the parent while a retry that went through for it still holds the children leaves them in "per task": first or last child held, 1, 5 and 50 children, a chain to depth 10', async () => {
      for (const held of ['first', 'last'] as const) {
        for (const shape of [1, 5, 50, 'chain'] as const) {
          fresh();
          const { ids, openGet, away, broken } = await waitingWalk(shape, held);
          opencode.failing.delete('ses_p');
          // The retry writes the parent; its write of the waiting child waits behind the give-back.
          const retry = modes.set('ses_p', 'perTask');
          await waitUntil(
            () => reviewOf(opencode.sessions.get('ses_p')?.metadata, 'none') === 'perTask',
          );
          await flush(10);
          failNext('ses_p');
          expect((await modes.set('ses_p', 'none')).ok).toBe(false);
          openGet();
          expect(await retry).toEqual({ ok: true });
          expect((await away).ok).toBe(false);
          await flush(10);
          expect(broken).toEqual([]);
          for (const id of ['ses_p', ...ids]) leftInPerTask(id);
          const waiting = held === 'first' ? ids[0]! : ids.at(-1)!;
          expect(opencode.sessions.get(waiting)?.permissions).toEqual([]);
          // The waiting child's give-back never wrote: the retry that went through holds it.
          expect(kinds(opencode)).not.toContain(`rules+mode ${waiting}`);
        }
      }
    }, 60_000);

    it('#382 review m-A: the waiting child switched itself to "per task", then the parent; the child\'s switch fails for it, the parent\'s goes through: the child stays in "per task"; first or last child held, 1, 5 and 50 children', async () => {
      for (const held of ['first', 'last'] as const) {
        for (const n of [1, 5, 50]) {
          fresh();
          const { ids, openGet, away, broken } = await waitingWalk(n, held);
          const waiting = held === 'first' ? ids[0]! : ids.at(-1)!;
          opencode.failing.delete('ses_p');
          // Its read of the child comes after the give-back's, and fails.
          failNextGet(waiting);
          const own = modes.set(waiting, 'perTask');
          await flush(10);
          expect(await modes.set('ses_p', 'perTask')).toEqual({ ok: true });
          openGet();
          expect((await own).ok).toBe(false);
          expect((await away).ok).toBe(false);
          await flush(10);
          expect(broken).toEqual([]);
          for (const id of ['ses_p', ...ids]) leftInPerTask(id);
          expect(opencode.sessions.get(waiting)?.permissions).toEqual([]);
        }
      }
    }, 60_000);

    it('#382 review m-B: a retry whose write of the parent a still newer switch takes over lets go of the children; that switch fails for the parent: every child gets "per change" back; first or last child held, 1, 5 and 50 children, a chain to depth 10', async () => {
      for (const held of ['first', 'last'] as const) {
        for (const shape of [1, 5, 50, 'chain'] as const) {
          fresh();
          const { ids, openGet, away, broken } = await waitingWalk(shape, held);
          // The retry's read of the parent waits; the newer switch comes meanwhile.
          const openParent = holdGet('ses_p');
          const retry = modes.set('ses_p', 'perTask');
          await flush(10);
          const newer = modes.set('ses_p', 'none');
          await flush(10);
          openParent();
          // Its write found the newer switch's wish: nothing written, the switch is not the user's.
          expect(await retry).toEqual({ ok: true });
          openGet();
          expect((await newer).ok).toBe(false);
          expect((await away).ok).toBe(false);
          await flush(10);
          expect(broken).toEqual([]);
          expect(isPerChange(opencode.sessions.get('ses_p')?.metadata)).toBe(true);
          expect(opencode.sessions.get('ses_p')?.permissions).toEqual(editRulesFor(BUILD));
          for (const [i, id] of ids.entries()) withOwnRules(id, i);
          for (const id of ['ses_p', ...ids]) expect(modes.wantedMode(id)).toBeUndefined();
        }
      }
    }, 60_000);

    it("#382 n2, n6: a give-back's write (`only`) that is refused or fails keeps the overwrite stop (M6): another window's rules are not overwritten again", async () => {
      for (const ends of ['refused', 'fails'] as const) {
        fresh();
        failures.length = 0;
        add('ses_a', { agent: 'build' });
        snapshot();
        start();
        await modes.set('ses_a', 'perChange');
        const theirs = [rule('edit', '*', 'ask'), rule('edit', 'x/*', 'ask')];
        const writeTheirs = async () => {
          const record = opencode.sessions.get('ses_a')!;
          await opencode.updateSession('ses_a', {
            permissions: theirs,
            metadata: withMarker(record.metadata, { agent: 'build', rules: theirs }) as NonNullable<
              UpdateSessionBody['metadata']
            >,
          });
          await flush();
        };
        for (let i = 0; i < 4; i++) await writeTheirs();
        expect(failures).toEqual([{ ids: ['ses_a'], reason: 'contested' }]);
        if (ends === 'refused') expect(await rules.enter('ses_a', () => false)).toBe(false);
        else {
          failNext('ses_a');
          await expect(rules.enter('ses_a', () => true)).rejects.toThrow();
        }
        opencode.patches.length = 0;
        opencode.calls.length = 0;
        await writeTheirs();
        await flush(10);
        // Their PATCH only: this window leaves their rules, and its syncs stay stopped (no read).
        expect(opencode.patches.map(({ body }) => body.permissions)).toEqual([theirs]);
        expect(opencode.calls).toEqual(['PATCH ses_a']);
        expect(failures).toEqual([{ ids: ['ses_a'], reason: 'contested' }]);
      }
    });
  });

  describe('held requests (F16, SPEC-PERM-04 AC-3, SPEC-CHG-11)', () => {
    it('an edit request of a session in "per change" is held from its arrival and stays held after a switch away; other actions are not', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      ask('req_edit', 'ses_a', ['a.txt']);
      ask('req_shell', 'ses_a', ['ls'], 'shell', 'msg_other');
      await flush();
      expect(rules.held(store.permission('req_edit')!)).toBe(true);
      expect(rules.held(store.permission('req_shell')!)).toBe(false);
      await modes.set('ses_a', 'perTask');
      expect(rules.held(store.permission('req_edit')!)).toBe(true);
      // A new one after the switch is not.
      ask('req_new', 'ses_a', ['b.txt'], 'edit', 'msg_new');
      expect(rules.held(store.permission('req_new')!)).toBe(false);
    });

    it('a Stop withdraws held requests (no `permission.replied`): the call fails `aborted`, the turn ends interrupted', () => {
      add('ses_a', { agent: 'build', metadata: PER_CHANGE_MODE });
      snapshot();
      start();
      ask('req_1', 'ses_a', ['a.txt'], 'edit', 'msg_1');
      ask('req_2', 'ses_a', ['b.txt'], 'edit', 'msg_1');
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(
        ev('session.tool.failed', {
          sessionID: 'ses_a',
          assistantMessageID: 'msg_1',
          id: 'call_req_1',
          error: { type: 'aborted', message: 'Tool execution interrupted' },
        }),
      );
      expect(store.permission('req_1')).toBeUndefined();
      expect(store.permission('req_2')).toBeDefined();
      store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_a', reason: 'user' }));
      expect(store.permissions()).toEqual([]);
    });
  });

  it('records an edit success in a held session without a `once` answer, never one answered `once` (sessions with an open chat editor: the store keeps their messages)', async () => {
    add('ses_a', { agent: 'build', metadata: PER_CHANGE_MODE });
    store.registerOpenSessions(() => ['ses_a']);
    snapshot();
    start();
    const recorded: string[] = [];
    rules.onDidObserveWriteWithoutReview((write) => recorded.push(write.callID));
    store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
    store.applyEvent(
      ev('session.step.started', {
        sessionID: 'ses_a',
        assistantMessageID: 'msg_1',
        agent: 'build',
      }),
    );
    const call = (id: string, name: string, input: Json, metadata?: Json) => {
      store.applyEvent(
        ev('session.tool.called', {
          sessionID: 'ses_a',
          assistantMessageID: 'msg_1',
          id,
          name,
          input,
        }),
      );
      store.applyEvent(
        ev('session.tool.success', {
          sessionID: 'ses_a',
          assistantMessageID: 'msg_1',
          id,
          ...(metadata ? { metadata } : {}),
        }),
      );
    };
    // Answered `once` first (P2: the reply comes before the success).
    ask('req_ok', 'ses_a', ['a.txt'], 'edit', 'msg_1');
    store.applyEvent(
      ev('permission.replied', { sessionID: 'ses_a', requestID: 'req_ok', reply: 'once' }),
    );
    call('call_req_ok', 'edit', { path: 'a.txt' });
    call('call_saved', 'write', { path: 'b.txt' });
    call(
      'call_patch',
      'patch',
      {},
      { files: Array.from({ length: 1000 }, (_, i) => ({ file: `p${String(i)}` })) },
    );
    call('call_read', 'read', { path: 'c.txt' });
    await flush();
    expect(recorded).toEqual(['call_saved', 'call_patch']);
    const written = rules.observedWritesWithoutReview('ses_a');
    expect(written.map((write) => write.paths.length)).toEqual([1, 1000]);
    expect(lines.join('\n')).not.toMatch(/b\.txt|p999/);
  });
});

describe('held edits are never answered automatically (gate on)', () => {
  let store: SessionStore;
  let sent: { requestID: string; body: PermissionReplyBody }[];
  const isHeld = (request: { action: string; sessionID: string }) =>
    request.action === 'edit' && request.sessionID === 'ses_held';
  const lines: string[] = [];
  const log = {
    debug: (m: string) => lines.push(m),
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(m),
  };
  const request = (id: string, sessionID: string, action: string): Json => ({
    id,
    sessionID,
    action,
    resources: ['a.txt'],
    save: ['*'],
    source: { type: 'tool', messageID: `msg_${id}`, id: `call_${id}` },
  });

  beforeEach(() => {
    PER_CHANGE.enabled = true;
    sent = [];
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.applySnapshot({
      sessions: [
        {
          id: 'ses_held',
          time: { created: 1, updated: 1 },
          metadata: { [MODES_KEY]: { approval: 'unattended' } },
        },
        {
          id: 'ses_free',
          time: { created: 1, updated: 1 },
          metadata: { [MODES_KEY]: { approval: 'unattended' } },
        },
      ],
      active: {},
      permissions: [
        request('r_held', 'ses_held', 'edit'),
        request('r_shell', 'ses_held', 'shell'),
        request('r_free', 'ses_free', 'edit'),
      ],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  });
  afterEach(() => {
    PER_CHANGE.enabled = false;
  });

  const broker = () =>
    new PermissionBroker({
      store,
      client: () => ({
        replyPermission: (_sessionID: string, requestID: string, body: PermissionReplyBody) => {
          sent.push({ requestID, body });
          return Promise.resolve();
        },
      }),
      log,
      t: format,
      held: (r) => isHeld(r),
    });

  it('unattended mode and its confirmation count leave a held edit out; the notifier is told it waits', async () => {
    const permissions = broker();
    const modes = new ApprovalModes({
      store,
      writer: { update: () => Promise.resolve() },
      log,
      optIns: { load: () => ({ ses_held: 1, ses_free: 1 }), save: () => undefined },
      held: (r) => isHeld(r),
    });
    const responder = new UnattendedResponder({
      store,
      modes,
      broker: permissions,
      held: (r) => isHeld(r),
    });
    await flush();
    expect(sent.map((s) => s.requestID).sort()).toEqual(['r_free', 'r_shell']);
    expect(responder.refused('r_held')).toBe(true);
    expect(modes.pendingAt('ses_held')).toBe(1);
    responder.dispose();
    modes.dispose();
    permissions.dispose();
  });

  it('a grant never covers or offers a held edit; the broker never saves it nor approves it by itself', async () => {
    const grants = new SessionGrants({ store, log, held: (r) => isHeld(r) });
    grants.grant('ses_held', 'edit', ['*']);
    expect(grants.covers(store.permission('r_held')!)).toBe(false);
    expect(grants.offers(store.permission('r_held')!)).toBeUndefined();
    const permissions = broker();
    expect(await permissions.approveByGrant('r_held')).toBe('settled');
    expect(await permissions.approveUnattended('r_held')).toBe('settled');
    expect((await permissions.reply('ses_held', 'r_held', 'always')).ok).toBe(false);
    expect(sent).toEqual([]);
    // Only the Accept of its review card sends `once` (#358): a plain reply is refused.
    expect((await permissions.reply('ses_held', 'r_held', 'once')).ok).toBe(false);
    expect(sent).toEqual([]);
    // No diff to show here (no metadata): Accept needs the card's confirmation.
    expect((await permissions.accept('ses_held', 'r_held')).ok).toBe(false);
    expect(await permissions.accept('ses_held', 'r_held', { unlisted: true })).toEqual({
      ok: true,
    });
    expect(sent).toEqual([{ requestID: 'r_held', body: { decision: 'once' } }]);
    grants.dispose();
    permissions.dispose();
  });

  it("rejectByRule rejects the request and its step with the message, as this window's answer", async () => {
    const permissions = broker();
    expect(await permissions.rejectByRule('r_held', AGENT_DENIED)).toBe('approved');
    expect(sent).toEqual([
      { requestID: 'r_held', body: { decision: 'reject', message: AGENT_DENIED } },
    ]);
    expect(await permissions.rejectByRule('r_gone', AGENT_DENIED)).toBe('settled');
    permissions.dispose();
  });
});

describe('the gate off (F13)', () => {
  it('a stored "perChange" is an unknown value: nothing is written or rejected, but its edit requests are held (m6)', async () => {
    PER_CHANGE.enabled = false;
    const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    const patches: string[] = [];
    store.applySnapshot({
      sessions: [
        {
          id: 'ses_a',
          agent: 'reviewer',
          time: { created: 1, updated: 1 },
          metadata: PER_CHANGE_MODE,
        },
      ],
      active: {},
      permissions: [
        { id: 'r1', sessionID: 'ses_a', action: 'edit', resources: ['a'], save: ['*'] },
      ],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    let rejectedAny = false;
    const modes = new ReviewModes({
      store,
      writer: { update: () => Promise.resolve() },
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      defaultMode: () => 'none',
    });
    const rules = new PerChangeRules({
      store,
      client: () => ({ agents: () => Promise.resolve([]), config: () => Promise.resolve([]) }),
      writer: { write: (id) => (patches.push(id), Promise.resolve()) },
      broker: { rejectByRule: () => ((rejectedAny = true), Promise.resolve('approved')) },
      holds: (id) => modes.perChange(id),
      rootFolder: () => '/work',
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    });
    store.applyEvent(ev('session.agent.selected', { sessionID: 'ses_a', agent: 'build' }));
    await flush();
    expect(reviewOf(PER_CHANGE_MODE, 'none')).toBe('none');
    expect(modes.perChange('ses_a')).toBe(false);
    // m6: still held (never answered by itself), as a window with the gate on holds it; the user
    // may answer it (no deny check runs here).
    expect(rules.held(store.permission('r1')!)).toBe(true);
    expect(rules.allowable(store.permission('r1')!)).toBe(true);
    await expect(rules.enter('ses_a')).rejects.toThrow();
    expect(patches).toEqual([]);
    expect(rejectedAny).toBe(false);
    rules.dispose();
    modes.dispose();
  });
});
