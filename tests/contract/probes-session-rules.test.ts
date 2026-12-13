// Probe N3 of #375 (SPEC-PERM-06; from the review of #372): does OpenCode itself ever put a rule
// into a session's `permissions` that may be a copy of the "per change" rules that ask (`edit … ask`,
// or any `ask` whose action matches `edit` under either case reading: `keepsResidue`)? Without the
// marker, a window with the gate on holds such a session (R8), and a removal keeps a marker without
// rules over it (R1, R9): if OpenCode wrote one by itself, that session would be held for good.
// Asked: new sessions of the primary agents (`build`, `plan`, a config agent whose own rules ask), an
// agent switch and back, a turn of each with edits asked by an agent or a config rule and answered
// `once`, `reject` and `always`, and the children of a turn (`general`, `explore`, a config subagent
// whose rules ask, a grandchild), and a fork. A control reads back a list that is there; a fork
// copies the list of the session it forks. Not asked: revert and compaction.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { keepsResidue, parseRules } from '../../src/permissions/editRules';
import { cleanUp, createSession, eventually, prepare, prompt, startOpencode } from './harness';
import { afterTool, both, fromUser, notAfterTool, subagentCall, type ToolCall } from './mock-llm';
import { descendantsOf, record, rule, settle } from './subagents';
import { TARGETS } from './versions';

afterEach(cleanUp);

const edit = (path: string): ToolCall => ({
  name: 'edit',
  args: { path, oldString: 'v', newString: 'w' },
});

