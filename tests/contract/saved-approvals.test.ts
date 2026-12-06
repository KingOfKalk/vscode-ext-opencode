// The saved approvals the list of SPEC-PERM-09 builds on (FR-PERM-13; #173, probe P6 of the v0.4.0
// plan in #15), against the released OpenCode binaries and the mock LLM: what
// `GET /api/permission/saved` lists with and without `projectID` (two projects in one instance), what
// `DELETE /api/permission/saved/{id}` answers for a known, a removed and an unknown ID, that a removed
// approval asks again, that 500 come in one list, and that OpenCode sends no event for them. Then the
// extension's own client and removal (`removeSaved`, `parseSaved`) on the same server.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { parseSaved, removeSaved } from '../../src/permissions/approvals';
import {
  cleanUp,
  createSession,
  eventually,
  eventsOf,
  executionEnd,
  type EventStream,
  type Instance,
  prepare,
  prompt,
  sleep,
  startOpencode,
} from './harness';
import { afterTool, both, fromUser, type MockLlm, notAfterTool, type ToolCall } from './mock-llm';
import { TARGETS } from './versions';

afterEach(cleanUp);

const shell = (command: string): ToolCall => ({ name: 'shell', args: { command } });
const ASK_SHELL = { permissions: [{ action: 'shell', resource: '*', effect: 'ask' }] };

/**
 * Sends `marker` to a session whose model calls `calls` in one step and answers "Done." after the
 * results; resolves the `permission.asked` data once `asked` requests are pending.
 */
async function ask(
  instance: Instance,
  stream: EventStream,
  mock: MockLlm,
  sessionID: string,
  marker: string,
  calls: ToolCall[],
): Promise<any[]> {
  mock.script(
    { kind: 'tools', when: both(fromUser(marker), notAfterTool), calls },
    { kind: 'text', when: both(fromUser(marker), afterTool), text: 'Done.' },
  );
  const from = stream.mark();
  await prompt(instance, sessionID, { text: marker });
  return eventually(`${String(calls.length)} permission requests of ${marker}`, () => {
    const found = eventsOf(stream, sessionID, from).filter(
      (event) => event.type === 'permission.asked',
    );
    return found.length === calls.length ? found.map((event) => event.data) : undefined;
  });
}

/** Saves the `save` patterns of one shell call of `commands`, chained, with `always`. */
async function save(
  instance: Instance,
  stream: EventStream,
  mock: MockLlm,
  sessionID: string,
  marker: string,
  commands: string[],
): Promise<void> {
  const [request] = await ask(instance, stream, mock, sessionID, marker, [
    shell(commands.join(' && ')),
  ]);
  expect(request.save).toHaveLength(commands.length);
  const from = stream.mark();
  const replied = await instance.api(
    'POST',
    `/api/session/${sessionID}/permission/${request.id as string}/reply`,
    { decision: 'always' },
  );
  expect(replied.status).toBe(204);
  await executionEnd(stream, sessionID, { from });
}

const listed = async (instance: Instance, query = '') =>
  (await instance.api('GET', `/api/permission/saved${query}`)).body.data as any[];

