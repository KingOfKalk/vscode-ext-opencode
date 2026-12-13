// Review mode "per change", broker side (SPEC-PERM-06, SPEC-CHG-11 AC-2, SPEC-PERM-04 AC-3; #357),
// against the released OpenCode binaries and the mock LLM: the session rules, the held edits and
// the children on the extension's own stack (stack.ts), with nothing faked but the model and the
// gate `PER_CHANGE` on (it is off in production until #360). The user's `once` goes through the
// broker's `accept`, as the review card's Accept sends it (#358).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isRecord, type Json } from '../../src/api/json';
import { ChatActionRunner } from '../../src/chat/actions';
import { PermissionBroker } from '../../src/permissions/broker';
import { editRulesFor, MARKER_KEY, parseRules, type Rule } from '../../src/permissions/editRules';
import {
  ApprovalModes,
  MetadataWriter,
  PER_CHANGE,
  type MetadataClient,
} from '../../src/permissions/modes';
import { AGENT_DENIED, PerChangeRules } from '../../src/permissions/perChange';
import { ReviewModes } from '../../src/permissions/reviewModes';
import { UnattendedResponder } from '../../src/permissions/unattended';
import type { PermissionRequest, ToolPart } from '../../src/store/model';
import type { SessionStore } from '../../src/store/store';
import { format } from '../unit/l10n-format';
import { cleanUp } from './harness';
import { afterTool, both, fromUser, notAfterTool, subagentCall, type ToolCall } from './mock-llm';
import { closeStacks, connect, idle, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

beforeEach(() => {
  PER_CHANGE.enabled = true;
});

afterEach(async () => {
  PER_CHANGE.enabled = false;
  await closeStacks();
  await cleanUp();
});

const rule = (action: string, resource: string, effect: Rule['effect']): Rule => ({
  action,
  resource,
  effect,
});
const edit = (path: string, oldString: string, newString: string): ToolCall => ({
  name: 'edit',
  args: { path, oldString, newString },
});
const shell = (command: string): ToolCall => ({ name: 'shell', args: { command } });

/**
 * One window of the extension on the stack, wired as extension.ts wires it. `beforePatch`: a PATCH
 * of the metadata writer waits for it (the race, with the rules of a child not written yet).
 * `leftoverMs`: how long a leftover waits for its later pass (R2).
 */
function windowOf(
  setup: Setup,
  beforePatch?: (sessionID: string) => Promise<void>,
  leftoverMs?: number,
) {
  const { store, connection, lines, sandbox } = setup;
  const client = () => (connection.state === 'connected' ? connection.client : undefined);
  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    info: (message: string) => lines.push(`info ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };
  const box: { rules?: PerChangeRules; review?: ReviewModes } = {};
  const held = (request: PermissionRequest) => box.rules?.held(request) === true;
  const allowable = (request: PermissionRequest) => box.rules?.allowable(request) !== false;
  const actions = new ChatActionRunner({ store, client, log, t: format });
  const checkFailing = (request: PermissionRequest) => box.rules?.checkFailing(request) === true;
  const broker = new PermissionBroker({
    store,
    client,
    log,
    t: format,
    held,
    allowable,
    checkFailing,
  });
  const writerClient = (): MetadataClient | undefined => {
    const current = client();
    if (!current || !beforePatch) return current;
    return {
      session: (sessionID) => current.session(sessionID),
      updateSession: async (sessionID, body) => {
        await beforePatch(sessionID);
        await current.updateSession(sessionID, body);
      },
    };
  };
  const writer = new MetadataWriter(writerClient);
  let optIns: Readonly<Record<string, number>> = {};
  const approvals = new ApprovalModes({
    store,
    writer,
    log,
    held,
    optIns: {
      load: () => optIns,
      save: (next) => {
        optIns = { ...next };
      },
    },
  });
  const responder = new UnattendedResponder({ store, modes: approvals, broker, held });
  const rules: PerChangeRules = new PerChangeRules({
    store,
    client,
    writer,
    broker,
    holds: (sessionID): boolean => box.review?.perChange(sessionID) === true,
    wanted: (sessionID) => box.review?.wantedMode(sessionID),
    rootFolder: () => sandbox.work,
    log,
    ...(leftoverMs === undefined ? {} : { leftoverMs }),
  });
  box.rules = rules;
  const review: ReviewModes = new ReviewModes({
    store,
    writer,
    log,
    defaultMode: () => 'perTask',
    rules,
  });
  box.review = review;
  return {
    actions,
    broker,
    approvals,
    responder,
    rules,
    review,
    dispose: () => {
      review.dispose();
      rules.dispose();
      responder.dispose();
      approvals.dispose();
      broker.dispose();
      actions.dispose();
    },
  };
}

/** The tool calls of a session, as the store keeps them (an open session). */
const toolsOf = (store: SessionStore, sessionID: string): ToolPart[] =>
  store
    .messages(sessionID)
    .flatMap((message) => (message.kind === 'assistant' ? message.parts : []))
    .filter((part): part is ToolPart => part.kind === 'tool');

const pathOf = (part: ToolPart) => (isRecord(part.input) ? part.input.path : undefined);

/** The session's rules and metadata as OpenCode has them. */
async function recordOf(setup: Setup, sessionID: string) {
  const record = await setup.second().session(sessionID);
  const permissions = Array.isArray(record?.permissions) ? record.permissions : [];
  const metadata: Json = isRecord(record?.metadata) ? record.metadata : {};
  return { permissions: parseRules(permissions) ?? [], metadata };
}

/** The rules OpenCode lists for an agent once its catalog has loaded (probes-per-change P3). */
async function agentRules(setup: Setup, agent: string): Promise<Rule[]> {
  const client = setup.second();
  let found: Rule[] | undefined;
  for (let i = 0; i < 100 && found === undefined; i++) {
    const listed = await client.agents(setup.sandbox.work);
    const entry = listed.find((each) => isRecord(each) && each.id === agent);
    const rules = isRecord(entry) ? parseRules(entry.permissions) : undefined;
    if (rules && rules.length > 1) found = rules;
    else await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!found) throw new Error(`no rules for ${agent}`);
  return found;
}

function files(setup: Setup, entries: Record<string, string>): void {
  for (const [name, content] of Object.entries(entries)) {
    const path = join(setup.sandbox.work, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}
const text = (setup: Setup, name: string) => readFileSync(join(setup.sandbox.work, name), 'utf8');

describe.each(TARGETS)('OpenCode $version: review mode "per change"', ({ binary, version }) => {
  it('SPEC-PERM-06 AC-2, AC-3, SPEC-PERM-04 AC-3: with agent Build each edit waits held, also while unattended (the shell call next to it is approved, a config deny stays a deny); `once` writes it; leaving gives back the rules exactly', async () => {
    const setup = await connect(binary, version, {
      config: { permissions: [rule('shell', '*', 'ask'), rule('edit', 'cfg/*', 'deny')] },
    });
    const { store, mock } = setup;
    files(setup, { 'free.txt': 'v\n', 'cfg/a.txt': 'v\n' });
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const own = [rule('shell', 'rm *', 'deny'), rule('edit', 'secret/*', 'deny')];
    await setup.second().updateSession(id, { permissions: own });
    await until('the store has the rules', () => store.session(id)?.permissions?.length === 2);
    const before = (await recordOf(setup, id)).permissions;
    expect(before).toEqual(own);

    const window = windowOf(setup);
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    const build = await agentRules(setup, 'build');
    const entered = await recordOf(setup, id);
    const ours = editRulesFor([...build, ...own]);
    expect(entered.permissions).toEqual([...own, ...ours]);
    expect(entered.metadata[MARKER_KEY]).toEqual({ agent: 'build', rules: ours });
    // The config's deny and the session's own deny come after `edit * ask`.
    expect(ours[0]).toEqual(rule('edit', '*', 'ask'));
    expect(ours).toContainEqual(rule('edit', 'cfg/*', 'deny'));
    expect(ours.at(-1)).toEqual(rule('edit', 'secret/*', 'deny'));

    expect(await window.approvals.set(id, 'unattended')).toEqual({ ok: true });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PERCHANGE'), notAfterTool),
        calls: [shell('echo hi'), edit('cfg/a.txt', 'v', 'w'), edit('free.txt', 'v', 'w')],
      },
      { kind: 'text', when: both(fromUser('PERCHANGE'), afterTool), text: 'Done.' },
    );
    await window.actions.send(id, 'PERCHANGE');
    await until('the edit waits', () =>
      store.permissions(id).some((request) => request.action === 'edit'),
    );
    await until('the shell call ran and the denied edit failed', () => {
      const tools = toolsOf(store, id);
      return (
        tools.some((tool) => tool.name === 'shell' && tool.status === 'completed') &&
        tools.some((tool) => pathOf(tool) === 'cfg/a.txt' && tool.status === 'error')
      );
    });
    const request = store.permissions(id).find((each) => each.action === 'edit');
    expect(request?.resources.join()).toContain('free.txt');
    // Held: not answered by unattended mode, not counted as an approval it waits for; the notifier
    // still says it needs the user.
    expect(window.rules.held(request!)).toBe(true);
    expect(window.broker.replying(request!.id)).toBe(false);
    expect(window.approvals.pendingAt(id)).toBe(0);
    expect(window.responder.refused(request!.id)).toBe(true);
    expect(text(setup, 'free.txt')).toBe('v\n');
    expect(store.permissions(id)).toHaveLength(1);

    // `once` only once its deny check against the agent passed (M3).
    await until('the deny check passed', () => window.rules.allowable(request!));
    expect(await window.broker.accept(id, request!.id)).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(text(setup, 'free.txt')).toBe('w\n');
    expect(text(setup, 'cfg/a.txt')).toBe('v\n');
    expect(window.rules.observedWritesWithoutReview(id)).toEqual([]);

    expect(await window.approvals.set(id, 'asConfigured')).toEqual({ ok: true });
    expect(await window.review.set(id, 'perTask')).toEqual({ ok: true });
    const left = await recordOf(setup, id);
    expect(left.permissions).toEqual(before);
    expect(left.metadata[MARKER_KEY]).toBeUndefined();
    // Logs: IDs and counts, never a path or a rule.
    expect(setup.lines.filter((line) => /free\.txt|cfg\/|secret\/|rm \*/.test(line))).toEqual([]);
    window.dispose();
  }, 120_000);

  it('SPEC-PERM-06 AC-1: with agent Plan edits outside its folder stay denied: no request, nothing written', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    files(setup, { 'free.txt': 'v\n' });
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    await setup.second().request('POST', `/api/session/${id}/agent`, { body: { agent: 'plan' } });
    await until('the agent is plan', () => store.session(id)?.agent === 'plan');
    const window = windowOf(setup);
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    const plan = await agentRules(setup, 'plan');
    expect((await recordOf(setup, id)).permissions).toEqual(editRulesFor(plan));
    const asked: string[] = [];
    const subscription = store.onDidChange(() => {
      for (const request of store.permissions(id)) asked.push(request.action);
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PLANEDIT'), notAfterTool),
        calls: [edit('free.txt', 'v', 'w')],
      },
      { kind: 'text', when: both(fromUser('PLANEDIT'), afterTool), text: 'Done.' },
    );
    await window.actions.send(id, 'PLANEDIT');
    await until('the turn ended', idle(setup, id));
    subscription.dispose();
    expect(asked).toEqual([]);
    expect(toolsOf(store, id).map((tool) => tool.status)).toEqual(['error']);
    expect(text(setup, 'free.txt')).toBe('v\n');
    window.dispose();
  }, 120_000);

  it("SPEC-CHG-11 AC-2, SPEC-PERM-06 (children, the race): a subagent's edit is held too; a subagent whose agent denies edits writes nothing, by its own rules or by the client-side reject", async () => {
    const setup = await connect(binary, version, {
      config: {
        agents: {
          reviewer: {
            mode: 'subagent',
            description: 'Reviews',
            permissions: [rule('edit', '*', 'deny')],
          },
        },
      },
    });
    const { store, mock } = setup;
    files(setup, { 'free.txt': 'v\n', 'rev.txt': 'v\n' });
    // Every session open, so the store keeps the children's calls too.
    store.registerOpenSessions(() => store.sessions().map((session) => session.id));
    const id = await newSession(setup);
    const window = windowOf(setup);
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    const childOf = (known: Set<string>) =>
      store.sessions().find((session) => session.parentID === id && !known.has(session.id))?.id;

    // A child of `general`: its edit is held, and only the user's answer writes it.
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENTGEN'), notAfterTool),
        calls: [subagentCall('KIDGEN')],
      },
      { kind: 'text', when: both(fromUser('PARENTGEN'), afterTool), text: 'Parent done.' },
      {
        kind: 'tools',
        when: both(fromUser('KIDGEN'), notAfterTool),
        calls: [edit('free.txt', 'v', 'w')],
      },
      { kind: 'text', when: both(fromUser('KIDGEN'), afterTool), text: 'Child done.' },
    );
    await window.actions.send(id, 'PARENTGEN');
    await until('the child asks', () =>
      store.permissions().some((request) => request.sessionID !== id),
    );
    const general = store.permissions().find((request) => request.sessionID !== id)!;
    expect(window.rules.held(general)).toBe(true);
    const generalRules = await agentRules(setup, 'general');
    await until(
      "the child's rules are its agent's",
      () =>
        JSON.stringify(store.session(general.sessionID)?.permissions) ===
        JSON.stringify(editRulesFor(generalRules)),
    );
    expect(text(setup, 'free.txt')).toBe('v\n');
    await until('the deny check passed', () => window.rules.allowable(general));
    expect(await window.broker.accept(id, general.id)).toEqual({ ok: true });
    // Subagents run in the background (2.4.x): the parent's turn may end before the child's.
    await until('the child wrote', () => text(setup, 'free.txt') === 'w\n');
    await until(
      'the child and the parent are idle',
      () =>
        mock.turns().some(both(fromUser('KIDGEN'), afterTool)) &&
        idle(setup, general.sessionID)() &&
        idle(setup, id)(),
      60_000,
    );

    // A child of `reviewer` (edits denied): whichever comes first, its rules or its edit, the edit
    // is not written.
    const known = new Set([general.sessionID]);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENTREV'), notAfterTool),
        calls: [subagentCall('KIDREV', { agent: 'reviewer' })],
      },
      { kind: 'text', when: both(fromUser('PARENTREV'), afterTool), text: 'Parent done.' },
      {
        kind: 'tools',
        when: both(fromUser('KIDREV'), notAfterTool),
        calls: [edit('rev.txt', 'v', 'w')],
      },
      { kind: 'text', when: both(fromUser('KIDREV'), afterTool), text: 'Child done.' },
    );
    await window.actions.send(id, 'PARENTREV');
    await until('the reviewer child is there', () => childOf(known) !== undefined);
    const reviewer = childOf(known)!;
    await until(
      'the reviewer child is done',
      () =>
        toolsOf(store, reviewer).some((tool) => tool.state === 'done') && idle(setup, reviewer)(),
      60_000,
    );
    expect(text(setup, 'rev.txt')).toBe('v\n');
    expect(toolsOf(store, reviewer).map((tool) => [pathOf(tool), tool.status])).toEqual([
      ['rev.txt', 'error'],
    ]);
    expect(store.permissions()).toEqual([]);
    const reviewerRules = await agentRules(setup, 'reviewer');
    expect(editRulesFor(reviewerRules).at(-1)).toEqual(rule('edit', '*', 'deny'));
    await until(
      "the child's rules are its agent's",
      () =>
        JSON.stringify(store.session(reviewer)?.permissions) ===
        JSON.stringify(editRulesFor(reviewerRules)),
    );
    // A request the race let through was rejected by this window, never answered otherwise.
    const answered = setup.lines.filter((line) => line.startsWith('info Approved permission'));
    expect(answered).toEqual([]);
    window.dispose();
  }, 180_000);

  it("SPEC-PERM-06 (the race, m7): a reviewer subagent's edit asked before its rules are written is rejected by this window: the model gets the message, nothing is written", async () => {
    const setup = await connect(binary, version, {
      config: {
        agents: {
          reviewer: {
            mode: 'subagent',
            description: 'Reviews',
            permissions: [rule('edit', '*', 'deny')],
          },
        },
      },
    });
    const { store, mock } = setup;
    files(setup, { 'rev.txt': 'v\n' });
    store.registerOpenSessions(() => store.sessions().map((session) => session.id));
    const id = await newSession(setup);
    // The PATCHes of a child wait until its edit request was asked and answered: the edit runs
    // under the parent's copied rules (`edit * ask`), so only the client-side check can deny it.
    const asked = new Set<string>();
    const subscription = store.onDidChange(() => {
      for (const request of store.permissions()) {
        if (request.action === 'edit') asked.add(request.sessionID);
      }
    });
    const window = windowOf(setup, async (sessionID) => {
      if (sessionID === id) return;
      await until(
        'the child asked and was answered',
        () => asked.has(sessionID) && store.permissions(sessionID).length === 0,
        60_000,
      ).catch(() => undefined);
    });
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENTRACE'), notAfterTool),
        calls: [subagentCall('KIDRACE', { agent: 'reviewer' })],
      },
      { kind: 'text', when: both(fromUser('PARENTRACE'), afterTool), text: 'Parent done.' },
      {
        kind: 'tools',
        when: both(fromUser('KIDRACE'), notAfterTool),
        calls: [edit('rev.txt', 'v', 'w')],
      },
      { kind: 'text', when: both(fromUser('KIDRACE'), afterTool), text: 'Child done.' },
    );
    await window.actions.send(id, 'PARENTRACE');
    await until('the child asked', () => asked.size > 0, 60_000);
    const child = [...asked][0]!;
    await until(
      'the child went on after the reject',
      () => mock.turns().some(both(fromUser('KIDRACE'), afterTool)),
      60_000,
    );
    const next = mock.turns().find(both(fromUser('KIDRACE'), afterTool));
    const results = (next?.body.messages ?? [])
      .filter((message) => message.role === 'tool')
      .map((message) =>
        typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
      );
    expect(results.at(-1)).toContain(AGENT_DENIED);
    expect(text(setup, 'rev.txt')).toBe('v\n');
    expect(
      setup.lines.filter((line) => line.startsWith('info Rejected held edit request')),
    ).toHaveLength(1);
    expect(setup.lines.filter((line) => line.startsWith('info Approved permission'))).toEqual([]);
    // The child's rules land afterwards: its agent's.
    const reviewerRules = await agentRules(setup, 'reviewer');
    await until(
      "the child's rules are its agent's",
      () =>
        JSON.stringify(store.session(child)?.permissions) ===
        JSON.stringify(editRulesFor(reviewerRules)),
      30_000,
    );
    await until('the child is idle', idle(setup, child), 60_000);
    subscription.dispose();
    window.dispose();
  }, 180_000);

  it('R8: both keys of a session in "per change" dropped by another client, then a switch to plan: an edit under unattended mode is held and rejected, in the window that wrote the rules and in a fresh one; a fresh window then leaves a marker without rules', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    files(setup, { 'free.txt': 'v\n' });
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    // Leftovers wait for their later pass longer than this test: what holds is the list (R8).
    const LONG = 600_000;
    let window = windowOf(setup, undefined, LONG);
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    const build = await agentRules(setup, 'build');
    expect((await recordOf(setup, id)).permissions).toEqual(editRulesFor(build));
    // Another client writes the metadata without our keys: the marker and the modes go.
    await setup.second().updateSession(id, { metadata: {} });
    await until(
      'the store lost the keys',
      () => !isRecord(store.session(id)?.metadata?.[MARKER_KEY]),
    );
    await setup.second().request('POST', `/api/session/${id}/agent`, { body: { agent: 'plan' } });
    await until('the agent is plan', () => store.session(id)?.agent === 'plan');
    // Our block is still there; plan denies the edit, our `edit * ask` after it would ask.
    expect((await recordOf(setup, id)).permissions).toEqual(editRulesFor(build));
    for (const [round, word] of ['RLEFTSAME', 'RLEFTFRESH'].entries()) {
      if (round === 1) {
        window.dispose();
        window = windowOf(setup, undefined, LONG);
      }
      expect(await window.approvals.set(id, 'unattended')).toEqual({ ok: true });
      const rejectedBefore = setup.lines.filter((line) =>
        line.startsWith('info Rejected held edit request'),
      ).length;
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser(word), notAfterTool),
          calls: [edit('free.txt', 'v', 'w')],
        },
        { kind: 'text', when: both(fromUser(word), afterTool), text: 'Done.' },
      );
      await window.actions.send(id, word);
      await until(
        'the model went on after the edit',
        () => mock.turns().some(both(fromUser(word), afterTool)),
        60_000,
      );
      await until('the turn ended', idle(setup, id), 60_000);
      expect(text(setup, 'free.txt')).toBe('v\n');
      expect(toolsOf(store, id).map((tool) => tool.status)).toEqual(
        Array.from({ length: round + 1 }, () => 'error'),
      );
      // The model got this window's reject, not OpenCode's own deny.
      const results = (mock.turns().find(both(fromUser(word), afterTool))?.body.messages ?? [])
        .filter((message) => message.role === 'tool')
        .map((message) =>
          typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
        );
      expect(results.at(-1)).toContain(AGENT_DENIED);
      expect(
        setup.lines.filter((line) => line.startsWith('info Rejected held edit request')),
      ).toHaveLength(rejectedBefore + 1);
      expect(setup.lines.filter((line) => line.startsWith('info Approved permission'))).toEqual([]);
      expect(await window.approvals.set(id, 'asConfigured')).toEqual({ ok: true });
    }
    // A fresh window whose leftovers pass at once: a marker without rules, so every window holds it.
    window.dispose();
    window = windowOf(setup, undefined, 0);
    await until('a marker without rules', () => {
      const marker = store.session(id)?.metadata?.[MARKER_KEY];
      return isRecord(marker) && Array.isArray(marker.rules) && marker.rules.length === 0;
    });
    const record = await recordOf(setup, id);
    expect(record.metadata[MARKER_KEY]).toEqual({ agent: 'plan', rules: [], changed: true });
    expect(record.permissions).toEqual(editRulesFor(build));
    expect(setup.lines.filter((line) => /free\.txt/.test(line))).toEqual([]);
    window.dispose();
  }, 180_000);

  it('m5 (probe): a session without an agent gets the rules of the agent OpenCode runs, whether the default agent is a primary agent, a subagent or unknown', async () => {
    const facts: Record<string, unknown>[] = [];
    for (const defaultAgent of ['plan', 'reviewer', 'nope']) {
      const setup = await connect(binary, version, {
        config: {
          default_agent: defaultAgent,
          agents: {
            reviewer: {
              mode: 'subagent',
              description: 'Reviews',
              permissions: [rule('edit', '*', 'deny')],
            },
          },
        },
      });
      const { store, mock } = setup;
      const id = await newSession(setup);
      store.registerOpenSessions(() => [id]);
      const window = windowOf(setup);
      const outcome = await window.review.set(id, 'perChange');
      const marker = (await recordOf(setup, id)).metadata[MARKER_KEY];
      const word = `DEFAULT${defaultAgent.toUpperCase()}`;
      mock.script({ kind: 'text', when: fromUser(word), text: 'Hi.' });
      await window.actions.send(id, word);
      await until('the turn ended', idle(setup, id), 60_000);
      const ran = store
        .messages(id)
        .flatMap((message) => (message.kind === 'assistant' ? [message.agent] : []))
        .at(-1);
      const fact = {
        defaultAgent,
        sessionAgent: store.session(id)?.agent,
        ran,
        ok: outcome.ok,
        markerAgent: isRecord(marker) ? marker.agent : undefined,
      };
      facts.push(fact);
      window.dispose();
      // Written: for the agent OpenCode runs. Not written: the mode is not set (no hold claimed).
      if (fact.ok) expect(fact.markerAgent).toBe(ran);
      else expect(store.session(id)?.metadata).not.toHaveProperty(MARKER_KEY);
    }
    console.log(`m5 probe ${version}: ${JSON.stringify(facts)}`);
  }, 240_000);
});