/** An agent whose own rules ask for every edit. */
const ASKS = [rule('edit', '*', 'ask')];

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  it('N3 (SPEC-PERM-06, #375): OpenCode writes no rule into a session’s list by itself: new sessions of build, plan and an agent whose rules ask, an agent switch and back, turns whose edits are answered `once`, `reject` and `always`, and children of general, explore, a subagent whose rules ask and a grandchild all keep `[]`; a fork copies the list it forks', async () => {
    const { mock, sandbox } = await prepare({
      config: {
        experimental: { subagent_depth: 2 },
        permissions: [rule('subagent', '*', 'allow'), rule('edit', 'ask*.txt', 'ask')],
        agents: {
          asker: { mode: 'subagent', description: 'Asks', permissions: ASKS },
          primask: { mode: 'primary', description: 'Asks too', permissions: ASKS },
        },
      },
    });
    for (const name of ['ask1.txt', 'ask2.txt', 'g.txt', 'd.txt', 'a.txt', 'p.txt', 'q.txt']) {
      writeFileSync(join(sandbox.work, name), 'v\n');
    }
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    // The catalog loads on demand: the config agents are listed once it has.
    await eventually('the config agents are listed', async () => {
      const agents = (await instance.api('GET', '/api/agent')).body.data as any[];
      return agents.some((agent) => agent.id === 'primask') ? true : undefined;
    });

    /** Every list of `ids` as OpenCode has it, by session; a session without one has `[]`. */
    const lists = async (ids: string[]) => {
      const found: Record<string, unknown> = {};
      for (const id of ids) found[id] = (await record(instance, id)).permissions ?? [];
      return found;
    };
    /** Each list is readable and holds no rule that may be a copy of ours that asks. */
    const noAsk = (found: Record<string, unknown>) => {
      for (const [id, list] of Object.entries(found)) {
        const rules = parseRules(list ?? []);
        expect(rules, id).toBeDefined();
        expect(keepsResidue(rules ?? [], true), `${id}: ${JSON.stringify(list)}`).toBe(false);
      }
    };
    const empty = (found: Record<string, unknown>) =>
      Object.fromEntries(Object.keys(found).map((id) => [id, []]));

    const build = (await createSession(instance, sandbox.work)).id as string;
    const plan = (await createSession(instance, sandbox.work, { agent: 'plan' })).id as string;
    const primask = (await createSession(instance, sandbox.work, { agent: 'primask' }))
      .id as string;
    const roots = [build, plan, primask];
    let found = await lists(roots);
    noAsk(found);
    expect(found).toEqual(empty(found));

    for (const agent of ['plan', 'primask', 'build']) {
      const switched = await instance.api('POST', `/api/session/${build}/agent`, { agent });
      expect(switched.status, agent).toBeLessThan(300);
      expect((await record(instance, build)).agent).toBe(agent);
      found = await lists([build]);
      noAsk(found);
      expect(found).toEqual(empty(found));
    }

    /**
     * Sends `marker` to `id` and answers each request of the turn and its children with `decide`
     * until no session works; returns how many requests came.
     */
    const run = async (id: string, marker: string, decide: Record<string, unknown>) => {
      const answered = new Set<string>();
      await prompt(instance, id, { text: marker });
      await eventually(`the model got ${marker}`, () =>
        mock.turns().some(fromUser(marker)) ? true : undefined,
      );
      let idleSince = 0;
      await eventually(
        `the turn of ${marker} and its children ended`,
        async () => {
          const pending = (await instance.api('GET', '/api/permission/request')).body.data as any[];
          for (const request of pending) {
            if (answered.has(request.id as string)) continue;
            answered.add(request.id as string);
            const replied = await instance.api(
              'POST',
              `/api/session/${request.sessionID as string}/permission/${request.id as string}/reply`,
              decide,
            );
            expect(replied.status).toBe(204);
          }
          const active = (await instance.api('GET', '/api/session/active')).body.data;
          if (pending.length > 0 || Object.keys(active).length > 0) {
            idleSince = 0;
            return undefined;
          }
          idleSince ||= Date.now();
          return Date.now() - idleSince >= 1000 ? true : undefined;
        },
        90_000,
      );
      return answered.size;
    };

    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [
          edit('ask1.txt'),
          subagentCall('GENERAL'),
          subagentCall('ASKER', { agent: 'asker' }),
          subagentCall('EXPLORE', { agent: 'explore' }),
        ],
      },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started.' },
      {
        kind: 'tools',
        when: both(fromUser('GENERAL'), notAfterTool),
        calls: [edit('g.txt'), subagentCall('DEEP')],
      },
      { kind: 'text', when: both(fromUser('GENERAL'), afterTool), text: 'Done.' },
      { kind: 'tools', when: both(fromUser('DEEP'), notAfterTool), calls: [edit('d.txt')] },
      { kind: 'text', when: both(fromUser('DEEP'), afterTool), text: 'Done.' },
      { kind: 'tools', when: both(fromUser('ASKER'), notAfterTool), calls: [edit('a.txt')] },
      { kind: 'text', when: both(fromUser('ASKER'), afterTool), text: 'Done.' },
      { kind: 'text', when: fromUser('EXPLORE'), text: 'Explored.' },
      { kind: 'tools', when: both(fromUser('PRIMASK'), notAfterTool), calls: [edit('p.txt')] },
      { kind: 'text', when: both(fromUser('PRIMASK'), afterTool), text: 'Done.' },
      { kind: 'tools', when: both(fromUser('PLANNED'), notAfterTool), calls: [edit('q.txt')] },
      { kind: 'text', when: both(fromUser('PLANNED'), afterTool), text: 'Done.' },
      { kind: 'tools', when: both(fromUser('ALWAYS'), notAfterTool), calls: [edit('ask2.txt')] },
      { kind: 'text', when: both(fromUser('ALWAYS'), afterTool), text: 'Done.' },
      { kind: 'text', when: fromUser('CONTROL'), text: 'Done.' },
    );
    // `ask1.txt` asks by the config's rule, `a.txt` by the subagent's own.
    expect(await run(build, 'PARENT', { decision: 'once' })).toBe(2);
    await settle(instance);
    const children = descendantsOf(stream, build);
    expect(children).toHaveLength(4);
    const agents = await Promise.all(
      children.map(async (child) => (await record(instance, child)).agent as string),
    );
    expect(agents.sort()).toEqual(['asker', 'explore', 'general', 'general']);
    // `p.txt` asks by the agent's own rule; plan denies `q.txt` (outside its folder) without one.
    expect(await run(primask, 'PRIMASK', { decision: 'reject', message: 'No.' })).toBe(1);
    expect(await run(plan, 'PLANNED', { decision: 'once' })).toBe(0);
    expect(await run(build, 'ALWAYS', { decision: 'always' })).toBe(1);

    found = await lists([...roots, ...children]);
    noAsk(found);
    expect(found).toEqual(empty(found));

    // The control: a list that is there reads back as written (the reads above are not empty by
    // accident). A fork of a session without a list and of one with it.
    const control = (await createSession(instance, sandbox.work)).id as string;
    const own = [rule('shell', 'rm *', 'deny')];
    expect(
      (await instance.api('PATCH', `/api/session/${control}`, { permissions: own })).status,
    ).toBe(204);
    expect(await lists([control])).toEqual({ [control]: own });
    // OpenCode refuses to fork a session without a message (400): give the control one turn.
    expect(await run(control, 'CONTROL', { decision: 'once' })).toBe(0);
    expect(await lists([control])).toEqual({ [control]: own });
    const fork = async (id: string) => {
      const forked = await instance.api('POST', `/api/session/${id}/fork`, {});
      expect(forked.status, JSON.stringify(forked.body)).toBe(200);
      return forked.body.data.id as string;
    };
    const forks = { build: await fork(build), control: await fork(control) };
    found = await lists([forks.build, forks.control]);
    noAsk(found);
    expect(found).toEqual({ [forks.build]: [], [forks.control]: own });
  }, 240_000);
});
