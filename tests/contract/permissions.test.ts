// The answers of the permission cards (SPEC-PERM-02, -08, SPEC-SUB-03) against the released
// OpenCode binaries and the mock LLM: the permission broker, the store and the view on the
// extension's own stack (stack.ts), with nothing faked but the model. probes-permissions.test.ts
// pins the raw API; these tests pin what the chat editor makes of it.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatActionRunner } from '../../src/chat/actions';
import type { ViewTool } from '../../src/chat/protocol';
import { viewMessages, viewSession } from '../../src/chat/view';
import { PermissionBroker } from '../../src/permissions/broker';
import { CallLoader } from '../../src/permissions/calls';
import type { PermissionRequest } from '../../src/store/model';
import { format } from '../unit/l10n-format';
import { cleanUp } from './harness';
import { afterTool, both, fromUser, notAfterTool, type ToolCall } from './mock-llm';
import { closeStacks, connect, idle, newSession, type Setup, until } from './stack';
import { deepConfig } from './subagents';
import { TARGETS } from './versions';

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

const read = (path: string): ToolCall => ({ name: 'read', args: { path } });
const shell = (command: string): ToolCall => ({ name: 'shell', args: { command } });
const subagentCall = (prompt: string): ToolCall => ({
  name: 'subagent',
  args: { agent: 'general', description: 'Child task', prompt },
});
const ASK_SHELL = { permissions: [{ action: 'shell', resource: '*', effect: 'ask' }] };

/** The chat editor's actions and broker on the stack's connection and store. */
function editorOf(setup: Setup) {
  const { connection, store, lines } = setup;
  const deps = {
    store,
    client: () => (connection.state === 'connected' ? connection.client : undefined),
    log: {
      debug: (message: string) => lines.push(`debug ${message}`),
      info: (message: string) => lines.push(`info ${message}`),
      warn: (message: string) => lines.push(`warn ${message}`),
    },
    t: format,
  };
  const actions = new ChatActionRunner(deps);
  const broker = new PermissionBroker(deps);
  return {
    actions,
    broker,
    dispose: () => {
      actions.dispose();
      broker.dispose();
    },
  };
}

/** The pending area of the chat editor of `sessionID`, as it shows it. */
const pendingOf = (setup: Setup, broker: PermissionBroker, sessionID: string) =>
  viewSession(setup.store, {
    sessionID,
    deleted: false,
    folder: undefined,
    t: format,
    replying: (id) => broker.replying(id),
  }).pending ?? [];

/** The tool calls of a session's history, as the chat editor shows them. */
const toolsOf = (setup: Setup, sessionID: string): ViewTool[] =>
  viewMessages(setup.store.messages(sessionID), format, setup.store)
    .flatMap((message) => message.parts ?? [])
    .filter((part): part is ViewTool => part.kind === 'tool');

/** The pending requests, waited for until there are `count`. */
async function asked(setup: Setup, count: number): Promise<PermissionRequest[]> {
  await until(`${String(count)} requests are pending`, () => {
    return setup.store.permissions().length === count;
  });
  return [...setup.store.permissions()];
}

