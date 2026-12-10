// The form cards (SPEC-PERM-05, SPEC-SUB-03) against the released OpenCode binaries and the mock
// LLM: the questions of the `question` tool answered, dismissed with and without a reason, a
// subagent's questions answered from its parent's chat editor, and questions answered in another
// client. Field types only MCP elicitation produces (number, boolean, multiselect, external, `when`)
// have no source here: tests/unit/chat-forms.test.ts and tests/webview/form*.test.ts* cover them.
import { afterEach, describe, expect, it } from 'vitest';
import { ChatActionRunner } from '../../src/chat/actions';
import type { ViewTool } from '../../src/chat/protocol';
import { viewMessages, viewSession } from '../../src/chat/view';
import { FormBroker } from '../../src/permissions/forms';
import type { FormRequest } from '../../src/store/model';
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

/** An own answer: user content, so it must reach OpenCode and the model, and no log line. */
const OWN_ANSWER = 'own-answer-7f3c-never-logged';
/** A reason for Dismiss: user content too. */
const REASON = 'reason-91d2-never-logged';

/** The `question` call of the issue's AC-1: one choice of A, B, C, and a second question. */
const ask: ToolCall = {
  name: 'question',
  args: {
    questions: [
      {
        question: 'Which one?',
        header: 'Pick',
        options: ['A', 'B', 'C'].map((label) => ({ label, description: `Option ${label}` })),
      },
      {
        question: 'Anything else?',
        header: 'Else',
        options: [{ label: 'Nothing', description: 'Nothing else' }],
      },
    ],
  },
};

/**
 * OpenCode 2.4.x allows the `question` tool only to its primary agents (Build, Plan): a subagent
 * asks once the configuration allows it.
 */
const CHILD_ASKS = { permissions: [{ action: 'question', resource: '*', effect: 'allow' }] };
const subagentCall = (prompt: string): ToolCall => ({
  name: 'subagent',
  args: { agent: 'general', description: 'Child task', prompt },
});

/** The chat editor's actions and form broker on the stack's connection and store. */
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
  const broker = new FormBroker(deps);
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
const pendingOf = (setup: Setup, broker: FormBroker, sessionID: string) =>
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

/** The pending forms, waited for until there is one. */
async function asked(setup: Setup): Promise<FormRequest> {
  await until('a form is pending', () => setup.store.forms().length === 1);
  const [form] = setup.store.forms();
  if (!form) throw new Error('no form');
  return form;
}

/** No log line holds user content: the own answer and the reason (SPEC-PLAT-04). */
const noUserContent = (setup: Setup) => {
  for (const secret of [OWN_ANSWER, REASON]) {
    expect(setup.lines.filter((line) => line.includes(secret))).toEqual([]);
  }
};

