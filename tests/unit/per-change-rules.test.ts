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
import { PermissionBroker } from '../../src/permissions/broker';
import { editEffect, editRulesFor, MARKER_KEY, type Rule } from '../../src/permissions/editRules';
import { SessionGrants } from '../../src/permissions/grants';
import {
  ApprovalModes,
  isPerChange,
  MetadataWriter,
  MODES_KEY,
  PER_CHANGE,
  reviewOf,
} from '../../src/permissions/modes';
import { AGENT_DENIED, PerChangeRules, type RulesFailure } from '../../src/permissions/perChange';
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
  readonly patches: { sessionID: string; body: UpdateSessionBody }[] = [];
  readonly failing = new Set<string>();
  failStatus = 500;
  connected = true;
  constructor(private readonly store: () => SessionStore) {}

  session(sessionID: string): Promise<Json | undefined> {
    this.calls.push(`GET ${sessionID}`);
    const record = this.sessions.get(sessionID);
    if (!record) return Promise.reject(new OpenCodeError(404, 'SessionNotFoundError', 'gone', {}));
    return Promise.resolve(structuredClone({ id: sessionID, ...record }) as Json);
  }

  updateSession(sessionID: string, body: UpdateSessionBody): Promise<void> {
    this.calls.push(`PATCH ${sessionID}`);
    if (this.failing.has(sessionID)) {
      return Promise.reject(new OpenCodeError(this.failStatus, 'InvalidRequestError', 'no', {}));
    }
    const record = this.sessions.get(sessionID) ?? {};
    this.patches.push({ sessionID, body: structuredClone(body) });
    if (body.permissions !== undefined && body.permissions !== null) {
      record.permissions = structuredClone(body.permissions);
      this.store().applyEvent(
        ev('session.permissions', { sessionID, permissions: structuredClone(body.permissions) }),
      );
    }
    if (body.metadata !== undefined) {
      record.metadata = structuredClone(body.metadata as Json);
      this.store().applyEvent(
        ev('session.metadata.updated', { sessionID, metadata: structuredClone(body.metadata) }),
      );
    }
    this.sessions.set(sessionID, record);
    return Promise.resolve();
  }

  agentList(): Json[] {
    return [...this.agents].map(([id, permissions]) => ({ id, permissions }));
  }
}

/** The PATCHes with rules, and those with the mode, in order. */
const kinds = (opencode: FakeOpenCode) =>
  opencode.patches.map(({ sessionID, body }) =>
    body.permissions !== undefined ? `rules ${sessionID}` : `mode ${sessionID}`,
  );

