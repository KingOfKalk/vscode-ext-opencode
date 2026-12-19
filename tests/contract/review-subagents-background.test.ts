// The task result's subagent sources, part 2: a background subagent after the main session's last
// user turn (P4), a grandchild, n subagents with very large sets (0, 1, n, very large), and a
// subagent's revert committed from another client. SPEC-CHG-10 "How v0.6.0 builds it", FR-CHG-10,
// FR-CHG-11, FR-SUB-07.2; #303, #324; see `review-subagents.test.ts` for the stack.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanUp, sleep } from './harness';
import { afterTool, both, fromUser, notAfterTool, type Reply, type ToolCall } from './mock-llm';
import {
  ask,
  call,
  children,
  childWrites,
  closeReviewStacks,
  parentDone,
  quiet,
  readTask,
  rowRefs,
  waitChildren,
  whoChanged,
  world,
} from './review-tasks';
import { closeStacks, idle, until } from './stack';
import { deepConfig, fromParent, gate, read, requireGit, write } from './subagents';
import { TARGETS } from './versions';

beforeAll(requireGit);

afterEach(async () => {
  closeReviewStacks();
  await closeStacks();
  await cleanUp();
});

describe.each(TARGETS)(
  'OpenCode $version: the sources of a task result, background subagents',
  ({ binary, version }) => {
    // -------------------------------------------------------------------------------------------
    // A background subagent after the main session's last user turn
    // -------------------------------------------------------------------------------------------

    /**
     * The root writes a.ts and calls a subagent, then ends its turn; only then the subagent writes
     * a.ts and c.ts (P4: its writes are in no diff of the root), and its result starts a turn of the
     * root that writes nothing.
     */
    async function background() {
      const w = await world(binary, version, { 'a.ts': 'base\n' });
      const { setup, root, work } = w;
      const release = gate();
      setup.mock.script(
        { kind: 'tools', when: fromParent, calls: [write('a.ts', 'parent\n'), call('BGX')] },
        parentDone,
        ...childWrites(
          'BGX',
          [write('a.ts', 'child\n'), write('c.ts', 'child c\n')],
          release.promise,
        ),
      );
      const turn = await ask(setup, root, 'PARENT');
      const { BGX: child } = await waitChildren(setup, root);
      await until(
        'the root ended its turn',
        () => setup.store.reviewTurn(root, turn)?.open === false,
      );
      // The subagent has not written yet: the root's task is over, the tree is not.
      expect(read(join(work, 'a.ts'))).toBe('parent\n');
      release.open();
      await until('the subagent wrote', () => read(join(work, 'c.ts')) === 'child c\n');
      await quiet(setup, root);
      expect(w.stack.summary.ended(root, w.startedAt)).toBe(true);
      const task = await readTask(w.stack, root);
      return { ...w, child: child!, task };
    }

    // SPEC-CHG-10 AC-3
    it('P4 (AC-3): the changes of a background subagent after the main session’s last turn are rows of their own: c.ts names the subagent only, a.ts both; the root’s range diff has a.ts only, the subagent’s has both; the root waits for review', async () => {
      const { setup, stack, root, child, task } = await background();
      expect(whoChanged(task.view, { [child]: 'child' })).toEqual({
        'a.ts': ['main', 'child'],
        'c.ts': ['child'],
      });
      expect(task.view).toMatchObject({
        unresolved: 2,
        bySubagents: 2,
        subagents: [{ id: child, files: 2 }],
      });
      expect(setup.store.hasFlag(root, 'review')).toBe(true);
      const source = stack.summary.sourceOf(root, task.key, child);
      expect((await stack.manager.listed(root, task.key))?.map((each) => each.path)).toEqual([
        'a.ts',
      ]);
      expect(
        (await stack.manager.listed(child, source?.key ?? ''))?.map((each) => each.path),
      ).toEqual(['a.ts', 'c.ts']);
      const own = await stack.manager.diff(child, source?.key ?? '', 'a.ts', 'compact');
      expect(own?.patch).toContain('-parent');
      expect(own?.patch).toContain('+child');
      // The row of c.ts has the subagent's change only; its Open diff is the subagent's.
      expect(await rowRefs(stack, root, task.key, 'c.ts')).toEqual([
        { session: child, turn: source?.key, path: 'c.ts' },
      ]);
    });

    it('#334 (#333): the subagent deleted, the main session’s revert to before the task restores a.ts and leaves c.ts; Undo revert brings the deleted subagent’s write to a.ts back', async () => {
      const { setup, root, child, task, work } = await background();
      const client = setup.connection.client;
      if (!client) throw new Error('not connected');
      await client.deleteSession(child);
      await until('the subagent is gone', () => setup.store.session(child) === undefined);
      expect(read(join(work, 'a.ts'))).toBe('child\n');
      await client.revertStage(root, task.task.from);
      await until('the revert is staged', () => setup.store.session(root)?.revert !== undefined);
      // The root's step named a.ts: its "before" side is back; the subagent's own c.ts stays (P8).
      expect(read(join(work, 'a.ts'))).toBe('base\n');
      expect(read(join(work, 'c.ts'))).toBe('child c\n');
      await client.revertClear(root);
      await until('the revert is undone', () => setup.store.session(root)?.revert === undefined);
      await until(
        'a.ts holds the subagent’s write again',
        () => read(join(work, 'a.ts')) === 'child\n',
      );
      expect(read(join(work, 'c.ts'))).toBe('child c\n');
    });

    it.each([
      { how: 'row Discard', edit: false, result: 'both files back to before the task' },
      { how: 'Discard all', edit: false, result: 'both files back to before the task' },
      { how: 'row Discard', edit: true, result: 'untouched after a user edit' },
      { how: 'Discard all', edit: true, result: 'the edited file untouched, the other back' },
    ])(
      '$how of a task with a background subagent: $result; each session is told of its own files',
      async ({ how, edit }) => {
        const { setup, stack, root, child, work, task } = await background();
        const source = stack.summary.sourceOf(root, task.key, child);
        if (edit) writeFileSync(join(work, 'a.ts'), 'user\n');
        if (how === 'row Discard') {
          // a.ts: the subagent's reverse first (newest), then the root's.
          await stack.actions.discard(root, await rowRefs(stack, root, task.key, 'a.ts'));
          await stack.actions.discard(root, await rowRefs(stack, root, task.key, 'c.ts'));
        } else {
          await stack.summary.discardAll(root, task.task.from, task.task.to);
        }
        const states = (path: string) => [
          stack.manager.stateOf(root, task.key, path),
          stack.manager.stateOf(child, source?.key ?? '', path),
        ];
        if (edit) {
          expect(read(join(work, 'a.ts'))).toBe('user\n');
          expect(states('a.ts')).toEqual(['unreviewed', 'unreviewed']);
          expect(stack.warned.length + stack.infos.length).toBeGreaterThan(0);
        } else {
          expect(read(join(work, 'a.ts'))).toBe('base\n');
          await until('a.ts is discarded', () =>
            states('a.ts').every((state) => state === 'discarded'),
          );
          expect(stack.warned).toEqual([]);
        }
        expect(read(join(work, 'c.ts'))).toBeNull();
        await until('c.ts is discarded in the subagent', () => states('c.ts')[1] === 'discarded');
        if (!edit) {
          // The main session is told of both files, the subagent of both: its own changes.
          await ask(setup, root, 'NEXT');
          await ask(setup, child, 'MORE');
          await until('both asked', () =>
            ['NEXT', 'MORE'].every((marker) => setup.mock.turns().some(fromUser(marker))),
          );
          for (const marker of ['NEXT', 'MORE']) {
            const text = setup.mock.turns().find(fromUser(marker))?.text ?? '';
            expect(text).toContain('The user discarded your changes to');
            expect(text).toContain('"a.ts"');
          }
          expect(setup.mock.turns().find(fromUser('MORE'))?.text).toContain('"c.ts"');
        }
      },
      120_000,
    );

    it('Accept in the subagent’s own chat resolves its part of the root’s row; the row is resolved once every source of it is', async () => {
      const { setup, stack, root, child, task } = await background();
      const source = stack.summary.sourceOf(root, task.key, child);
      // c.ts has the subagent as its only source: its Accept in the subagent’s chat resolves the row.
      await stack.actions.accept(child, [{ turn: source?.key ?? '', path: 'c.ts' }]);
      await until('the row is accepted', () =>
        stack.summary
          .view(root, { task: task.task, key: task.key })
          .files.some((row) => row.path === 'c.ts' && row.state === 'accepted'),
      );
      // a.ts has the root as a source too: accepted in the subagent only, it stays open.
      await stack.actions.accept(child, [{ turn: source?.key ?? '', path: 'a.ts' }]);
      await until(
        'a.ts is accepted by the subagent',
        () => stack.manager.stateOf(child, source?.key ?? '', 'a.ts') === 'accepted',
      );
      expect(stack.summary.view(root, { task: task.task, key: task.key }).unresolved).toBe(1);
      expect(setup.store.hasFlag(root, 'review')).toBe(true);
      await stack.actions.accept(root, await rowRefs(stack, root, task.key, 'a.ts'));
      await until('the task is resolved', () => !setup.store.hasFlag(root, 'review'));
    });

    // -------------------------------------------------------------------------------------------
    // A grandchild
    // -------------------------------------------------------------------------------------------

    it.each([
      { when: 'after the root and its subagent ended their steps', during: false },
      { when: 'during a step of the root', during: true },
    ])(
      'a grandchild writes z.ts $when: the task names it as a source (its subagent, which changed nothing, is none); the root is a source of the row only if its step ran then; Discard takes z.ts out and tells the grandchild',
      async ({ during }) => {
        const w = await world(binary, version, { 'a.ts': 'base\n' }, deepConfig(2));
        const { setup, stack, root, work } = w;
        const release = gate();
        const started = join(setup.sandbox.root, 'started.flag');
        const go = join(setup.sandbox.root, 'go.flag');
        setup.mock.script(
          { kind: 'tools', when: fromParent, calls: [call('LVL1X')] },
          {
            kind: 'tools',
            when: both(fromUser('LVL1X'), notAfterTool),
            calls: [call('LVL2X')],
          },
          ...childWrites('LVL2X', [write('z.ts', 'grand\n')], release.promise),
          ...(during
            ? ([
                {
                  kind: 'tools',
                  when: both(fromUser('PARENT'), afterTool),
                  calls: [
                    {
                      name: 'shell',
                      args: {
                        command: `touch ${started} && while [ ! -f ${go} ]; do sleep 0.1; done`,
                      },
                    },
                  ],
                },
              ] as Reply[])
            : []),
        );
        await ask(setup, root, 'PARENT');
        const { LVL1X: child } = await waitChildren(setup, root);
        const { LVL2X: grand } = await waitChildren(setup, root, 2);
        const busy = (id: string) => setup.store.serverStatus(id) !== 'idle';
        if (during) {
          await until('the root works in its shell', () => existsSync(started));
          await until(
            'only the root and the grandchild work',
            () => busy(root) && !busy(child!) && busy(grand!),
          );
          release.open();
          await until('z.ts', () => read(join(work, 'z.ts')) === 'grand\n');
          writeFileSync(go, '');
        } else {
          // The subagent's result may start a turn of the root after the subagent ends: the root is
          // idle for a moment before it. Released then, the grandchild's write fell into the step
          // of that turn, so the root's range listed z.ts too (seen in CI, also on main). So the
          // root and the subagent must stay idle, their turns closed, for a while first.
          let since = 0;
          await until('only the grandchild works, for 2 s', () => {
            const still =
              !busy(root) &&
              !busy(child!) &&
              busy(grand!) &&
              [root, child!].every((id) => setup.store.reviewTurns(id).every((turn) => !turn.open));
            if (!still) {
              since = 0;
              return false;
            }
            since ||= Date.now();
            return Date.now() - since >= 2000;
          });
          release.open();
        }
        await until('z.ts', () => read(join(work, 'z.ts')) === 'grand\n');
        await quiet(setup, root);
        expect(stack.summary.ended(root, w.startedAt)).toBe(true);
        const task = await readTask(stack, root);
        expect(whoChanged(task.view, { [grand!]: 'grand' })).toEqual({
          'z.ts': during ? ['main', 'grand'] : ['grand'],
        });
        expect(task.view.subagents).toMatchObject([{ id: grand, files: 1 }]);
        expect(stack.summary.sourceOf(root, task.key, grand!)).toBeDefined();
        expect(stack.summary.sourceOf(root, task.key, child!)).toBeUndefined();
        const source = stack.summary.sourceOf(root, task.key, grand!);
        expect(
          (await stack.manager.diff(grand!, source?.key ?? '', 'z.ts', 'whole'))?.patch,
        ).toContain('+grand');
        await stack.actions.discard(root, await rowRefs(stack, root, task.key, 'z.ts'));
        expect(read(join(work, 'z.ts'))).toBeNull();
        await until(
          'z.ts is discarded in the grandchild',
          () => stack.manager.stateOf(grand!, source?.key ?? '', 'z.ts') === 'discarded',
        );
        expect(stack.warned).toEqual([]);
        // The grandchild is told; so is the main session. The subagent between them changed nothing.
        await ask(setup, grand!, 'MORE');
        await until('asked', () => setup.mock.turns().some(fromUser('MORE')));
        expect(setup.mock.turns().find(fromUser('MORE'))?.text).toContain('"z.ts"');
      },
      120_000,
    );

    // -------------------------------------------------------------------------------------------
    // Two subagents that work at the same time
    // -------------------------------------------------------------------------------------------

    it('two background subagents that work at the same time: the diff of a step is the working copy’s change during it, so the later one lists the other’s file too; Discard of that row takes the file out once, and every state is set', async () => {
      const w = await world(binary, version, { 'a.ts': 'base\n' });
      const { setup, stack, root, work } = w;
      const first = gate();
      const second = gate();
      setup.mock.script(
        { kind: 'tools', when: fromParent, calls: [call('CAX'), call('CBX')] },
        parentDone,
        ...childWrites('CAX', [write('fa.ts', 'A\n')], first.promise),
        ...childWrites('CBX', [write('fb.ts', 'B\n')], second.promise),
      );
      const turn = await ask(setup, root, 'PARENT');
      const ids = await waitChildren(setup, root, 2);
      await until(
        'the root ended its turn',
        () => setup.store.reviewTurn(root, turn)?.open === false,
      );
      // CAX writes and ends while CBX's step, which started before, still runs.
      first.open();
      await until(
        'CAX wrote and ended',
        () => read(join(work, 'fa.ts')) !== null && idle(setup, ids.CAX!)(),
      );
      // The result turn of CAX in the root is over: only CBX works, so no step but its own sees its file.
      await until(
        'only CBX works',
        () =>
          [root, ...setup.store.descendants(root).map((each) => each.id)]
            .filter((id) => setup.store.serverStatus(id) !== 'idle')
            .join() === ids.CBX,
      );
      await sleep(500);
      second.open();
      await until(
        'CBX wrote and ended',
        () => read(join(work, 'fb.ts')) !== null && idle(setup, ids.CBX!)(),
      );
      await quiet(setup, root);
      expect(stack.summary.ended(root, w.startedAt)).toBe(true);
      const task = await readTask(stack, root);
      const by = Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, name]));
      // The sources are in the order their first turns started, which the test does not fix.
      const who = Object.fromEntries(
        Object.entries(whoChanged(task.view, by)).map(([path, names]) => [path, names.toSorted()]),
      );
      expect(who).toEqual({ 'fa.ts': ['CAX', 'CBX'], 'fb.ts': ['CBX'] });
      expect(task.view.subagents?.map((each) => [by[each.id], each.files]).toSorted()).toEqual([
        ['CAX', 1],
        ['CBX', 2],
      ]);
      const refs = await rowRefs(stack, root, task.key, 'fa.ts');
      expect(refs).toHaveLength(2);
      await stack.actions.discard(root, refs);
      expect(stack.warned).toEqual([]);
      expect(read(join(work, 'fa.ts'))).toBeNull();
      expect(read(join(work, 'fb.ts'))).toBe('B\n');
      for (const ref of refs) {
        await until(
          'fa.ts is discarded in both sessions',
          () => stack.manager.stateOf(ref.session ?? root, ref.turn, 'fa.ts') === 'discarded',
        );
      }
      await stack.summary.discardAll(root, task.task.from, task.task.to);
      expect(read(join(work, 'fb.ts'))).toBeNull();
      expect(stack.warned).toEqual([]);
    });

    // -------------------------------------------------------------------------------------------
    // 0, 1, n, very large
    // -------------------------------------------------------------------------------------------

    it('n subagents (6 over 6 user turns, more than the 4 reads at a time) and very large sets: a subagent that changed nothing is no source, one writes a 200,000 character line, one 300 files at once; the result lists every file once with its subagent, and Discard all takes every one out', async () => {
      const w = await world(binary, version, { 'a.ts': 'base\n' });
      const { setup, stack, root, work } = w;
      const names = ['N1X', 'N2X', 'N3X', 'N4X', 'N5X', 'N6X'];
      const wide = `${'x'.repeat(200_000)}\n`;
      const many: ToolCall = {
        name: 'shell',
        args: { command: 'mkdir -p big && for i in $(seq 1 300); do echo $i > big/b$i.txt; done' },
      };
      // One user turn each, the next only once the subagent has ended, and it writes only once no other
      // session works: a step lists every change in the working copy during it, so sessions that ran
      // together would list each other's files.
      const gates = names.map(() => gate());
      setup.mock.script(
        ...names.flatMap((name, index): Reply[] => [
          {
            kind: 'tools',
            when: both(fromUser(`TURN${String(index + 1)}X`), notAfterTool),
            calls: [call(name), ...(index === 0 ? [call('N0X')] : [])],
          },
          {
            kind: 'text',
            when: both(fromUser(`TURN${String(index + 1)}X`), afterTool),
            text: `Turn ${String(index + 1)} done.`,
          },
          ...childWrites(
            name,
            [
              write(`f${String(index + 1)}.ts`, `${name}\n`),
              ...(name === 'N1X' ? [write('wide.txt', wide)] : []),
              ...(name === 'N6X' ? [many] : []),
            ],
            gates[index]!.promise,
          ),
        ]),
        { kind: 'text', when: fromUser('N0X'), text: 'Nothing to change.' },
      );
      for (const [index, name] of names.entries()) {
        await ask(setup, root, `TURN${String(index + 1)}X`);
        const ids = await waitChildren(setup, root, index + 2);
        const working = () =>
          [root, ...setup.store.descendants(root).map((each) => each.id)].filter(
            (id) => setup.store.serverStatus(id) !== 'idle',
          );
        await until(`only ${name} works`, () => working().join() === ids[name]);
        gates[index]?.open();
        const last = name === 'N6X' ? 'big/b300.txt' : `f${String(index + 1)}.ts`;
        await until(`${name} wrote`, () => read(join(work, last)) !== null);
        await quiet(setup, root, 800);
      }
      const ids = children(setup, root);
      expect(Object.keys(ids).toSorted()).toEqual(['N0X', ...names]);
      expect(stack.summary.ended(root, w.startedAt)).toBe(true);
      const task = await readTask(stack, root, 60_000);
      expect(task.task.to).toBeDefined();
      const by = Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, name]));
      const who = whoChanged(task.view, by);
      expect(Object.keys(who)).toHaveLength(6 + 1 + 300);
      // The root's range of 6 user turns lists what the working copy got between them, whoever wrote
      // it; what a subagent wrote after the last user turn is its own.
      expect(who['f1.ts']).toEqual(['main', 'N1X']);
      expect(who['f5.ts']).toEqual(['main', 'N5X']);
      expect(who['wide.txt']).toEqual(['main', 'N1X']);
      expect(who['f6.ts']).toEqual(['N6X']);
      expect(who['big/b1.txt']).toEqual(['N6X']);
      expect(who['big/b300.txt']).toEqual(['N6X']);
      expect(task.view.subagents?.map((each) => each.id).toSorted()).toEqual(
        names.map((name) => ids[name]!).toSorted(),
      );
      expect(task.view.subagents?.find((each) => each.id === ids.N6X)?.files).toBe(301);
      expect(task.view.subagents?.find((each) => each.id === ids.N1X)?.files).toBe(2);
      expect(task.view.unresolved).toBe(307);
      expect(stack.summary.sourceOf(root, task.key, ids.N0X!)).toBeUndefined();
      await stack.summary.discardAll(root, task.task.from, task.task.to);
      expect(stack.warned).toEqual([]);
      expect(stack.infos.at(-1)).toContain('307 files discarded');
      for (const path of ['f1.ts', 'f6.ts', 'wide.txt', 'big/b1.txt', 'big/b300.txt']) {
        expect(read(join(work, path))).toBeNull();
      }
      expect(read(join(work, 'a.ts'))).toBe('base\n');
    }, 180_000);

    // -------------------------------------------------------------------------------------------
    // A subagent's committed revert
    // -------------------------------------------------------------------------------------------

    it('a subagent’s revert committed from another client: its range answers 404 and reads as unavailable, the source keeps the task open (one file) and its rows go; Accept all takes it as resolved', async () => {
      const { setup, stack, root, child, task, work } = await background();
      const client = setup.connection.client;
      if (!client) throw new Error('not connected');
      const source = stack.summary.sourceOf(root, task.key, child);
      const first = setup.store.reviewTurns(child)[0]?.id ?? '';
      await client.revertStage(child, first);
      await client.revertCommit(child);
      await until(
        'the subagent’s messages are gone',
        () => setup.store.messages(child).length === 0,
      );
      expect(read(join(work, 'c.ts'))).toBeNull();
      // OpenCode no longer has the message the range starts at.
      await expect(client.sessionDiff(child, { from: first })).rejects.toMatchObject({
        status: 404,
      });
      expect(source).toBeDefined();
      await until(
        'the subagent’s range is unavailable',
        () => stack.manager.changes(child, source?.key ?? '')?.state === 'unavailable',
      );
      // Its rows are gone, but the task is not resolved: the source counts as one open file.
      const view = stack.summary.view(root, { task: task.task, key: task.key });
      expect(view.files.map((row) => row.path)).toEqual(['a.ts']);
      expect(view).toMatchObject({ unresolved: 2, moreChanges: 1 });
      expect(setup.store.hasFlag(root, 'review')).toBe(true);
      await stack.summary.acceptAll(root, task.task.from, task.task.to);
      await until('the task is resolved', () => !setup.store.hasFlag(root, 'review'));
    });
  },
);