describe.each(TARGETS)('OpenCode $version: form cards', ({ binary, version }) => {
  it('SPEC-PERM-05 AC-1: questions A/B/C, answering B and an own answer: the card goes and the agent goes on with the answers; no answer in the log', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('ASK'), notAfterTool), calls: [ask] },
      { kind: 'text', when: both(fromUser('ASK'), afterTool), text: 'Thanks.' },
    );
    await actions.send(id, 'ASK');
    const form = await asked(setup);
    expect(pendingOf(setup, broker, id)).toEqual([
      {
        id: form.id,
        kind: 'question',
        text: 'Which one?',
        questions: true,
        fields: [
          expect.objectContaining({
            type: 'string',
            key: 'q0',
            title: 'Pick',
            description: 'Which one?',
            options: ['A', 'B', 'C'].map((label) => ({
              value: label,
              label,
              description: `Option ${label}`,
            })),
          }),
          expect.objectContaining({ type: 'string', key: 'q1', title: 'Else' }),
        ],
      },
    ]);
    // The row of the call waits for the card, and shows the questions.
    await until('the question row waits', () => toolsOf(setup, id)[0]?.status === 'waiting');
    expect(toolsOf(setup, id)[0]?.questions).toEqual([
      { title: 'Pick', text: 'Which one?' },
      { title: 'Else', text: 'Anything else?' },
    ]);

    expect(await broker.submit(id, form.id, { q0: 'B', q1: OWN_ANSWER })).toEqual({ ok: true });
    await until('the card is gone', () => pendingOf(setup, broker, id).length === 0);
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('succeeded');
    // The agent went on with the answers.
    const after = mock.turns().find(both(fromUser('ASK'), afterTool));
    expect(after?.text).toContain('B');
    expect(after?.text).toContain(OWN_ANSWER);
    // At its place in the history: the questions with the answers, and no note.
    expect(toolsOf(setup, id)).toEqual([
      expect.objectContaining({
        name: 'question',
        status: 'completed',
        questions: [
          { title: 'Pick', text: 'Which one?', answers: ['B'] },
          { title: 'Else', text: 'Anything else?', answers: [OWN_ANSWER] },
        ],
      }),
    ]);
    expect(toolsOf(setup, id)[0]?.permissionNote).toBeUndefined();
    expect(setup.lines).toContain(`debug Answered form ${form.id}`);
    noUserContent(setup);
    dispose();
  });

  it('SPEC-PERM-05: Dismiss with a reason: the agent gets the reason and goes on; no reason in the log', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('WHY'), notAfterTool), calls: [ask] },
      { kind: 'text', when: both(fromUser('WHY'), afterTool), text: 'Understood.' },
    );
    await actions.send(id, 'WHY');
    const form = await asked(setup);
    expect(await broker.dismiss(id, form.id, `  ${REASON}  `)).toEqual({ ok: true });
    await until('the card is gone', () => pendingOf(setup, broker, id).length === 0);
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('succeeded');
    expect(mock.turns().find(both(fromUser('WHY'), afterTool))?.text).toContain(REASON);
    expect(toolsOf(setup, id)[0]?.permissionNote).toBeUndefined();
    expect(setup.lines).toContain(`debug Dismissed (with a reason) form ${form.id}`);
    noUserContent(setup);
    dispose();
  });

  it('SPEC-PERM-05: "Dismiss and stop" (no reason): the turn ends interrupted, the agent does not go on', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('STOP'), notAfterTool), calls: [ask] },
      { kind: 'text', when: both(fromUser('STOP'), afterTool), text: 'Went on.' },
    );
    await actions.send(id, 'STOP');
    const form = await asked(setup);
    expect(await broker.dismiss(id, form.id, '   ')).toEqual({ ok: true });
    await until('the card is gone', () => pendingOf(setup, broker, id).length === 0);
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('interrupted');
    expect(mock.turns().some(both(fromUser('STOP'), afterTool))).toBe(false);
    expect(toolsOf(setup, id)[0]?.permissionNote).toBeUndefined();
    expect(setup.lines).toContain(`debug Dismissed (without a reason) form ${form.id}`);
    dispose();
  });

  it("SPEC-SUB-03: a subagent's questions are answered from its parent's chat editor, on the subagent's route", async () => {
    const setup = await connect(binary, version, { config: CHILD_ASKS });
    const { store, mock } = setup;
    const parent = await newSession(setup);
    store.registerOpenSessions(() => [parent]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD')],
      },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started.' },
      { kind: 'text', when: fromUser('background-result'), text: 'Noted.' },
      { kind: 'tools', when: both(fromUser('CHILD'), notAfterTool), calls: [ask] },
      { kind: 'text', when: both(fromUser('CHILD'), afterTool), text: 'Child done.' },
    );
    await actions.send(parent, 'PARENT');
    const form = await asked(setup);
    expect(form.sessionID).not.toBe(parent);
    expect(store.descendants(parent).map((session) => session.id)).toContain(form.sessionID);
    // In the parent's pending area, naming the subagent.
    const [card] = pendingOf(setup, broker, parent);
    expect(card).toEqual(expect.objectContaining({ id: form.id, kind: 'question' }));
    expect(card?.subagent).toBeTruthy();
    // A form of another tree is not answered from here.
    expect(broker.pendingIn('ses_other', form.id)).toBeUndefined();

    expect(await broker.submit(parent, form.id, { q0: 'C' })).toEqual({ ok: true });
    expect(
      setup.lines.some((line) =>
        line.includes(`POST /api/session/${form.sessionID}/form/${form.id}/reply`),
      ),
    ).toBe(true);
    await until('the child went on', () => mock.turns().some(both(fromUser('CHILD'), afterTool)));
    await until('the child is idle', () => store.serverStatus(form.sessionID) === 'idle');
    expect(store.forms()).toEqual([]);
    dispose();
    // Two turns and a subagent: more than the default.
  }, 120_000);

  it("SPEC-SUB-03 at depth 2 (#304): a grandchild's questions are answered from the root's chat editor, on the grandchild's own route; its card names the chain, and every chat editor's card goes", async () => {
    const setup = await connect(binary, version, { config: deepConfig(2) });
    const { store, mock } = setup;
    const root = await newSession(setup);
    store.registerOpenSessions(() => [root]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('LVL1X')],
      },
      {
        kind: 'tools',
        when: both(fromUser('LVL1X'), notAfterTool),
        calls: [subagentCall('LVL2X')],
      },
      { kind: 'tools', when: both(fromUser('LVL2X'), notAfterTool), calls: [ask] },
      { kind: 'text', when: both(fromUser('LVL2X'), afterTool), text: 'Grandchild done.' },
      { kind: 'text', when: both(fromUser('LVL1X'), afterTool), text: 'Child done.' },
    );
    await actions.send(root, 'PARENT');
    const form = await asked(setup);
    const child = store.descendants(root).find((d) => store.session(d.id)?.parentID === root)?.id;
    expect(store.session(form.sessionID)?.parentID).toBe(child);
    // In the root's pending area, naming the subagent and where it sits.
    const [card] = pendingOf(setup, broker, root);
    expect(card).toEqual(
      expect.objectContaining({
        id: form.id,
        kind: 'question',
        subagent: 'general',
        under: ['general'],
      }),
    );
    // The subagent's chat editor has it as its direct child's, the grandchild's own as its own.
    const [middle] = pendingOf(setup, broker, child ?? '');
    expect(middle?.id).toBe(form.id);
    expect(middle?.subagent).toBe('general');
    expect(middle?.under).toBeUndefined();
    const [own] = pendingOf(setup, broker, form.sessionID);
    expect(own?.id).toBe(form.id);
    expect(own?.subagent).toBeUndefined();
    // A form of another tree is not answered from here.
    expect(broker.pendingIn('ses_other', form.id)).toBeUndefined();

    expect(await broker.submit(root, form.id, { q0: 'C' })).toEqual({ ok: true });
    expect(
      setup.lines.some((line) =>
        line.includes(`POST /api/session/${form.sessionID}/form/${form.id}/reply`),
      ),
    ).toBe(true);
    await until('the grandchild went on', () =>
      mock.turns().some(both(fromUser('LVL2X'), afterTool)),
    );
    await until('the grandchild is idle', () => store.serverStatus(form.sessionID) === 'idle');
    expect(store.forms()).toEqual([]);
    for (const id of [root, child ?? '', form.sessionID]) {
      expect(pendingOf(setup, broker, id), id).toEqual([]);
    }
    dispose();
    // Three turns and two subagents: more than the default.
  }, 180_000);

  it('SPEC-PERM-05, SPEC-SUB-05: Stop while questions wait: the card goes, the call says "Withdrawn", and the turn ends', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('HALT'), notAfterTool), calls: [ask] },
      { kind: 'text', when: both(fromUser('HALT'), afterTool), text: 'Went on.' },
    );
    await actions.send(id, 'HALT');
    const form = await asked(setup);
    expect(await actions.cancel(id)).toEqual({ ok: true });
    await until('the card is gone', () => pendingOf(setup, broker, id).length === 0);
    await until('the turn ended', idle(setup, id));
    expect(store.forms()).toEqual([]);
    expect(store.form(form.id)).toBeUndefined();
    expect(mock.turns().some(both(fromUser('HALT'), afterTool))).toBe(false);
    await until('the call says so', () => toolsOf(setup, id)[0]?.permissionNote === 'withdrawn');
    dispose();
  });

  it('SPEC-PERM-05: answered in another client: the card goes, the call says so, and a late answer from here is no error', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const { actions, broker, dispose } = editorOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('ELSEWHERE'), notAfterTool), calls: [ask] },
      { kind: 'text', when: both(fromUser('ELSEWHERE'), afterTool), text: 'Done.' },
    );
    await actions.send(id, 'ELSEWHERE');
    const form = await asked(setup);
    // The TUI answers; this window answers at the same time: whether the event or the 409/404
    // comes first, the outcome is the same.
    await setup.second().replyForm(id, form.id, { q0: 'A' });
    expect(await broker.submit(id, form.id, { q0: 'B' })).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(store.forms()).toEqual([]);
    expect(toolsOf(setup, id)).toEqual([
      expect.objectContaining({ status: 'completed', permissionNote: 'answered-elsewhere' }),
    ]);
    expect(setup.lines.filter((line) => line.startsWith('warn '))).toEqual([]);
    dispose();
  });
});