/** `cmd000 x` … : commands OpenCode saves as `cmd000 *` … (the first word and ` *`). */
const commands = (count: number, prefix = 'cmd') =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(3, '0')} x`);

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  async function start() {
    const { mock, sandbox } = await prepare({ config: ASK_SHELL });
    const other = join(sandbox.root, 'other');
    mkdirSync(other);
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    return { mock, sandbox, other, instance, stream };
  }

  it('SPEC-PERM-09 (P6): saved approvals are listed per project, all in one response; DELETE takes one by ID and answers 204 also for an ID that is gone; a removed approval asks again; no event', async () => {
    const { mock, sandbox, other, instance, stream } = await start();
    const a = await createSession(instance, sandbox.work);
    const b = await createSession(instance, other);
    // One project per location directory; the location names the session's project.
    expect(a.projectID).toEqual(expect.any(String));
    expect(b.projectID).not.toBe(a.projectID);
    const location = await instance.api(
      'GET',
      `/api/location?location[directory]=${encodeURIComponent(sandbox.work)}`,
    );
    expect(location.status).toBe(200);
    expect(location.body.project.id).toBe(a.projectID);

    // 500 saved approvals from one `always` (one pattern per command of the chain), and one of B.
    await save(instance, stream, mock, a.id, 'MANY', commands(500));
    await save(instance, stream, mock, b.id, 'ONE', ['zzz y']);

    // Without `projectID`: those of the project of the location, the server's default (the
    // workspace it started in) or `location[directory]`, not those of every project.
    expect(await listed(instance)).toHaveLength(500);
    expect(
      await listed(instance, `?location[directory]=${encodeURIComponent(other)}`),
    ).toHaveLength(1);
    const ofA = await listed(instance, `?projectID=${a.projectID as string}`);
    expect(ofA).toHaveLength(500);
    expect(new Set(ofA.map((approval) => approval.resource))).toEqual(
      new Set(commands(500).map((command) => command.replace(/ x$/, ' *'))),
    );
    expect(ofA.every((approval) => approval.projectID === a.projectID)).toBe(true);
    expect(ofA[0]).toMatchObject({
      id: expect.stringMatching(/^psv_[A-Za-z0-9]+$/),
      action: 'shell',
      time: { created: expect.any(Number), updated: expect.any(Number) },
    });
    const ofB = await listed(instance, `?projectID=${b.projectID as string}`);
    expect(ofB.map(({ action, resource }) => ({ action, resource }))).toEqual([
      { action: 'shell', resource: 'zzz *' },
    ]);
    expect(await listed(instance, '?projectID=prj_unknown')).toEqual([]);

    // One DELETE per ID; 204 for a known one, for the same again, and for one that never was.
    const from = stream.mark();
    const gone = ofA.find((approval) => approval.resource === 'cmd007 *');
    const route = `/api/permission/saved/${gone.id as string}`;
    expect((await instance.api('DELETE', route)).status).toBe(204);
    expect((await instance.api('DELETE', route)).status).toBe(204);
    expect((await instance.api('DELETE', '/api/permission/saved/psv_unknown')).status).toBe(204);
    const left = await listed(instance, `?projectID=${a.projectID as string}`);
    expect(left).toHaveLength(499);
    expect(left.some((approval) => approval.id === gone.id)).toBe(false);
    expect(await listed(instance, `?projectID=${b.projectID as string}`)).toHaveLength(1);
    // No event names a saved approval: the list is loaded again, not kept up to date.
    await sleep(200);
    expect(
      stream.events.slice(from).filter((event) => event.type.startsWith('permission.')),
    ).toEqual([]);

    // The removed pattern asks again; one still saved does not.
    const [again] = await ask(instance, stream, mock, a.id, 'AGAIN', [shell('cmd007 y')]);
    expect(again).toMatchObject({ action: 'shell', resources: ['cmd007 y'] });
    const fromAgain = stream.mark();
    await instance.api(
      'POST',
      `/api/session/${a.id as string}/permission/${again.id as string}/reply`,
      {
        decision: 'once',
      },
    );
    await executionEnd(stream, a.id, { from: fromAgain });
    mock.script(
      { kind: 'tools', when: both(fromUser('STILL'), notAfterTool), calls: [shell('cmd008 y')] },
      { kind: 'text', when: both(fromUser('STILL'), afterTool), text: 'Done.' },
    );
    const fromStill = stream.mark();
    await prompt(instance, a.id, { text: 'STILL' });
    expect((await executionEnd(stream, a.id, { from: fromStill })).type).toBe(
      'session.execution.succeeded',
    );
    expect(
      eventsOf(stream, a.id, fromStill).filter((event) => event.type === 'permission.asked'),
    ).toEqual([]);
  }, 120_000);

  it('SPEC-PERM-09: the extension lists the project of a session and removes 30 saved approvals 4 at a time, also those another client removed meanwhile; other projects keep theirs', async () => {
    const { mock, sandbox, other, instance, stream } = await start();
    const a = await createSession(instance, sandbox.work);
    const b = await createSession(instance, other);
    await save(instance, stream, mock, a.id, 'THIRTY', commands(30));
    await save(instance, stream, mock, b.id, 'OTHER', commands(2, 'oth'));
    const client = new ApiClient({
      origin: instance.url,
      authorization: `Basic ${Buffer.from(`opencode:${instance.password}`).toString('base64')}`,
    });
    expect(await client.projectOf(sandbox.work)).toBe(a.projectID);
    const { approvals, ignored, unread } = parseSaved(
      await client.savedApprovals(a.projectID),
      a.projectID,
    );
    expect({ count: approvals.length, ignored, unread }).toEqual({
      count: 30,
      ignored: 0,
      unread: 0,
    });
    // Another client removes three of them first.
    for (const approval of approvals.slice(0, 3)) {
      await instance.api('DELETE', `/api/permission/saved/${approval.id}`);
    }
    let running = 0;
    let most = 0;
    const done: number[] = [];
    const outcome = await removeSaved(
      approvals.map((approval) => approval.id),
      {
        remove: async (id) => {
          most = Math.max(most, ++running);
          try {
            await client.removeSavedApproval(id);
          } finally {
            running--;
          }
        },
        cancelled: () => false,
        progress: (count) => done.push(count),
      },
    );
    expect(outcome.removed).toHaveLength(30);
    expect(outcome.failed).toEqual([]);
    expect(outcome.cancelled).toEqual([]);
    expect(most).toBe(4);
    expect(done.at(-1)).toBe(30);
    expect(await client.savedApprovals(a.projectID)).toEqual([]);
    expect(await client.savedApprovals(b.projectID)).toHaveLength(2);
  }, 120_000);
});
