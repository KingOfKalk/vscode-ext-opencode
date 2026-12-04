// Interrupted sessions (SPEC-INST-07) and Stop and Restart (SPEC-INST-08) against the released
// OpenCode binaries and the mock LLM: the extension's own stack (stack.ts) with the session
// recovery, the real instance manager and spawn, and the chat actions. Turns are told apart by the
// order of what reaches the store, never by timing.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CONTINUE_PROMPT } from '../../src/chat/actions';
import { cleanUp } from './harness';
import { both, fromUser, notAfterTool, TITLE } from './mock-llm';
import { closeStacks, connect, newSession, until } from './stack';
import { TARGETS } from './versions';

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
      mock.script({ kind: 'hang', when: fromUser('WORK') });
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
      expect(store.displayStatus(calm)).toBe('idle');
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

    it('SPEC-INST-07: a reject without a message ends the turn as a cancel, never as interrupted', async () => {
      const setup = await connect(binary, version);
      const { store, mock, connection, recovery, sandbox } = setup;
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
