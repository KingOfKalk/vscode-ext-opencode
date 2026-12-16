// Interrupted sessions (SPEC-INST-07) and Stop and Restart (SPEC-INST-08) against the released
// OpenCode binaries and the mock LLM: the extension's own stack (stack.ts) with the session
// recovery, the real instance manager and spawn, and the chat actions. Turns are told apart by the
// order of what reaches the store, never by timing.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CONTINUE_PROMPT } from '../../src/chat/actions';
import { cleanUp } from './harness';
import { afterTool, both, fromUser, notAfterTool, TITLE, type ToolCall } from './mock-llm';
import { closeStacks, connect, idle, newSession, type Setup, until } from './stack';
import { atLeast, TARGETS } from './versions';

const subagentCall = (prompt: string): ToolCall => ({
  name: 'subagent',
  args: { agent: 'general', description: 'Child task', prompt },
});

/** Kills the instance (SIGKILL) and waits until the manager's restart is connected. */
async function kill(setup: Setup, before?: () => void): Promise<void> {
  const { manager, connection } = setup;
  const first = manager.instance;
  if (!first?.pid) throw new Error('no instance');
  process.kill(first.pid, 'SIGKILL');
  await first.exited;
  before?.();
  await until(
    'the new instance is connected',
    () => manager.instance !== first && connection.state === 'connected',
    30_000,
  );
}

/** The first snapshot of the newest instance was checked: one more "Sessions interrupted" line. */
const checked = (setup: Setup, count: number) =>
  until(
    'the first snapshot of the new instance was checked',
    () =>
      setup.lines.filter((line) => line.startsWith('info Sessions interrupted')).length >= count,
  );

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

