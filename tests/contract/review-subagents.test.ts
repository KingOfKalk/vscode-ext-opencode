// The task result's subagent sources, part 1: the main session and a foreground subagent write the
// same file (P8: its write is in the main session's range diff too). SPEC-CHG-10 "How v0.6.0 builds
// it", FR-CHG-10, FR-CHG-11, FR-SUB-07.2; #303, #324. The extension's own stack on the released
// OpenCode binaries and the mock LLM: the review manager, the task results (`TaskResults`) and
// Discard on real files (`review-tasks.ts`). What the unit tests of #320 fake, OpenCode answers
// here. Every task starts in a fresh Git repository (OpenCode's snapshots run `git`).
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanUp } from './harness';
import { both, afterTool, fromUser } from './mock-llm';
import {
  ask,
  call,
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
import { fromParent, gate, read, requireGit, write } from './subagents';
import { TARGETS } from './versions';

beforeAll(requireGit);

afterEach(async () => {
  closeReviewStacks();
  await closeStacks();
  await cleanUp();
});

describe.each(TARGETS)(
  'OpenCode $version: the sources of a task result, a foreground subagent',
  ({ binary, version }) => {
    // -------------------------------------------------------------------------------------------
    // The main session and a foreground subagent write the same file (P8)
    // -------------------------------------------------------------------------------------------

    /**
     * The root writes a.ts and calls a subagent; while the root's next step runs (a shell call that
     * waits), the subagent writes a.ts and b.ts. The root's range diff has both of the subagent's
     * files (P8), so the patches of a.ts overlap: the root's is `-base +child`, the subagent's
     * `-parent +child`.
     */
    async function foreground() {
      const w = await world(binary, version, { 'a.ts': 'base\n' });
      const { setup, root, work } = w;
      const release = gate();
      const started = join(setup.sandbox.root, 'started.flag');
      const go = join(setup.sandbox.root, 'go.flag');
      setup.mock.script(
        {
          kind: 'tools',
          when: fromParent,
          calls: [write('a.ts', 'parent\n'), call('FGX')],
        },
        ...childWrites(
          'FGX',
          [write('a.ts', 'child\n'), write('b.ts', 'child b\n')],
          release.promise,
        ),
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), afterTool),
          calls: [
            {
              name: 'shell',
              args: { command: `touch ${started} && while [ ! -f ${go} ]; do sleep 0.1; done` },
            },
          ],
        },
        parentDone,
      );
      await ask(setup, root, 'PARENT');
      await until('the root runs its second step', () => existsSync(started));
      const { FGX: child } = await waitChildren(setup, root);
      release.open();
      await until(
        'the subagent wrote and ended',
        () => read(join(work, 'b.ts')) === 'child b\n' && idle(setup, child!)(),
      );
      writeFileSync(go, '');
      await quiet(setup, root);
      expect(w.stack.summary.ended(root, w.startedAt)).toBe(true);
      const task = await readTask(w.stack, root);
      return { ...w, child: child!, task };
    }

    it('P8 (AC-1): one row per file names the main session and the subagent; each has its own diff of it, the root’s from the file before the task, the subagent’s from the root’s write; Open all and Open diff take the root’s set first', async () => {
      const { stack, root, child, task } = await foreground();
      expect(whoChanged(task.view, { [child]: 'child' })).toEqual({
        'a.ts': ['main', 'child'],
        'b.ts': ['main', 'child'],
      });
      expect(task.view).toMatchObject({
        state: 'ready',
        unresolved: 2,
        bySubagents: 2,
        subagents: [{ id: child, files: 2 }],
      });
      // The `source` query of a diff: the subagent's own set, a source of the task only.
      const source = stack.summary.sourceOf(root, task.key, child);
      expect(source?.sessionID).toBe(child);
      expect(stack.summary.sourceOf(root, task.key, 'ses_unknown')).toBeUndefined();
      expect(stack.summary.sourceOf(root, 'msg_unknown', child)).toBeUndefined();
      const main = await stack.manager.diff(root, task.key, 'a.ts', 'compact');
      expect(main?.patch).toContain('-base');
      expect(main?.patch).toContain('+child');
      expect(main?.patch).not.toContain('parent');
      const own = await stack.manager.diff(child, source?.key ?? '', 'a.ts', 'compact');
      expect(own?.patch).toContain('-parent');
      expect(own?.patch).toContain('+child');
      expect(own?.patch).not.toContain('base');
      expect(
        (await stack.manager.diff(child, source?.key ?? '', 'b.ts', 'whole'))?.patch,
      ).toContain('+child b');
      expect(stack.summary.sources(root, task.key).map((each) => each.sessionID)).toEqual([
        root,
        child,
      ]);
      // The row's refs: the root first, then the subagent, each in its own session and key.
      expect(await rowRefs(stack, root, task.key, 'a.ts')).toEqual([
        { turn: task.key, path: 'a.ts' },
        { session: child, turn: source?.key, path: 'a.ts' },
      ]);
    });

    it.each([
      { how: 'row Discard', clean: true, result: 'back to before the task' },
      { how: 'Discard all', clean: true, result: 'back to before the task' },
      { how: 'row Discard', clean: false, result: 'untouched after a user edit' },
      { how: 'Discard all', clean: false, result: 'untouched after a user edit' },
    ])(
      '$how of the file both sessions wrote: $result (P8 overlap of the main session’s and the subagent’s patch: all or nothing, never half)',
      async ({ how, clean }) => {
        const { setup, stack, root, child, work, task } = await foreground();
        const source = stack.summary.sourceOf(root, task.key, child);
        if (!clean) writeFileSync(join(work, 'a.ts'), 'user\n');
        if (how === 'row Discard') {
          await stack.actions.discard(root, await rowRefs(stack, root, task.key, 'a.ts'));
        } else {
          await stack.summary.discardAll(root, task.task.from, task.task.to);
          expect(stack.asked).toHaveLength(1);
        }
        const states = (path: string) => [
          stack.manager.stateOf(root, task.key, path),
          stack.manager.stateOf(child, source?.key ?? '', path),
        ];
        if (clean) {
          // The root's reverse alone gives the file before the task: both writes are out at once.
          expect(read(join(work, 'a.ts'))).toBe('base\n');
          await until('a.ts is discarded in both sessions', () =>
            states('a.ts').every((state) => state === 'discarded'),
          );
          expect(stack.warned).toEqual([]);
        } else {
          // A user's edit: the plan does not apply cleanly, so nothing is written, no state set.
          expect(read(join(work, 'a.ts'))).toBe('user\n');
          expect(states('a.ts')).toEqual(['unreviewed', 'unreviewed']);
          if (how === 'row Discard') {
            expect(stack.warned).toEqual([
              'a.ts is not discarded: the changes of the sessions of this task to it overlap.',
            ]);
          }
        }
        if (how === 'Discard all') {
          // b.ts: the file does not exist before the task; both patches say so.
          expect(read(join(work, 'b.ts'))).toBeNull();
          await until('b.ts is discarded in both sessions', () =>
            states('b.ts').every((state) => state === 'discarded'),
          );
          expect(stack.infos.at(-1)).toContain(
            clean ? '2 files discarded' : '1 file discarded, 1 not discarded: a.ts',
          );
        } else {
          expect(read(join(work, 'b.ts'))).toBe('child b\n');
          expect(states('b.ts')).toEqual(['unreviewed', 'unreviewed']);
        }
        // The note goes to the main session and to the subagent whose change went.
        if (clean) {
          const note = 'The user discarded your changes to';
          await ask(setup, root, 'NEXT');
          await until('the next request', () => setup.mock.turns().some(fromUser('NEXT')));
          expect(setup.mock.turns().find(fromUser('NEXT'))?.text).toContain(note);
        }
      },
      120_000,
    );

    it('Accept of the row writes each session’s own state: the subagent’s in its own metadata, so Accept all of the task resolves both and the flag goes', async () => {
      const { setup, stack, root, child, task } = await foreground();
      const source = stack.summary.sourceOf(root, task.key, child);
      expect(setup.store.hasFlag(root, 'review')).toBe(true);
      await stack.actions.accept(root, await rowRefs(stack, root, task.key, 'a.ts'));
      await until('a.ts is accepted in both sessions', () =>
        [
          stack.manager.stateOf(root, task.key, 'a.ts'),
          stack.manager.stateOf(child, source?.key ?? '', 'a.ts'),
        ].every((state) => state === 'accepted'),
      );
      expect(stack.manager.stateOf(child, source?.key ?? '', 'b.ts')).toBe('unreviewed');
      expect(stack.summary.view(root, { task: task.task, key: task.key }).unresolved).toBe(1);
      await stack.summary.acceptAll(root, task.task.from, task.task.to);
      await until('the task is resolved', () => !setup.store.hasFlag(root, 'review'));
      expect(stack.summary.view(root, { task: task.task, key: task.key }).unresolved).toBe(0);
    });
  },
);
