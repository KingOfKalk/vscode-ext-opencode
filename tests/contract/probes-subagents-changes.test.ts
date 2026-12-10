// Probes for the subagent work of v0.6.0 (#297, part of #17), part 4: the changes of children (P8);
// see `probes-subagents.test.ts`. OpenCode's snapshots run `git` and only work inside a Git
// repository, so every probe starts in a fresh one.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanUp, eventually, executionEnd, prompt, sleep } from './harness';
import {
  afterTool,
  both,
  fromUser,
  notAfterTool,
  type Reply,
  subagentCall,
  type ToolCall,
} from './mock-llm';
import {
  asked,
  childrenOf,
  deepConfig,
  diffOf,
  fromParent,
  gate,
  LAG,
  messages,
  onlyWorking,
  read,
  repo,
  requireGit,
  settle,
  startWorld,
  stepFiles,
  userIds,
  waitChildren,
  write,
} from './subagents';
import { TARGETS } from './versions';

afterEach(cleanUp);

beforeAll(requireGit);

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  const start = (config: Record<string, unknown> = {}) => startWorld(binary, config);

  // ---------------------------------------------------------------------------------------------
  // P8: the changes of children
  // ---------------------------------------------------------------------------------------------

  describe('P8 (SPEC-CHG-10, FR-CHG-11, FR-SUB-07.2): the changes of children', () => {
    it("a background child that writes `a.ts` and `b.ts` after the parent's turn: its own diff has both (while it has not written yet, `[]`), `from` and `from`+`to` with its first user message give the same, its `step.ended.files` name them, the parent's diff and steps have nothing, and a message ID of the other session is 404 on either route", async () => {
      const { mock, sandbox, instance, stream, parent } = await start();
      repo(sandbox.work, { 'a.ts': 'base\n' });
      const release = gate();
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X')] },
        {
          kind: 'tools',
          when: both(fromUser('CH1X'), notAfterTool),
          calls: [write('a.ts', 'child a\n'), write('b.ts', 'child b\n')],
          after: release.promise,
        },
        { kind: 'text', when: both(fromUser('CH1X'), afterTool), text: 'Child done.' },
      );
      const from = stream.mark();
      const user = (await prompt(instance, parent, { text: 'PARENT' })).id as string;
      await executionEnd(stream, parent, { from });
      await asked(mock, 'CH1X');
      const [child] = await waitChildren(stream, parent);
      expect(await diffOf(instance, child!)).toEqual([]);
      release.open();
      await settle(instance, 1200);
      const [first] = await userIds(instance, child!);
      const both2 = ['a.ts:modified:+1-1:-base|+child a', 'b.ts:added:+1-0:+child b'];
      expect((await messages(instance, child!))[0]!.type).toBe('user');
      expect(await diffOf(instance, child!)).toEqual(both2);
      expect(await diffOf(instance, child!, `?from=${first!}`)).toEqual(both2);
      expect(await diffOf(instance, child!, `?from=${first!}&to=${first!}`)).toEqual(both2);
      expect(stepFiles(stream, child!)).toEqual([['a.ts', 'b.ts'], []]);
      expect(await diffOf(instance, parent)).toEqual([]);
      expect(await diffOf(instance, parent, `?from=${user}`)).toEqual([]);
      expect(stepFiles(stream, parent).flat()).toEqual([]);
      expect(await diffOf(instance, parent, `?from=${first!}`)).toMatchObject({
        status: 404,
        body: { _tag: 'MessageNotFoundError', sessionID: parent, messageID: first },
      });
      expect(await diffOf(instance, child!, `?from=${user}`)).toMatchObject({
        status: 404,
        body: { _tag: 'MessageNotFoundError', sessionID: child, messageID: user },
      });
      expect(read(join(sandbox.work, 'a.ts'))).toBe('child a\n');
    }, 120_000);

    it("a child run three times: `from` alone gives that run's changes only (not the later runs), `from`+`to` the changes from the first through the last turn named, `to` alone is 400 (it must not precede the newest user message), and no `from` is the newest run; each run has its own `step.ended.files`", async () => {
      const { mock, sandbox, instance, stream, parent } = await start();
      repo(sandbox.work, { 'a.ts': 'base\n' });
      const release = gate();
      const run = (marker: string, calls: ToolCall[], after?: Promise<void>): Reply[] => [
        { kind: 'tools', when: both(fromUser(marker), notAfterTool), calls, after },
        { kind: 'text', when: both(fromUser(marker), afterTool), text: `${marker} done.` },
      ];
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('T1X')] },
        ...run('T1X', [write('a.ts', 'one\n')], release.promise),
        ...run('T2X', [write('a.ts', 'two\n'), write('b.ts', 'two b\n')]),
        ...run('T3X', [write('c.ts', 'three\n')]),
      );
      const from = stream.mark();
      await prompt(instance, parent, { text: 'PARENT' });
      await executionEnd(stream, parent, { from });
      await asked(mock, 'T1X');
      release.open();
      await settle(instance, 1200);
      const [child] = await waitChildren(stream, parent);
      await prompt(instance, child!, { text: 'T2X' });
      await settle(instance, 1200);
      await prompt(instance, child!, { text: 'T3X' });
      await settle(instance, 1200);
      const [u1, u2, u3] = await userIds(instance, child!);
      const one = ['a.ts:modified:+1-1:-base|+one'];
      const two = ['a.ts:modified:+1-1:-one|+two', 'b.ts:added:+1-0:+two b'];
      const three = ['c.ts:added:+1-0:+three'];
      expect(await diffOf(instance, child!)).toEqual(three);
      expect(await diffOf(instance, child!, `?from=${u1!}`)).toEqual(one);
      expect(await diffOf(instance, child!, `?from=${u2!}`)).toEqual(two);
      expect(await diffOf(instance, child!, `?from=${u3!}`)).toEqual(three);
      expect(await diffOf(instance, child!, `?from=${u1!}&to=${u1!}`)).toEqual(one);
      expect(await diffOf(instance, child!, `?from=${u2!}&to=${u2!}`)).toEqual(two);
      expect(await diffOf(instance, child!, `?from=${u1!}&to=${u2!}`)).toEqual([
        'a.ts:modified:+1-1:-base|+two',
        'b.ts:added:+1-0:+two b',
      ]);
      expect(await diffOf(instance, child!, `?from=${u1!}&to=${u3!}`)).toEqual([
        'a.ts:modified:+1-1:-base|+two',
        'b.ts:added:+1-0:+two b',
        'c.ts:added:+1-0:+three',
      ]);
      for (const to of [u1!, u2!]) {
        expect(await diffOf(instance, child!, `?to=${to}`)).toMatchObject({
          status: 400,
          body: { _tag: 'InvalidRequestError', field: 'to' },
        });
      }
      expect(stepFiles(stream, child!)).toEqual([['a.ts'], [], ['a.ts', 'b.ts'], [], ['c.ts'], []]);
      expect(await diffOf(instance, parent)).toEqual([]);
    }, 180_000);

    it.each([
      { when: 'after the root and its child ended their steps' },
      { when: 'during a step of the root' },
    ])(
      "a grandchild writes z.ts $when: its own diff has it, and so has the diff of the session whose step ran at that time (the root's during its step, none after the steps ended), also in that session's `step.ended.files`; the sessions in between have it only if they ran a step then",
      async ({ when }) => {
        const during = when === 'during a step of the root';
        const { mock, sandbox, instance, stream, parent } = await start(deepConfig(2));
        repo(sandbox.work, { 'a.ts': 'base\n' });
        const release = gate();
        const started = join(sandbox.root, 'started.flag');
        const go = join(sandbox.root, 'go.flag');
        mock.script(
          { kind: 'tools', when: fromParent, calls: [subagentCall('LVL1X')] },
          {
            kind: 'tools',
            when: both(fromUser('LVL1X'), notAfterTool),
            calls: [subagentCall('LVL2X')],
          },
          {
            kind: 'tools',
            when: both(fromUser('LVL2X'), notAfterTool),
            calls: [write('z.ts', 'grand\n')],
            after: release.promise,
          },
          ...(during
            ? [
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
                } as Reply,
              ]
            : []),
        );
        const user = (await prompt(instance, parent, { text: 'PARENT' })).id as string;
        await asked(mock, 'LVL2X');
        const child = await eventually('the child', () => childrenOf(stream, parent)[0]);
        const grand = await eventually('the grandchild', () => childrenOf(stream, child)[0]);
        if (during) {
          await eventually('the root works in its shell', () =>
            existsSync(started) ? true : undefined,
          );
          // The child's own round is over: it only waits for its child.
          await onlyWorking(instance, [parent, grand]);
          release.open();
          await eventually('z.ts', () => (read(join(sandbox.work, 'z.ts')) ? true : undefined));
          await sleep(LAG + 500);
          writeFileSync(go, '');
        } else {
          // The root, the child and their result turns are over: only the grandchild works.
          await onlyWorking(instance, [grand]);
          release.open();
        }
        await settle(instance);
        const z = ['z.ts:added:+1-0:+grand'];
        expect(await diffOf(instance, grand)).toEqual(z);
        expect(await diffOf(instance, child)).toEqual([]);
        expect(await diffOf(instance, parent, `?from=${user}`)).toEqual(during ? z : []);
        expect(stepFiles(stream, grand).flat()).toEqual(['z.ts']);
        expect(stepFiles(stream, child).flat()).toEqual([]);
        expect(stepFiles(stream, parent).flat()).toEqual(during ? ['z.ts'] : []);
      },
      120_000,
    );

    it.each([
      {
        order: 'the child starts after the parent wrote a.ts',
        early: false,
        parent: ['a.ts:modified:+1-1:-base|+parent'],
        child: ['a.ts:modified:+1-1:-parent|+child'],
      },
      {
        order: "the child's step starts before the parent writes a.ts",
        early: true,
        parent: ['a.ts:modified:+1-1:-base|+parent'],
        child: ['a.ts:modified:+1-1:-base|+child'],
      },
    ])(
      "the parent and a child write a.ts, $order: each diff starts from the file as it was when its own step began, so the parent's patch ($parent) and the child's ($child) do not chain; the working copy has the later write",
      async ({ early, parent: expectedParent, child: expectedChild }) => {
        const { mock, sandbox, instance, stream, parent } = await start();
        repo(sandbox.work, { 'a.ts': 'base\n' });
        const release = gate();
        mock.script(
          {
            kind: 'tools',
            when: fromParent,
            calls: early
              ? [subagentCall('CH1X')]
              : [write('a.ts', 'parent\n'), subagentCall('CH1X')],
          },
          {
            kind: 'tools',
            when: both(fromUser('CH1X'), notAfterTool),
            calls: [write('a.ts', 'child\n')],
            after: release.promise,
          },
          { kind: 'text', when: both(fromUser('CH1X'), afterTool), text: 'Child done.' },
          ...(early
            ? [
                {
                  kind: 'tools',
                  when: both(fromUser('PARENT'), afterTool),
                  calls: [write('a.ts', 'parent\n')],
                } as Reply,
              ]
            : []),
        );
        const from = stream.mark();
        const user = (await prompt(instance, parent, { text: 'PARENT' })).id as string;
        await executionEnd(stream, parent, { from });
        await asked(mock, 'CH1X');
        expect(await diffOf(instance, parent, `?from=${user}`)).toEqual(expectedParent);
        release.open();
        await settle(instance, 1200);
        const [child] = await waitChildren(stream, parent);
        expect(await diffOf(instance, parent, `?from=${user}`)).toEqual(expectedParent);
        expect(await diffOf(instance, child!)).toEqual(expectedChild);
        expect(read(join(sandbox.work, 'a.ts'))).toBe('child\n');
        expect(stepFiles(stream, child!).flat()).toEqual(['a.ts']);
      },
      120_000,
    );
  });
});