describe.each(TARGETS)(
  'OpenCode $version: interrupted sessions, Stop and Restart',
  ({ binary, version }) => {
    it('SPEC-INST-07 AC-1–3: a kill during a turn marks the session interrupted after the restart; Continue makes it work again', async () => {
      const setup = await connect(binary, version);
      const { store, mock, connection, manager, recovery, actions, lines } = setup;
      const [cut, calm] = [await newSession(setup), await newSession(setup)];
      mock.script(
        { kind: 'hang', when: fromUser('WORK') },
        { kind: 'text', when: fromUser('CALM'), text: 'Done.' },
      );
      // `calm` has a completed turn: its record has `time.idle` after `time.busy`.
      await connection.client?.prompt(calm, { text: 'CALM' });
      await until('the calm turn ended', idle(setup, calm));
      const calmTime = store.session(calm)?.time;
      expect(calmTime?.busy).toBeDefined();
      expect(calmTime?.idle ?? 0).toBeGreaterThanOrEqual(calmTime?.busy ?? Infinity);
      await connection.client?.prompt(cut, { text: 'WORK' });
      await until('the model was asked', () => mock.turns().some(fromUser('WORK')));
      await until('the running set has the session', () => recovery.runningIds.includes(cut));
      // The title comes while the turn works (the integration test relies on it).
      await until('the session has its title', () => store.session(cut)?.title === TITLE);
      const first = manager.instance;
      if (!first?.pid) throw new Error('no instance');

      process.kill(first.pid, 'SIGKILL');
      await first.exited;
      // The manager restarts it (SPEC-INST-06); the first snapshot of the new instance marks it.
      await until(
        'the new instance is connected',
        () => manager.instance !== first && connection.state === 'connected',
        30_000,
      );
      await until(
        'the session shows Interrupted',
        () => store.displayStatus(cut) === 'interrupted',
      );
      // AC-1: only the session that worked; the other one keeps its status.
      expect(store.displayStatus(calm)).toBe('done');
      expect(store.hasFlag(calm, 'interrupted')).toBe(false);
      expect(lines).toContain('info Sessions interrupted when OpenCode ended: 1');
      expect(await connection.client?.activeSessions()).toEqual({});

      // AC-3: Continue sends its prompt; the session works again, the flag is gone.
      mock.script({ kind: 'hang', when: fromUser(CONTINUE_PROMPT) });
      expect(await actions.continueInterrupted(cut)).toEqual({ ok: true });
      await until('the continued turn asked the model', () =>
        mock.turns().some(fromUser(CONTINUE_PROMPT)),
      );
      await until('the session works', () => store.displayStatus(cut) === 'working');
      expect(store.hasFlag(cut, 'interrupted')).toBe(false);
      // Continue again refuses: the session is no longer interrupted.
      expect((await actions.continueInterrupted(cut)).ok).toBe(false);
      mock.release();
    });

    it('SPEC-INST-07: a reject without a message ends the turn as a cancel, never as interrupted, also after a restart', async () => {
      const setup = await connect(binary, version);
      const { store, mock, connection, recovery, sandbox, manager } = setup;
      // Reading `.env` asks (2.4.x default).
      writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
      const id = await newSession(setup);
      mock.script({
        kind: 'tools',
        when: both(fromUser('RUN'), notAfterTool),
        calls: [{ name: 'read', args: { path: '.env' } }],
      });
      await connection.client?.prompt(id, { text: 'RUN' });
      await until('the running set has the session', () => recovery.runningIds.includes(id));
      await until('the permission is asked', () => store.permissions().length === 1);
      const request = store.permissions()[0];
      if (!request) throw new Error('no request');
      await connection.client?.replyPermission(id, request.id, { decision: 'reject' });
      await until('the turn ended', () => store.serverStatus(id) === 'idle');
      expect(store.session(id)?.outcome).toBe('interrupted');
      expect(store.displayStatus(id)).toBe('cancelled');
      await until('the running set is empty', () => recovery.runningIds.length === 0);
      // Up to 2.4.4 OpenCode writes neither `time.idle` nor `outcome` for this turn: its record
      // looks like a cut-off turn. The stopped set has it, so after a restart (the running set is
      // empty, only the fallback could mark it) the session is not interrupted and shows idle.
      // From 2.4.5 on the turn settles as a user stop and writes `time.idle` and the outcome
      // (#427): after the restart it is not interrupted either and still shows "Cancelled".
      await until('the stopped set has the session', () => recovery.stoppedIds.has(id));
      await manager.restart();
      await until('connected to the new instance', () => connection.state === 'connected', 30_000);
      await checked(setup, 2);
      const record = store.session(id);
      expect(record?.time.busy).toBeDefined();
      if (atLeast(version, '2.4.5')) {
        expect(record?.time.idle).toBeGreaterThanOrEqual(record?.time.busy ?? Infinity);
        expect(record?.outcome).toBe('interrupted');
      } else {
        expect(record?.time.idle).toBeUndefined();
        expect(record?.outcome).toBeUndefined();
      }
      expect(store.hasFlag(id, 'interrupted')).toBe(false);
      expect(store.displayStatus(id)).toBe(atLeast(version, '2.4.5') ? 'cancelled' : 'idle');
    });

    it('SPEC-INST-07: the running set lost (an empty stored set), the fallback still marks the root that worked', async () => {
      const setup = await connect(binary, version);
      const { store, mock, connection, lines } = setup;
      const id = await newSession(setup);
      mock.script({ kind: 'hang', when: fromUser('WORK') });
      await connection.client?.prompt(id, { text: 'WORK' });
      await until('the model was asked', () => mock.turns().some(fromUser('WORK')));
      await until('the session works', () => store.serverStatus(id) !== 'idle');
      await kill(setup, () => setup.forgetStoredSets());
      expect(setup.recovery.runningIds).toEqual([]);
      await until('the session shows Interrupted', () => store.displayStatus(id) === 'interrupted');
      expect(lines).toContain('info Sessions interrupted when OpenCode ended: 1');
    });

    it('SPEC-INST-07: a subagent that worked is marked through the running set (the fallback reads roots only); its idle parent is not', async () => {
      const setup = await connect(binary, version);
      const { store, mock, connection, recovery } = setup;
      const parent = await newSession(setup);
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), notAfterTool),
          calls: [subagentCall('CHILD')],
        },
        { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started.' },
        { kind: 'hang', when: fromUser('CHILD') },
      );
      await connection.client?.prompt(parent, { text: 'PARENT' });
      await until('the subagent asked the model', () => mock.turns().some(fromUser('CHILD')));
      await until('the parent turn ended', idle(setup, parent));
      const child = store.descendants(parent)[0]?.id;
      if (!child) throw new Error('no subagent');
      await until(
        'the running set has the subagent only',
        () => recovery.runningIds.includes(child) && !recovery.runningIds.includes(parent),
      );
      await kill(setup);
      await until(
        'the subagent shows Interrupted',
        () => store.displayStatus(child) === 'interrupted',
      );
      expect(store.hasFlag(parent, 'interrupted')).toBe(false);
      // Continue is the main session's; the subagent refuses it.
      expect((await setup.actions.continueInterrupted(child)).ok).toBe(false);
    });

    it('SPEC-INST-08 AC-2: Restart with 2 working sessions cancels both before the process ends; none shows Interrupted', async () => {
      const setup = await connect(binary, version);
      const { store, mock, connection, manager, lines } = setup;
      const ids = [await newSession(setup), await newSession(setup)];
      mock.script({ kind: 'hang', when: fromUser('ONE') }, { kind: 'hang', when: fromUser('TWO') });
      await connection.client?.prompt(ids[0] ?? '', { text: 'ONE' });
      await connection.client?.prompt(ids[1] ?? '', { text: 'TWO' });
      await until(
        'both asked the model',
        () => mock.turns().some(fromUser('ONE')) && mock.turns().some(fromUser('TWO')),
      );
      await until('both work', () => store.workingSessions().length === 2);
      const first = manager.instance;
      if (!first) throw new Error('no instance');
      // The order: each turn ends while the first instance still runs.
      const endedWhileRunning: string[] = [];
      const watch = store.onDidChange(() => {
        for (const id of ids) {
          if (
            store.session(id)?.outcome === 'interrupted' &&
            manager.instance === first &&
            !endedWhileRunning.includes(id)
          ) {
            endedWhileRunning.push(id);
          }
        }
      });
      const next = await manager.restart();
      watch.dispose();
      expect(endedWhileRunning.sort()).toEqual([...ids].sort());
      expect(next).toBeDefined();
      expect(next).not.toBe(first);
      await until('connected to the new instance', () => connection.state === 'connected', 30_000);
      await until(
        'the first snapshot of the new instance was checked',
        () => lines.filter((line) => line.startsWith('info Sessions interrupted')).length >= 2,
      );
      expect(lines).toContain('info Sessions interrupted when OpenCode ended: 0');
      for (const id of ids) {
        expect(store.displayStatus(id)).toBe('cancelled');
        expect(store.hasFlag(id, 'interrupted')).toBe(false);
      }
      expect(await connection.client?.activeSessions()).toEqual({});
    });

    it('SPEC-INST-08: Stop ends the process; Stopped; a use starts it again', async () => {
      const setup = await connect(binary, version);
      const { manager, connection } = setup;
      const first = manager.instance;
      if (!first) throw new Error('no instance');
      await manager.stop();
      expect(manager.state).toBe('stopped');
      const exit = await first.exited;
      expect(exit).toBeDefined();
      await until('not connected', () => connection.state !== 'connected');
      const next = await manager.start();
      expect(next?.pid).not.toBe(first.pid);
      await until('connected again', () => connection.state === 'connected', 30_000);
    });
  },
);