describe.each(TARGETS)('OpenCode $version: permission cards', ({ binary, version }) => {
  it('SPEC-PERM-02: Allow once runs the call and the turn goes on; a read offers no Save, and `always` is refused', async () => {
    const setup = await connect(binary, version);
    const { store, mock, sandbox } = setup;
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('ONCE'), notAfterTool), calls: [read('.env')] },
      { kind: 'text', when: both(fromUser('ONCE'), afterTool), text: 'Done.' },
    );
    await actions.send(id, 'ONCE');
    const [request] = await asked(setup, 1);
    if (!request) throw new Error('no request');
    expect(pendingOf(setup, broker, id)).toEqual([
      expect.objectContaining({
        id: request.id,
        kind: 'permission',
        action: 'read',
        targets: ['.env'],
      }),
    ]);
    // `save` is `*` for a read: no Save for this project.
    expect(pendingOf(setup, broker, id)[0]?.canSave).toBeUndefined();
    expect(await broker.reply(id, request.id, 'always')).toEqual({
      ok: false,
      error: 'This request cannot be saved for the project.',
    });
    // #94: the row says "Waiting for you" while the card is shown, and "Running" is not its status.
    expect(toolsOf(setup, id)).toEqual([
      expect.objectContaining({ name: 'read', status: 'waiting' }),
    ]);
    expect(await broker.reply(id, request.id, 'once')).toEqual({ ok: true });
    await until(
      'the row does not wait any more',
      () => toolsOf(setup, id)[0]?.status !== 'waiting',
    );
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('succeeded');
    expect(mock.turns().some(both(fromUser('ONCE'), afterTool))).toBe(true);
    expect(toolsOf(setup, id)).toEqual([
      expect.objectContaining({ name: 'read', status: 'completed' }),
    ]);
    expect(toolsOf(setup, id)[0]?.permissionNote).toBeUndefined();
    expect(setup.lines).toContain(`debug Replied once to permission request ${request.id}`);
    dispose();
  });

  it('SPEC-PERM-08: Deny with feedback needs the confirmed count of the step, rejects it all with the feedback, and the turn goes on; no notes', async () => {
    const setup = await connect(binary, version);
    const { store, mock, sandbox } = setup;
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    writeFileSync(join(sandbox.work, '.env.local'), 'TOKEN=local\n');
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('FEEDBACK'), notAfterTool),
        calls: [read('.env'), read('.env.local')],
      },
      { kind: 'text', when: both(fromUser('FEEDBACK'), afterTool), text: 'Understood.' },
    );
    await actions.send(id, 'FEEDBACK');
    const [first, second] = await asked(setup, 2);
    if (!first || !second) throw new Error('no requests');
    // The two reads of the step are one card (#98): a deny of it settles both.
    const card = pendingOf(setup, broker, id).find((item) => item.id === first.id);
    expect(card?.group).toEqual([second.id]);
    expect(card?.step).toBeUndefined();
    // #94: both calls wait while their cards are shown.
    expect(toolsOf(setup, id).map((tool) => tool.status)).toEqual(['waiting', 'waiting']);
    expect(await broker.reply(id, first.id, 'reject', { message: 'Not these files.' })).toEqual({
      ok: false,
      error: 'The requests of this step changed. Check them and deny again.',
    });
    expect(
      await broker.reply(id, first.id, 'reject', {
        message: '  Not these files.  ',
        step: [first.id, second.id],
      }),
    ).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('succeeded');
    expect(mock.turns().some(both(fromUser('FEEDBACK'), afterTool))).toBe(true);
    const tools = toolsOf(setup, id);
    expect(tools.map((tool) => tool.status)).toEqual(['error', 'error']);
    expect(tools.map((tool) => tool.error)).toEqual(['Not these files.', 'Not these files.']);
    expect(tools.map((tool) => tool.permissionNote)).toEqual([undefined, undefined]);
    expect(store.permissions()).toEqual([]);
    // The feedback is not logged by the extension.
    expect(setup.lines.join('\n')).not.toContain('Not these files.');
    dispose();
  });

  it('SPEC-PERM-02 (#138): a shell card shows the whole command of each request, also what OpenCode leaves out of its resources (`export X=1;`, `cd sub &&`); no Save', async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script({
      kind: 'tools',
      when: both(fromUser('WHOLE'), notAfterTool),
      calls: [shell('export X=1; npm test'), shell('cd sub && ls')],
    });
    await actions.send(id, 'WHOLE');
    const requests = await asked(setup, 2);
    // The input of a call may come after its request: the card says so until it is there.
    await until(
      'the card has both commands',
      () => pendingOf(setup, broker, id)[0]?.commandsMissing === undefined,
    );
    const [card, ...rest] = pendingOf(setup, broker, id);
    expect(rest).toEqual([]);
    // One card of the step's two shell requests, in the order they asked.
    expect(card).toMatchObject({ action: 'shell', group: [requests[1]?.id], commandsAlso: 2 });
    const wholeOf = (request: PermissionRequest) =>
      request.resources[0] === 'npm test' ? 'export X=1; npm test' : 'cd sub && ls';
    expect(
      card?.commands?.map((command) => command.parts?.map((part) => part.text).join('')),
    ).toEqual(requests.map(wholeOf));
    // OpenCode asks only about `npm test` and `ls`: the rest runs besides, and the card says so.
    expect(
      card?.commands?.map((command) =>
        command.parts?.filter((part) => part.kind === 'also').map((part) => part.text),
      ),
    ).toEqual(
      requests.map((request) => [request.resources[0] === 'npm test' ? 'export X=1' : 'cd sub']),
    );
    expect(
      card?.commands?.map((command) =>
        command.parts?.filter((part) => part.kind === 'asked').map((part) => part.text),
      ),
    ).toEqual(requests.map((request) => request.resources));
    expect(card?.text).toBe(`shell ${requests.map(wholeOf).join(', ')}`);
    const [first, second] = requests;
    if (!first || !second) throw new Error('no request');
    // No Save where more runs (owner decision): not on the card, and the host refuses `always` for
    // the card and for one of its requests, as from the keyboard.
    expect(card).not.toHaveProperty('canSave');
    const refused = { ok: false, error: 'This request cannot be saved for the project.' };
    expect(await broker.replyAll(id, [first.id, second.id], 'always')).toEqual(refused);
    expect(await broker.reply(id, first.id, 'always')).toEqual(refused);
    expect(await broker.reply(id, first.id, 'reject', { step: [first.id, second.id] })).toEqual({
      ok: true,
    });
    await until('the turn ended', idle(setup, id));
    dispose();
  }, 120_000);

  it('SPEC-PERM-08: Deny and stop rejects the whole step and ends the turn as interrupted; no notes', async () => {
    const setup = await connect(binary, version);
    const { store, mock, sandbox } = setup;
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    writeFileSync(join(sandbox.work, '.env.local'), 'TOKEN=local\n');
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script({
      kind: 'tools',
      when: both(fromUser('STOP'), notAfterTool),
      calls: [read('.env'), read('.env.local')],
    });
    await actions.send(id, 'STOP');
    const [first, second] = await asked(setup, 2);
    if (!first || !second) throw new Error('no request');
    expect(await broker.reply(id, second.id, 'reject', { step: [first.id, second.id] })).toEqual({
      ok: true,
    });
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('interrupted');
    expect(mock.turns().some(both(fromUser('STOP'), afterTool))).toBe(false);
    expect(toolsOf(setup, id).map((tool) => tool.permissionNote)).toEqual([undefined, undefined]);
    expect(store.permissions()).toEqual([]);
    dispose();
  });

  // SPEC-SUB-03 AC-1
  it("SPEC-SUB-03: a subagent's request is answered from its parent's chat editor, on the subagent's route; a deny of the parent's step does not reach it", async () => {
    const setup = await connect(binary, version);
    const { store, mock, sandbox } = setup;
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    const parent = await newSession(setup);
    store.registerOpenSessions(() => [parent]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD'), read('.env')],
      },
      { kind: 'text', when: fromUser('background-result'), text: 'Noted.' },
      { kind: 'tools', when: both(fromUser('CHILD'), notAfterTool), calls: [read('.env')] },
      { kind: 'text', when: both(fromUser('CHILD'), afterTool), text: 'Child done.' },
    );
    await actions.send(parent, 'PARENT');
    const requests = await asked(setup, 2);
    const own = requests.find((request) => request.sessionID === parent);
    const child = requests.find((request) => request.sessionID !== parent);
    if (!own || !child) throw new Error('no requests');
    expect(store.descendants(parent).map((session) => session.id)).toContain(child.sessionID);
    // Both in the parent's pending area; the child's names the subagent, and its step is its own.
    const pending = pendingOf(setup, broker, parent);
    expect(pending.map((item) => item.id).sort()).toEqual([own.id, child.id].sort());
    const childCard = pending.find((item) => item.id === child.id);
    expect(childCard?.subagent).toBeTruthy();
    expect(childCard?.step).toBeUndefined();
    expect(pending.find((item) => item.id === own.id)?.step).toBeUndefined();
    // #94: the parent's own `read` call waits for its card.
    expect(toolsOf(setup, parent).find((tool) => tool.name === 'read')?.status).toBe('waiting');
    // A child's chat editor does not answer its parent's request.
    expect(broker.pendingIn(child.sessionID, own.id)).toBeUndefined();

    // Deny and stop of the parent's own request: the reject cascade stays in the parent's session.
    expect(await broker.reply(parent, own.id, 'reject')).toEqual({ ok: true });
    await until('the parent request is gone', () => store.permission(own.id) === undefined);
    await until('the parent turn ended', () => store.serverStatus(parent) === 'idle');
    expect(toolsOf(setup, parent).find((tool) => tool.name === 'read')?.status).toBe('error');
    expect(store.permission(child.id)?.id).toBe(child.id);
    expect(await setup.second().permissionRequests()).toEqual([
      expect.objectContaining({ id: child.id }),
    ]);

    // Allow once from the parent's chat editor, on the child's own route.
    expect(await broker.reply(parent, child.id, 'once')).toEqual({ ok: true });
    expect(
      setup.lines.some((line) =>
        line.includes(`POST /api/session/${child.sessionID}/permission/${child.id}/reply`),
      ),
    ).toBe(true);
    await until('the child ran its call', () =>
      mock.turns().some(both(fromUser('CHILD'), afterTool)),
    );
    await until('the child is idle', () => store.serverStatus(child.sessionID) === 'idle');
    expect(store.permissions()).toEqual([]);
    dispose();
    // Two turns, a subagent and a resync of the request list: more than the default.
  }, 120_000);

  // SPEC-SUB-03 AC-2
  it("SPEC-SUB-03 at depth 2 (#304): a grandchild's request is answered from the root's chat editor, on the grandchild's own route; its card names the chain, and every chat editor's card goes", async () => {
    const setup = await connect(binary, version, { config: deepConfig(2) });
    const { store, mock, sandbox } = setup;
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    const root = await newSession(setup);
    store.registerOpenSessions(() => [root]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('LVL1X')],
      },
      // The subagent asks too, next to the grandchild it starts.
      {
        kind: 'tools',
        when: both(fromUser('LVL1X'), notAfterTool),
        calls: [subagentCall('LVL2X'), read('.env')],
      },
      { kind: 'tools', when: both(fromUser('LVL2X'), notAfterTool), calls: [read('.env')] },
      { kind: 'text', when: both(fromUser('LVL2X'), afterTool), text: 'Grandchild done.' },
      { kind: 'text', when: both(fromUser('LVL1X'), afterTool), text: 'Child done.' },
    );
    await actions.send(root, 'PARENT');
    const [first, second] = await asked(setup, 2);
    if (!first || !second) throw new Error('no requests');
    const child = store.descendants(root).find((d) => store.session(d.id)?.parentID === root)?.id;
    const grand = store.descendants(root).find((d) => store.session(d.id)?.parentID === child)?.id;
    if (!child || !grand) throw new Error('no tree');
    const own = [first, second].find((request) => request.sessionID === child);
    const deep = [first, second].find((request) => request.sessionID === grand);
    if (!own || !deep) throw new Error("the requests are not the subagent's and the grandchild's");
    // The root's chat editor shows both, the grandchild's with where it sits.
    const rooted = pendingOf(setup, broker, root);
    expect(rooted.map((card) => card.id).sort()).toEqual([own.id, deep.id].sort());
    const ownCard = rooted.find((card) => card.id === own.id);
    const deepCard = rooted.find((card) => card.id === deep.id);
    expect(ownCard).toEqual(expect.objectContaining({ subagent: 'general' }));
    expect(ownCard?.under).toBeUndefined();
    expect(deepCard).toEqual(expect.objectContaining({ subagent: 'general', under: ['general'] }));
    // The subagent's chat editor shows both; the grandchild is its direct child there. The
    // grandchild's own shows its request as its own.
    const middle = pendingOf(setup, broker, child);
    expect(middle.map((card) => card.id).sort()).toEqual([own.id, deep.id].sort());
    expect(middle.find((card) => card.id === deep.id)?.under).toBeUndefined();
    expect(middle.find((card) => card.id === deep.id)?.subagent).toBe('general');
    expect(pendingOf(setup, broker, grand)).toEqual([expect.objectContaining({ id: deep.id })]);
    expect(pendingOf(setup, broker, grand)[0]?.subagent).toBeUndefined();
    // Whoever asks the broker: the tree of the chat editor that asks decides.
    expect(broker.pendingIn(root, deep.id)?.sessionID).toBe(grand);
    expect(broker.pendingIn(child, deep.id)?.sessionID).toBe(grand);
    expect(broker.pendingIn(grand, own.id)).toBeUndefined();

    // Allow once from the root's chat editor: the grandchild's route, not the root's or the child's.
    expect(await broker.reply(root, deep.id, 'once')).toEqual({ ok: true });
    expect(
      setup.lines.some((line) =>
        line.includes(`POST /api/session/${grand}/permission/${deep.id}/reply`),
      ),
    ).toBe(true);
    await until('the grandchild ran its call and ended', () =>
      mock.turns().some(both(fromUser('LVL2X'), afterTool)),
    );
    await until('the grandchild is idle', () => store.serverStatus(grand) === 'idle');
    // The grandchild's card is gone everywhere; the subagent's own waits on.
    await until("the grandchild's card is gone", () => store.permission(deep.id) === undefined);
    expect(pendingOf(setup, broker, root).map((card) => card.id)).toEqual([own.id]);
    expect(pendingOf(setup, broker, child).map((card) => card.id)).toEqual([own.id]);
    expect(pendingOf(setup, broker, grand)).toEqual([]);
    expect(store.permission(own.id)?.id).toBe(own.id);

    expect(await broker.reply(root, own.id, 'once')).toEqual({ ok: true });
    expect(
      setup.lines.some((line) =>
        line.includes(`POST /api/session/${child}/permission/${own.id}/reply`),
      ),
    ).toBe(true);
    await until('the subagent is idle', () => store.serverStatus(child) === 'idle');
    expect(store.permissions()).toEqual([]);
    expect(pendingOf(setup, broker, root)).toEqual([]);
    dispose();
    // Three turns, two subagents and a resync of the request list: more than the default.
  }, 180_000);

  it("SPEC-PERM-02 (#145): a subagent's shell card in its parent's chat editor shows the whole command, loaded from its message; no Save where more runs, and Allow once runs it", async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock, connection, lines } = setup;
    const parent = await newSession(setup);
    store.registerOpenSessions(() => [parent]);
    const { actions, broker, dispose } = editorOf(setup);
    const loader = new CallLoader({
      store,
      client: () => (connection.state === 'connected' ? connection.client : undefined),
      log: { debug: (message: string) => lines.push(`debug ${message}`) },
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD')],
      },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started.' },
      { kind: 'text', when: fromUser('background-result'), text: 'Noted.' },
      {
        kind: 'tools',
        when: both(fromUser('CHILD'), notAfterTool),
        calls: [shell('export X=1; npm test')],
      },
      { kind: 'text', when: both(fromUser('CHILD'), afterTool), text: 'Child done.' },
    );
    await actions.send(parent, 'PARENT');
    const [request] = await asked(setup, 1);
    if (!request) throw new Error('no request');
    // The child's chat editor is not open: the store has none of its messages.
    expect(request.sessionID).not.toBe(parent);
    expect(store.messages(request.sessionID)).toEqual([]);
    await until(
      'the card has the command',
      () => pendingOf(setup, broker, parent)[0]?.commandsMissing === undefined,
    );
    const [card, ...rest] = pendingOf(setup, broker, parent);
    expect(rest).toEqual([]);
    expect(card).toMatchObject({ id: request.id, action: 'shell', commandsAlso: 1 });
    expect(card?.subagent).toBeTruthy();
    expect(card?.commands?.map((command) => command.parts?.map((p) => p.text).join(''))).toEqual([
      'export X=1; npm test',
    ]);
    expect(card?.commands?.[0]?.also).toEqual(['export X=1']);
    // Loaded once, on the child's route; no line names the command.
    expect(
      lines.filter((line) => line.includes(`GET /api/session/${request.sessionID}/message/`)),
    ).toHaveLength(1);
    expect(lines.some((line) => line.includes('export X=1'))).toBe(false);
    // No Save where more runs: refused by the host as well.
    expect(card).not.toHaveProperty('canSave');
    expect(await broker.reply(parent, request.id, 'always')).toEqual({
      ok: false,
      error: 'This request cannot be saved for the project.',
    });
    expect(await broker.reply(parent, request.id, 'once')).toEqual({ ok: true });
    await until('the child ran its call', () =>
      mock.turns().some(both(fromUser('CHILD'), afterTool)),
    );
    // Settled: its loaded call is gone.
    expect(store.loadedCall(request)).toBeUndefined();
    await until('the child is idle', () => store.serverStatus(request.sessionID) === 'idle');
    loader.dispose();
    dispose();
    // Two turns and a subagent: more than the default.
  }, 120_000);

  // SPEC-PERM-08 AC-1
  it('SPEC-PERM-08: answered in another client: the card goes, the tool call says so, and a late answer from here is no error', async () => {
    const setup = await connect(binary, version);
    const { store, mock, sandbox } = setup;
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('ELSEWHERE'), notAfterTool), calls: [read('.env')] },
      { kind: 'text', when: both(fromUser('ELSEWHERE'), afterTool), text: 'Done.' },
    );
    await actions.send(id, 'ELSEWHERE');
    const [request] = await asked(setup, 1);
    if (!request) throw new Error('no request');
    expect(toolsOf(setup, id)[0]?.status).toBe('waiting');
    // The TUI answers; this window answers at the same time: whether the event or the 404 comes
    // first, the outcome is the same.
    await setup.second().replyPermission(id, request.id, { decision: 'once' });
    expect(await broker.reply(id, request.id, 'once')).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(store.permissions()).toEqual([]);
    expect(toolsOf(setup, id)).toEqual([
      expect.objectContaining({ status: 'completed', permissionNote: 'answered-elsewhere' }),
    ]);
    dispose();
  });

  it('SPEC-PERM-02, -08: Save for this project saves the shell patterns; the request of another session they cover settles with "Allowed by your saved approval"', async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock } = setup;
    const first = await newSession(setup);
    const second = await newSession(setup);
    store.registerOpenSessions(() => [first, second]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('SAVE-A'), notAfterTool), calls: [shell('echo one')] },
      { kind: 'text', when: both(fromUser('SAVE-A'), afterTool), text: 'A done.' },
      { kind: 'tools', when: both(fromUser('SAVE-B'), notAfterTool), calls: [shell('echo two')] },
      { kind: 'text', when: both(fromUser('SAVE-B'), afterTool), text: 'B done.' },
    );
    await actions.send(first, 'SAVE-A');
    await asked(setup, 1);
    await actions.send(second, 'SAVE-B');
    const requests = await asked(setup, 2);
    const mine = requests.find((request) => request.sessionID === first);
    if (!mine) throw new Error('no request');
    expect(pendingOf(setup, broker, first)).toEqual([
      expect.objectContaining({
        action: 'shell',
        targets: ['echo one'],
        canSave: true,
        patterns: ['echo *'],
      }),
    ]);
    expect(await broker.reply(first, mine.id, 'always')).toEqual({ ok: true });
    await until('both turns ended', () => idle(setup, first)() && idle(setup, second)());
    expect(toolsOf(setup, first)).toEqual([expect.objectContaining({ status: 'completed' })]);
    expect(toolsOf(setup, first)[0]?.permissionNote).toBeUndefined();
    expect(toolsOf(setup, second)).toEqual([
      expect.objectContaining({ status: 'completed', permissionNote: 'saved-approval' }),
    ]);
    dispose();
  });

  /** The note of the tool call that asked `request`. */
  const noteOf = (setup: Setup, sessionID: string, request: PermissionRequest) =>
    toolsOf(setup, sessionID).find((tool) => tool.id === request.source?.toolID)?.permissionNote;

  it('#98: the reads of one step are one card; Allow all replies once to each on its route, skips the one another client answered meanwhile, and the turn goes on; Save is refused', async () => {
    const setup = await connect(binary, version);
    const { store, mock, sandbox } = setup;
    const files = ['.env', '.env.local', '.env.test'];
    for (const file of files) writeFileSync(join(sandbox.work, file), 'TOKEN=contract\n');
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('ALL'), notAfterTool), calls: files.map(read) },
      { kind: 'text', when: both(fromUser('ALL'), afterTool), text: 'Read them.' },
    );
    await actions.send(id, 'ALL');
    const requests = await asked(setup, 3);
    const ids = requests.map((request) => request.id);
    const [card, ...others] = pendingOf(setup, broker, id);
    expect(others).toEqual([]);
    expect(card).toMatchObject({
      id: ids[0],
      kind: 'permission',
      action: 'read',
      group: ids.slice(1),
    });
    // The calls ask at the same time: the targets come in the order of their requests.
    expect([...(card?.targets ?? [])].sort()).toEqual([...files].sort());
    expect(card?.canSave).toBeUndefined();
    expect(card?.step).toBeUndefined();
    expect(await broker.replyAll(id, ids, 'always')).toEqual({
      ok: false,
      error: 'This request cannot be saved for the project.',
    });
    // The TUI answers the second; then Allow all: whether its event or a 404 comes first, it is
    // skipped without an error.
    const [first, second, third] = requests;
    if (!first || !second || !third) throw new Error('no requests');
    await setup.second().replyPermission(id, second.id, { decision: 'once' });
    expect(await broker.replyAll(id, ids, 'once')).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('succeeded');
    expect(mock.turns().some(both(fromUser('ALL'), afterTool))).toBe(true);
    expect(toolsOf(setup, id).map((tool) => tool.status)).toEqual([
      'completed',
      'completed',
      'completed',
    ]);
    expect([first, second, third].map((request) => noteOf(setup, id, request))).toEqual([
      undefined,
      'answered-elsewhere',
      undefined,
    ]);
    expect(store.permissions()).toEqual([]);
    for (const request of [first, third]) {
      expect(setup.lines).toContain(`debug Replied once to permission request ${request.id}`);
    }
    // No target in the log.
    expect(setup.lines.filter((line) => line.includes('Replied')).join('\n')).not.toContain('.env');
    dispose();
  });

  it('#98: a step of reads and a shell command is two cards, each naming the other as the rest of its step; Allow all of the reads refuses the other card and leaves it pending', async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock, sandbox } = setup;
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    writeFileSync(join(sandbox.work, '.env.local'), 'TOKEN=local\n');
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('MIXED'), notAfterTool),
        calls: [read('.env'), shell('echo mixed'), read('.env.local')],
      },
      { kind: 'text', when: both(fromUser('MIXED'), afterTool), text: 'Done.' },
    );
    await actions.send(id, 'MIXED');
    const requests = await asked(setup, 3);
    const reads = requests.filter((request) => request.action === 'read').map((r) => r.id);
    const command = requests.find((request) => request.action === 'shell');
    if (!command || reads.length !== 2) throw new Error('not two reads and a command');
    const cards = pendingOf(setup, broker, id);
    expect(cards).toHaveLength(2);
    const readCard = cards.find((item) => item.action === 'read');
    const shellCard = cards.find((item) => item.action === 'shell');
    expect([readCard?.id, ...(readCard?.group ?? [])].sort()).toEqual([...reads].sort());
    expect(readCard?.step?.map((other) => other.id)).toEqual([command.id]);
    expect(shellCard?.group).toBeUndefined();
    expect(shellCard?.step?.map((other) => other.id).sort()).toEqual([...reads].sort());
    expect(await broker.replyAll(id, [...reads, command.id], 'once')).toEqual({
      ok: false,
      error: 'The requests of this card changed. Check them and answer again.',
    });
    expect(store.permissions()).toHaveLength(3);
    expect(await broker.replyAll(id, reads, 'once')).toEqual({ ok: true });
    await until('the reads are settled', () => reads.every((r) => !store.permission(r)));
    expect(store.permission(command.id)?.id).toBe(command.id);
    expect(pendingOf(setup, broker, id)).toEqual([
      expect.objectContaining({ id: command.id, action: 'shell' }),
    ]);
    expect(pendingOf(setup, broker, id)[0]?.step).toBeUndefined();
    expect(await broker.reply(id, command.id, 'once')).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('succeeded');
    expect(toolsOf(setup, id).map((tool) => tool.permissionNote)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    dispose();
  });

  it('#98: Save for this project of a card of shell commands saves the patterns of all, each once; the requests its first `always` settles get no note', async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('SAVE-ALL'), notAfterTool),
        calls: [shell('echo one'), shell('echo two'), shell('ls -la')],
      },
      { kind: 'text', when: both(fromUser('SAVE-ALL'), afterTool), text: 'Saved.' },
    );
    await actions.send(id, 'SAVE-ALL');
    const requests = await asked(setup, 3);
    const [card, ...others] = pendingOf(setup, broker, id);
    expect(others).toEqual([]);
    expect(card).toMatchObject({ action: 'shell', canSave: true });
    expect([...(card?.patterns ?? [])].sort()).toEqual(['echo *', 'ls *']);
    expect(
      await broker.replyAll(
        id,
        requests.map((request) => request.id),
        'always',
      ),
    ).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('succeeded');
    expect(toolsOf(setup, id).map((tool) => tool.status)).toEqual([
      'completed',
      'completed',
      'completed',
    ]);
    expect(toolsOf(setup, id).map((tool) => tool.permissionNote)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(store.permissions()).toEqual([]);
    dispose();
  });
});