describe('review mode "per change" (gate on)', () => {
  let store: SessionStore;
  let opencode: FakeOpenCode;
  let writer: MetadataWriter;
  let modes: ReviewModes;
  let rules: PerChangeRules;
  let lines: string[];
  let rejected: { requestID: string; message: string }[];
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
  const start = () => {
    writer = new MetadataWriter(() => (opencode.connected ? opencode : undefined));
    rules = new PerChangeRules({
      store,
      client: () =>
        opencode.connected
          ? {
              agents: () => Promise.resolve(opencode.agentList()),
              config: () => Promise.resolve(structuredClone(opencode.config)),
            }
          : undefined,
      writer,
      broker: {
        rejectByRule: (requestID, message) => {
          rejected.push({ requestID, message });
          return Promise.resolve('approved');
        },
      },
      holds: (id) => modes.perChange(id),
      rootFolder: () => '/work',
      log,
      catalogWaitMs: 20,
      recheckMs: 5,
    });
    rules.onDidFail((ids, reason) => failures.push({ ids, reason }));
    modes = new ReviewModes({
      store,
      writer,
      log,
      defaultMode: () => 'perTask',
      rules,
    });
  };

  beforeEach(() => {
    PER_CHANGE.enabled = true;
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    opencode = new FakeOpenCode(() => store);
    lines = [];
    rejected = [];
    failures = [];
    sessions.length = 0;
  });

  afterEach(() => {
    rules.dispose();
    modes.dispose();
    PER_CHANGE.enabled = false;
  });

  describe('enter and leave (AC-2, AC-3)', () => {
    it('writes the rules and the marker in one PATCH, then the mode; leaving writes the mode, then restores the rules exactly', async () => {
      const own = [rule('shell', 'rm *', 'deny'), rule('edit', 'secret/*', 'deny')];
      add('ses_a', { agent: 'build', permissions: own, metadata: { other: 'kept' } });
      snapshot();
      start();
      // The snapshot has the session with the default mode: nothing to write.
      await flush();
      expect(opencode.patches).toEqual([]);

      expect(await modes.set('ses_a', 'perChange')).toEqual({ ok: true });
      expect(kinds(opencode)).toEqual(['rules ses_a', 'mode ses_a']);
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

    it('F6: a rule another client appended after ours: ours go after it again (its allow asks), and leaving leaves the rules and says so', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      const record = opencode.sessions.get('ses_a');
      const appended = [...(record?.permissions ?? []), rule('edit', 'x', 'allow')] as Rule[];
      await opencode.updateSession('ses_a', { permissions: appended });
      opencode.patches.length = 0;
      await flush();
      // Never an under-hold: the appended allow is followed by ours again.
      const again = editRulesFor([...BUILD, ...appended]);
      expect(kinds(opencode)).toEqual(['rules ses_a']);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([...appended, ...again]);
      expect(editEffect([...BUILD, ...appended, ...again], 'x')).toBe('ask');
      expect(editEffect([...BUILD, ...appended, ...again], 'cfg/a')).toBe('deny');
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toEqual({
        agent: 'build',
        rules: again,
        changed: true,
      });
      opencode.patches.length = 0;
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      await flush();
      expect(kinds(opencode)).toEqual(['mode ses_a']);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual([...appended, ...again]);
      expect(opencode.sessions.get('ses_a')?.metadata?.[MARKER_KEY]).toBeDefined();
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'changed' }]);
    });

    it('F6: a list changed while this window could not write: leaving leaves it and says so', async () => {
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      await modes.set('ses_a', 'perChange');
      opencode.connected = false;
      const changed = [rule('edit', '*', 'allow')];
      await opencode.updateSession('ses_a', { permissions: changed });
      await flush();
      opencode.connected = true;
      opencode.patches.length = 0;
      failures.length = 0;
      expect(await modes.set('ses_a', 'perTask')).toEqual({ ok: true });
      await flush();
      expect(kinds(opencode)).toEqual(['mode ses_a']);
      expect(opencode.sessions.get('ses_a')?.permissions).toEqual(changed);
      expect(failures).toEqual([{ ids: ['ses_a'], reason: 'changed' }]);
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

    it('a session without an agent gets the rules of the config default agent, else of build', async () => {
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

    it('a switch writes 0, 1, 5 and 50 children, each the rules then the mode, parents first', async () => {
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
        expect(order).toHaveLength(2 * (n + 1));
        expect(order.slice(0, 2)).toEqual([`rules ses_p${String(n)}`, `mode ses_p${String(n)}`]);
        for (let i = 0; i < n; i++) {
          const id = `ses_${String(n)}_${String(i)}`;
          expect(order.indexOf(`rules ${id}`) + 1).toBe(order.indexOf(`mode ${id}`));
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
      expect(order).toEqual(Array.from({ length: 11 }, (_, d) => `rules ses_d${String(d)}`));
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
      expect(kinds(opencode).filter((k) => k.startsWith('rules'))).toHaveLength(1001);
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

    it('an agent list read before the catalog loaded (it lacks the config rules) is not used until agent.updated', async () => {
      opencode.config = [
        { type: 'document', info: { permissions: [rule('edit', 'cfg2/*', 'deny')] } },
      ];
      add('ses_a', { agent: 'build' });
      snapshot();
      start();
      // Times out: not written.
      expect((await modes.set('ses_a', 'perChange')).ok).toBe(false);
      // Loaded now: the rules have the config's rule.
      opencode.agents.set('build', [...BUILD, rule('edit', 'cfg2/*', 'deny')]);
      store.applyEvent(ev('agent.updated', {}));
      expect(await modes.set('ses_a', 'perChange')).toEqual({ ok: true });
      expect(opencode.sessions.get('ses_a')?.permissions).toContainEqual(
        rule('edit', 'cfg2/*', 'deny'),
      );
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
    rules.onDidRecord((write) => recorded.push(write.callID));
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
    const written = rules.writtenWithoutReview('ses_a');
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
  it('a stored "perChange" is an unknown value: nothing is held, written or rejected', async () => {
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
    expect(rules.held(store.permission('r1')!)).toBe(false);
    await expect(rules.enter('ses_a')).rejects.toThrow();
    expect(patches).toEqual([]);
    expect(rejectedAny).toBe(false);
    rules.dispose();
    modes.dispose();
  });
});
