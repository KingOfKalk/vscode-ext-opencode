// @vitest-environment jsdom
// SPEC-CHAT-02, SPEC-CFG-07, SPEC-PERM-01, SPEC-CHAT-05, -07, -14 (issue 202, issue 193): the compact
// input toolbar. Icon and value only on the pickers (the whole text is the name and the tooltip),
// agent names with a capital, the provider in the header, the hint of the text box that follows the
// state, and Stop always at the right end with Queue or Send left of it (#219). Each list, count and text is
// tried with 0, 1, n and a very large one.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewAgentList,
  ViewSession,
} from '../../src/chat/protocol';
import { MAX_PROMPT_LENGTH, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { keepsKeys } from '../../src/webview/page-keys';
import { agentListOf } from '../../src/webview/state';
import { agentLabel } from '../../src/webview/pickers';

const identity = (key: string, ...args: unknown[]) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

const BASE: ViewSession = {
  id: 'ses_a',
  title: 'Compact toolbar',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  approval: 'asConfigured',
  agent: 'build',
  model: 'claude-sonnet-5-5',
  modelLabel: 'Claude Sonnet 5.5',
  provider: 'Anthropic',
  agentPicker: true,
};

/**
 * What a test says about the session, and the agent list the host sends beside it (#188): none of
 * `agents` is the default list of two, `null` is no list.
 */
type Given = Partial<ViewSession> & { agents?: ViewAgentList | null };
const AGENTS: ViewAgentList = { list: [{ name: 'build' }, { name: 'plan' }] };
const split = ({ agents, ...session }: Given) => ({
  session,
  agents: agents === undefined ? AGENTS : (agents ?? undefined),
});

function init(given: Given = {}, strings?: ChatStrings): InitMessage {
  const { session, agents } = split(given);
  return {
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings: strings ?? chatStrings(identity),
    theme: 'dark',
    session: { ...BASE, ...session },
    ...(agents ? { agents } : {}),
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages: [],
  };
}

describe('the compact input toolbar (issue 202, issue 193)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: unknown[];
  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const open = async (session: Given = {}, strings?: ChatStrings) => {
    stop = start(api, root);
    await host(init(session, strings));
  };
  const patch = ({ agents, ...session }: Given) =>
    host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...BASE, ...session },
      ...(agents ? { agents } : {}),
    });
  const byId = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const field = () => root.querySelector<HTMLTextAreaElement>('[data-oc-id="chat.input"]');
  const toolbar = () => byId('chat.input-toolbar')[0] as HTMLElement;

  beforeEach(() => {
    posted = [];
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
  });

  describe('agentListOf: the agent list of a host message (issue 188)', () => {
    it('0, 1, n and very many entries; a bad entry is dropped, `more` counts only as a whole number from 1', () => {
      expect(agentListOf(undefined)).toBeUndefined();
      expect(agentListOf({ list: 'x' })).toBeUndefined();
      expect(agentListOf({ list: [] })).toEqual({ list: [] });
      expect(agentListOf({ list: [{ name: 'build' }] })).toEqual({ list: [{ name: 'build' }] });
      expect(
        agentListOf({
          list: [{ name: 'a', description: 'd' }, { name: '' }, { name: 3 }, null],
          more: 2,
        }),
      ).toEqual({ list: [{ name: 'a', description: 'd' }], more: 2 });
      for (const more of [0, -1, 1.5, '3', undefined]) {
        expect(agentListOf({ list: [], more })).toEqual({ list: [] });
      }
      const many = Array.from({ length: 200 }, (_, index) => ({
        name: `${String(index)}-`.padEnd(256, 'n'),
        description: 'd'.repeat(300),
      }));
      expect(agentListOf({ list: many, more: 1000 })).toEqual({ list: many, more: 1000 });
    });
  });

  describe('the pickers: icon and value only', () => {
    // SPEC-PERM-01 AC-1
    it('shows "Build", the model and the mode; the whole text is the name and the first line of the tooltip', async () => {
      await open();
      const agent = byId('chat.agent-picker')[0] as HTMLElement;
      const model = byId('chat.model-picker')[0] as HTMLElement;
      const approval = byId('chat.approval-picker')[0] as HTMLElement;
      expect([agent.textContent, model.textContent, approval.textContent]).toEqual([
        'Build',
        'Claude Sonnet 5.5',
        'As configured',
      ]);
      expect(agent.getAttribute('aria-label')).toBe('Agent: Build');
      expect(model.getAttribute('aria-label')).toBe('Model: Claude Sonnet 5.5 (Anthropic)');
      expect(approval.getAttribute('aria-label')).toBe('Approval: As configured');
      expect(agent.title.split('\n')[0]).toBe('Agent: Build');
      expect(model.title.split('\n')[0]).toBe('Model: Claude Sonnet 5.5 (Anthropic)');
      expect(approval.title.split('\n')[0]).toBe('Approval: As configured');
      // Found by their names, as a screen reader finds them.
      for (const name of ['Agent: Build', /^Model: Claude/, 'Approval: As configured']) {
        expect(within(toolbar()).getByRole('button', { name })).toBeTruthy();
      }
    });

    it('names no provider in the tooltip while the catalog does not know it', async () => {
      await open({ provider: undefined });
      expect(byId('chat.model-picker')[0]?.getAttribute('aria-label')).toBe(
        'Model: Claude Sonnet 5.5',
      );
    });

    it('a model and a provider of 200 characters stay whole in the page; the style sheet cuts them', async () => {
      const model = 'M'.repeat(200);
      const provider = 'P'.repeat(200);
      await open({ modelLabel: model, provider });
      expect(byId('chat.model-picker-text')[0]?.textContent).toBe(model);
      expect(byId('chat.model-picker')[0]?.getAttribute('aria-label')).toBe(
        `Model: ${model} (${provider})`,
      );
      expect(byId('chat.provider')[0]?.textContent).toBe(`Provider ${provider}`);
    });

    it('a session with no model and no agent yet shows the defaults', async () => {
      await open({
        agent: undefined,
        model: undefined,
        modelLabel: undefined,
        provider: undefined,
      });
      expect(byId('chat.agent-picker')[0]?.textContent).toBe('Default agent');
      expect(byId('chat.model-picker')[0]?.textContent).toBe('Default model');
    });

    it('the hover and the focus of a toolbar control are the style sheet; every control has the shared class', async () => {
      await open();
      const controls = byId('chat.input-controls')[0] as HTMLElement;
      const buttons = [...controls.querySelectorAll('button')];
      expect(buttons.length).toBeGreaterThanOrEqual(4);
      for (const button of buttons)
        expect(button.classList.contains('oc-picker-button')).toBe(true);
    });
  });

  describe('agent names with a capital first letter', () => {
    it('agentLabel: 0 characters, 1, a capital already, a letter that is no ASCII, no letter, 200', () => {
      expect(agentLabel('')).toBe('');
      expect(agentLabel('b')).toBe('B');
      expect(agentLabel('Build')).toBe('Build');
      expect(agentLabel('ärger')).toBe('Ärger');
      expect(agentLabel('1st')).toBe('1st');
      expect(agentLabel('-x')).toBe('-x');
      expect(agentLabel('my-agent')).toBe('My-agent');
      expect(agentLabel(`a${'b'.repeat(199)}`)).toBe(`A${'b'.repeat(199)}`);
    });

    it('0, 1 and 30 agents: the list and the button say them with a capital, the command keeps the name', async () => {
      const agents = (count: number): ViewAgentList => ({
        list: Array.from({ length: count }, (_, index) => ({ name: `agent-${String(index)}` })),
      });
      await open({ agents: { list: [] } });
      expect(byId('chat.agent-picker')[0]?.textContent).toBe('Build');
      await patch({ agents: agents(1), agent: 'agent-0' });
      expect(byId('chat.agent-picker')[0]?.textContent).toBe('Agent-0');
      await patch({ agents: agents(30), agent: 'agent-29' });
      expect(byId('chat.agent-picker')[0]?.textContent).toBe('Agent-29');
      fireEvent.click(byId('chat.agent-picker')[0] as HTMLElement);
      await act(() => undefined);
      const options = screen.getAllByRole('option');
      expect(options).toHaveLength(30);
      expect(options[0]?.textContent).toContain('Agent-0');
      posted = [];
      fireEvent.click(options[3] as HTMLElement);
      expect(posted.filter((message) => (message as { type?: string }).type === 'command')).toEqual(
        [
          {
            type: 'command',
            command: WEBVIEW_ACTIONS.selectAgent.command,
            sessionID: 'ses_a',
            agent: 'agent-3',
          },
        ],
      );
    });

    it('the header says provider, model and agent: "Anthropic · Claude Sonnet 5.5 · Build"', async () => {
      await open();
      const meta = byId('chat.model-agent')[0] as HTMLElement;
      expect([...meta.children].map((child) => child.getAttribute('data-oc-id'))).toEqual([
        'chat.provider',
        'chat.model',
        'chat.agent',
      ]);
      expect(byId('chat.provider')[0]?.textContent).toBe('Provider Anthropic');
      expect(byId('chat.model')[0]?.textContent).toBe('Model Claude Sonnet 5.5');
      expect(byId('chat.agent')[0]?.textContent).toBe('Agent Build');
      // Plain text for the provider; the model and the agent open the pickers.
      expect(byId('chat.provider')[0]?.tagName).toBe('SPAN');
      expect(byId('chat.model')[0]?.tagName).toBe('BUTTON');
    });

    it('the header leaves the provider out where it is unknown, and says the agent with a capital without the pickers', async () => {
      await open({ provider: undefined, agentPicker: undefined, agents: null });
      expect(byId('chat.provider')).toHaveLength(0);
      expect(byId('chat.agent')[0]?.tagName).toBe('SPAN');
      expect(byId('chat.agent')[0]?.textContent).toBe('Agent Build');
    });

    it('the pickers need both the session flag and the host list (#188): either alone shows none, a patch without the list keeps it', async () => {
      // The flag without a list (a list not sent yet): no picker, the header is text.
      await open({ agents: null });
      expect(byId('chat.agent-picker')).toHaveLength(0);
      expect(byId('chat.agent')[0]?.tagName).toBe('SPAN');
      // The list arrives in a patch: the pickers show.
      await patch({ agents: AGENTS });
      expect(byId('chat.agent-picker')).toHaveLength(1);
      expect(byId('chat.agent')[0]?.tagName).toBe('BUTTON');
      // A patch without the list (every status change) keeps it.
      await patch({ busy: true });
      expect(byId('chat.agent-picker')).toHaveLength(1);
      // The session loses the flag (deleted): the list is still there, the picker is gone.
      await patch({ agentPicker: undefined });
      expect(byId('chat.agent-picker')).toHaveLength(0);
      expect(byId('chat.agent')[0]?.tagName).toBe('SPAN');
    });

    it('the header leaves the provider out of a host without the toolbar strings', async () => {
      const strings = chatStrings(identity);
      delete strings.toolbar;
      await open({}, strings);
      expect(byId('chat.provider')).toHaveLength(0);
    });
  });

  describe('the hint of the text box follows the state', () => {
    const hint = () => field()?.getAttribute('placeholder');
    const name = () => field()?.getAttribute('aria-label');

    it('idle: "Ask OpenCode", also its name', async () => {
      await open();
      expect(hint()).toBe('Ask OpenCode');
      expect(name()).toBe('Ask OpenCode');
    });

    it('working: "Queue a message: it is sent when OpenCode is done", also its name', async () => {
      await open({ busy: true, status: 'working', statusText: 'Working' });
      expect(hint()).toBe('Queue a message: it is sent when OpenCode is done');
      expect(name()).toBe('Queue a message: it is sent when OpenCode is done');
      expect(screen.getByRole('textbox', { name: /^Queue a message/ })).toBe(field());
    });

    it('held messages: "Queue a message: it is sent after the held messages", also while stopping', async () => {
      const queue = [{ id: 'msg_q1', text: 'one' }];
      await open({ held: true, queue });
      expect(hint()).toBe('Queue a message: it is sent after the held messages');
      expect(name()).toBe('Queue a message: it is sent after the held messages');
      await patch({ held: true, queue, busy: true, stopping: true });
      expect(hint()).toBe('Queue a message: it is sent after the held messages');
    });

    it('goes back to idle when the session is done, and follows only the session itself, not its subagents', async () => {
      await open({ busy: true });
      await patch({});
      expect(hint()).toBe('Ask OpenCode');
      await patch({ subagents: 2 });
      expect(hint()).toBe('Ask OpenCode');
    });

    it('a host without the toolbar strings keeps the placeholder in every state', async () => {
      const strings = chatStrings(identity);
      delete strings.toolbar;
      await open({ busy: true }, strings);
      expect(hint()).toBe('Ask OpenCode');
      expect(name()).toBe('Ask OpenCode');
    });

    it('the key hint is no longer drawn: it describes the text box for screen readers', async () => {
      await open();
      const text = byId('chat.key-hint')[0] as HTMLElement;
      expect(text.classList.contains('oc-visually-hidden')).toBe(true);
      expect(text.textContent).toBe('Enter to send · Shift+Enter for a new line');
      expect(field()?.getAttribute('aria-describedby')).toBe(text.id);
    });
  });

  describe('Send, Queue and Stop', () => {
    const buttons = () =>
      [...toolbar().querySelectorAll('button')]
        .filter((button) =>
          ['chat.send', 'chat.queue-button', 'chat.stop'].includes(button.dataset.ocId ?? ''),
        )
        .map((button) => button.dataset.ocId);
    const typed = (text: string) =>
      fireEvent.input(field() as HTMLTextAreaElement, { target: { value: text } });
    const sent = () => posted.filter((message) => (message as { type?: string }).type === 'send');
    const sendRun: HostMessage = { type: 'run', protocol: PROTOCOL, action: 'send' };
    const queued = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `msg_q${String(index)}`,
        text: `m${String(index)}`,
      }));

    /** The children of the toolbar's end, in order: what stands at the right of the usage. */
    const tail = () =>
      [...toolbar().children]
        .map((child) => child.getAttribute('data-oc-id'))
        .filter((id) => ['chat.send', 'chat.queue-button', 'chat.stop'].includes(id ?? ''));

    it('idle: Send alone, at the right end, with the tooltip "Send (Enter)", no Queue, no Stop', async () => {
      await open();
      expect(buttons()).toEqual(['chat.send']);
      expect(tail()).toEqual(['chat.send']);
      expect(byId('chat.send')[0]?.title).toBe('Send (Enter)');
      // Icon and text: the narrow toolbar shows the icon only, and the name stays (#219).
      expect(byId('chat.send-icon')).toHaveLength(1);
      expect(byId('chat.send-text')[0]?.textContent).toBe('Send');
      expect(byId('chat.send')[0]?.getAttribute('aria-label')).toBe('Send');
    });

    it('working: Queue and Stop, two plain buttons in that order, Send gone', async () => {
      await open({ busy: true });
      expect(buttons()).toEqual(['chat.queue-button', 'chat.stop']);
      const queue = within(toolbar()).getByRole('button', { name: 'Queue' });
      expect(queue.title).toBe('Queue (Enter)');
      expect(queue.getAttribute('aria-haspopup')).toBeNull();
      expect(within(toolbar()).queryByRole('button', { name: 'Send' })).toBeNull();
      // Both are last in the toolbar, Stop at the right end.
      expect(
        [...toolbar().children].slice(-2).map((child) => child.getAttribute('data-oc-id')),
      ).toEqual(['chat.queue-button', 'chat.stop']);
    });

    it.each([
      ['1', 1],
      ['30', 30],
      ['1000', 1000],
    ])(
      'only %s subagents working: Send and Stop, Stop at the right end, none in the activity row (#219)',
      async (_, subagents) => {
        await open({ subagents });
        expect(buttons()).toEqual(['chat.send', 'chat.stop']);
        expect([...toolbar().children].at(-1)?.getAttribute('data-oc-id')).toBe('chat.stop');
        expect(byId('chat.activity')).toHaveLength(0);
        expect(byId('chat.activity-stop')).toHaveLength(0);
        // The pill of the input bar says it (issue 301), not the activity row.
        expect(byId('chat.agents-text')[0]?.textContent).toBe(
          subagents === 1 ? '1 agent' : `${subagents > 999 ? '999+' : String(subagents)} agents`,
        );
      },
    );

    it('0 subagents and idle: no Stop at all', async () => {
      await open({ subagents: 0 });
      expect(buttons()).toEqual(['chat.send']);
      expect(byId('chat.activity')).toHaveLength(0);
    });

    it('the session and its subagents working together: Queue and one Stop', async () => {
      await open({ busy: true, subagents: 3 });
      expect(buttons()).toEqual(['chat.queue-button', 'chat.stop']);
      expect(byId('chat.stop')).toHaveLength(1);
      expect(byId('chat.activity-text')[0]?.textContent).toBe('OpenCode is answering');
    });

    it('the session finishes while subagents keep working: Queue turns into Send, Stop stays in place (the same element)', async () => {
      await open({ busy: true, subagents: 2 });
      const stopButton = byId('chat.stop')[0] as HTMLElement;
      const primary = byId('chat.queue-button')[0] as HTMLElement;
      stopButton.focus();
      await patch({ subagents: 2 });
      expect(buttons()).toEqual(['chat.send', 'chat.stop']);
      expect(byId('chat.stop')[0]).toBe(stopButton);
      expect(byId('chat.send')[0]).toBe(primary);
      expect(document.activeElement).toBe(stopButton);
      expect(byId('chat.activity')).toHaveLength(0);
      expect(byId('chat.agents-text')[0]?.textContent).toBe('2 agents');
      // The last subagent ends: Stop goes, the focus it had goes to Send.
      await patch({});
      expect(buttons()).toEqual(['chat.send']);
      expect(document.activeElement).toBe(primary);
    });

    it('Stop keeps its place and its name through "Stopping..."; with subagents alone too', async () => {
      await open({ subagents: 1, stopping: true });
      expect(buttons()).toEqual(['chat.send', 'chat.stop']);
      const stopButton = within(toolbar()).getByRole('button', { name: 'Stopping...' });
      expect(stopButton.getAttribute('data-oc-state')).toBe('stopping');
      expect(stopButton.getAttribute('aria-disabled')).toBe('true');
      expect(stopButton.title).toBe('Stopping...');
      expect(byId('chat.stop-text')[0]?.textContent).toBe('Stopping...');
    });

    it('a Stop under way while nothing works any more: Send and "Stopping...", Stop does not jump away (#219)', async () => {
      await open({ busy: true });
      const stopButton = byId('chat.stop')[0] as HTMLElement;
      await patch({ stopping: true });
      expect(buttons()).toEqual(['chat.send', 'chat.stop']);
      expect(byId('chat.stop')[0]).toBe(stopButton);
      expect(stopButton.getAttribute('data-oc-state')).toBe('stopping');
      // The flag ends: nothing works, no Stop.
      await patch({});
      expect(buttons()).toEqual(['chat.send']);
    });

    it('stopping without anything working and no Stop shown before: no Stop (a flash of "Stopping..." on Escape in an idle session)', async () => {
      await open();
      expect(buttons()).toEqual(['chat.send']);
      await patch({ stopping: true });
      expect(buttons()).toEqual(['chat.send']);
      expect(byId('chat.stop')).toHaveLength(0);
      // Also from a view that starts with it (a restored or reopened editor).
      await patch({});
      await patch({ stopping: true, held: true, queue: queued(1) });
      expect(byId('chat.stop')).toHaveLength(0);
    });

    it('not connected, only subagents: Send and Stop, Stop inert', async () => {
      stop = start(api, root);
      await host({
        ...init({ subagents: 1 }),
        connection: { state: 'disconnected', text: 'OpenCode disconnected', retry: true },
      });
      expect(buttons()).toEqual(['chat.send', 'chat.stop']);
      expect(byId('chat.stop')[0]?.getAttribute('aria-disabled')).toBe('true');
      posted = [];
      fireEvent.click(byId('chat.stop')[0] as HTMLElement);
      expect(posted).toEqual([]);
    });

    it('Stop runs the cancel command from its one place', async () => {
      await open({ subagents: 2 });
      posted = [];
      fireEvent.click(byId('chat.stop')[0] as HTMLElement);
      expect(posted).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.cancel.command, sessionID: 'ses_a' },
      ]);
      expect(WEBVIEW_ACTIONS.cancel.elements).toEqual(['chat.stop']);
    });

    it('held and idle: Send, the hint of the held messages; held and stopping: Queue and Stop (the same two places)', async () => {
      await open({ held: true, queue: queued(2) });
      expect(buttons()).toEqual(['chat.send']);
      await patch({ held: true, queue: queued(2), busy: true, stopping: true });
      expect(buttons()).toEqual(['chat.queue-button', 'chat.stop']);
    });

    it('goes back to Send when the session is done', async () => {
      await open({ busy: true });
      await patch({});
      expect(buttons()).toEqual(['chat.send']);
    });

    it('Queue runs the command of Send (opencode.chat.send), which the host answers with `run send`', async () => {
      await open({ busy: true });
      posted = [];
      fireEvent.click(byId('chat.queue-button')[0] as HTMLElement);
      expect(posted).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.send.command, sessionID: 'ses_a' },
      ]);
      expect(WEBVIEW_ACTIONS.send.elements).toContain('chat.queue-button');
    });

    it.each([
      ['0', 0],
      ['1', 1],
      ['30', 30],
      ['1000', 1000],
    ])(
      '%s queued messages: the draft goes to the queue (a send of the webview)',
      async (_, count) => {
        await open({
          busy: true,
          ...(count > 0
            ? { queue: queued(Math.min(count, 100)), moreQueued: Math.max(0, count - 100) }
            : {}),
        });
        expect(buttons()).toEqual(['chat.queue-button', 'chat.stop']);
        typed('next one');
        posted = [];
        await host(sendRun);
        expect(sent()).toEqual([{ type: 'send', sessionID: 'ses_a', text: 'next one' }]);
      },
    );

    it('an empty draft is not queued, and says nothing new', async () => {
      await open({ busy: true });
      typed('   ');
      posted = [];
      await host(sendRun);
      expect(sent()).toEqual([]);
    });

    it('a draft too long to queue is not posted: the hint above the box says why', async () => {
      await open({ busy: true });
      typed('x'.repeat(MAX_PROMPT_LENGTH + 1));
      posted = [];
      await host(sendRun);
      expect(sent()).toEqual([]);
      expect(byId('chat.too-long')).toHaveLength(1);
      // The longest draft that fits is queued.
      typed('x'.repeat(MAX_PROMPT_LENGTH));
      await host(sendRun);
      expect(sent()).toHaveLength(1);
      expect(byId('chat.too-long')).toHaveLength(0);
    });

    it('while messages are held and stopping, Queue asks first, as Send does', async () => {
      await open({ held: true, queue: queued(2), busy: true, stopping: true });
      typed('next');
      posted = [];
      await host(sendRun);
      expect(sent()).toEqual([]);
      expect(byId('chat.queue-held-step')).toHaveLength(1);
    });

    it('Send turns into Queue and Stop comes and goes: Send and Queue are one element, so the focus stays', async () => {
      await open();
      const send = byId('chat.send')[0] as HTMLElement;
      send.focus();
      await patch({ busy: true });
      expect(byId('chat.queue-button')[0]).toBe(send);
      expect(byId('chat.send')).toHaveLength(0);
      expect(document.activeElement).toBe(send);
      await patch({});
      expect(byId('chat.send')[0]).toBe(send);
      expect(byId('chat.stop')).toHaveLength(0);
      expect(document.activeElement).toBe(send);
    });

    it('Stop hands the focus to Send when it goes with nothing working any more', async () => {
      await open({ busy: true });
      (byId('chat.stop')[0] as HTMLElement).focus();
      await patch({});
      expect(byId('chat.stop')).toHaveLength(0);
      expect(document.activeElement).toBe(byId('chat.send')[0]);
      // Again, and a Stop that goes without the focus leaves it where it is.
      await patch({ busy: true });
      field()?.focus();
      await patch({});
      expect(document.activeElement).toBe(field());
    });

    it('Stop and Queue hand the focus to Close when the session is deleted', async () => {
      await open({ busy: true });
      (byId('chat.stop')[0] as HTMLElement).focus();
      await patch({ busy: true, presence: 'deleted' });
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
      await patch({ busy: true });
      (byId('chat.queue-button')[0] as HTMLElement).focus();
      await patch({ busy: true, presence: 'deleted' });
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
    });

    it('Queue without a connection is aria-disabled and does nothing, as Stop', async () => {
      stop = start(api, root);
      await host({
        ...init({ busy: true }),
        connection: { state: 'disconnected', text: 'OpenCode disconnected', retry: true },
      });
      const queue = byId('chat.queue-button')[0] as HTMLElement;
      expect(queue.getAttribute('aria-disabled')).toBe('true');
      expect(byId('chat.stop')[0]?.getAttribute('aria-disabled')).toBe('true');
      posted = [];
      fireEvent.click(queue);
      expect(posted).toEqual([]);
      // Connected again: it works.
      await host({ ...init({ busy: true }) });
      expect(byId('chat.queue-button')[0]?.getAttribute('aria-disabled')).toBeNull();
    });

    it('the key hint follows the state: Enter queues while the session works, else it sends', async () => {
      const keyHint = () => byId('chat.key-hint')[0]?.textContent;
      await open();
      expect(keyHint()).toBe('Enter to send · Shift+Enter for a new line');
      await patch({ busy: true });
      expect(keyHint()).toBe('Enter to queue · Shift+Enter for a new line');
      // Held and idle, Send stays (it asks first); only subagents working, Send stays too.
      await patch({ held: true, queue: queued(1) });
      expect(keyHint()).toBe('Enter to send · Shift+Enter for a new line');
      await patch({ held: true, queue: queued(30), busy: true, stopping: true });
      expect(keyHint()).toBe('Enter to queue · Shift+Enter for a new line');
      await patch({ subagents: 2 });
      expect(keyHint()).toBe('Enter to send · Shift+Enter for a new line');
    });

    it('a host without the toolbar strings keeps the key hint of Send while the session works', async () => {
      const strings = chatStrings(identity);
      delete strings.toolbar;
      await open({ busy: true }, strings);
      expect(byId('chat.key-hint')[0]?.textContent).toBe(
        'Enter to send · Shift+Enter for a new line',
      );
    });
  });

  describe('F2, Delete and Backspace stay in the fields and lists of the page (review of #202)', () => {
    /** The keys VS Code's webview host hears: its listener on the window, bubbling. */
    let heard: string[];
    const listen = (event: KeyboardEvent) => heard.push(event.key);
    const SESSION_KEYS = ['Delete', 'Backspace', 'F2'];
    const press = (target: Element, keys: readonly string[] = SESSION_KEYS) => {
      heard = [];
      for (const key of keys) fireEvent.keyDown(target, { key });
      return heard;
    };

    beforeEach(() => {
      heard = [];
      window.addEventListener('keydown', listen);
    });

    afterEach(() => {
      window.removeEventListener('keydown', listen);
    });

    it('the text box keeps them (also with a very long draft); Enter still reaches VS Code', async () => {
      await open();
      const box = field() as HTMLTextAreaElement;
      expect(press(box)).toEqual([]);
      fireEvent.input(box, { target: { value: 'x'.repeat(MAX_PROMPT_LENGTH) } });
      expect(press(box)).toEqual([]);
      expect(press(box, ['Enter', 'Escape'])).toEqual(['Enter', 'Escape']);
    });

    // SPEC-SES-02 AC-9
    it('the history and a button of the page let them through: there they act on the session', async () => {
      await open();
      expect(press(screen.getByRole('log'))).toEqual(SESSION_KEYS);
      expect(press(byId('chat.send')[0] as HTMLElement)).toEqual(SESSION_KEYS);
      expect(press(document.body)).toEqual(SESSION_KEYS);
    });

    it('a form card keeps them in its text field and its number field', async () => {
      await open({
        busy: true,
        pending: [
          {
            id: 'frm_1',
            kind: 'question',
            text: 'Settings',
            fields: [
              { type: 'string', key: 'name', title: 'Name' },
              { type: 'number', key: 'ratio', title: 'Ratio' },
            ],
          },
        ],
      });
      const text = byId('chat.form-text')[0] as HTMLElement;
      const number = byId('chat.form-number')[0] as HTMLElement;
      expect(text.tagName).toBe('TEXTAREA');
      expect(number.tagName).toBe('INPUT');
      expect(press(text)).toEqual([]);
      expect(press(number)).toEqual([]);
    });

    it('the reason of a Deny keeps them', async () => {
      await open({
        busy: true,
        pending: [
          {
            id: 'per_1',
            kind: 'permission',
            text: 'npm test',
            action: 'shell',
            targets: ['npm test'],
          },
        ],
      });
      fireEvent.click(screen.getByRole('button', { name: 'Deny...' }));
      await act(() => undefined);
      const reason = screen.getByRole('textbox', { name: 'Feedback for the agent (optional)' });
      expect(press(reason)).toEqual([]);
    });

    it('the open list of the approval mode picker keeps them', async () => {
      await open();
      fireEvent.click(byId('chat.approval-picker')[0] as HTMLElement);
      await act(() => undefined);
      const list = screen.getByRole('listbox');
      expect(document.activeElement).toBe(list);
      expect(press(list)).toEqual([]);
      // An option in it too (the target of a click).
      expect(press(within(list).getAllByRole('option')[0] as HTMLElement)).toEqual([]);
    });

    it.each([
      ['1', 1],
      ['30', 30],
    ])('the open list of the agent picker with %s agents keeps them', async (_, count) => {
      await open({
        agents: {
          list: Array.from({ length: count }, (__, index) => ({ name: `agent${String(index)}` })),
        },
      });
      fireEvent.click(byId('chat.agent-picker')[0] as HTMLElement);
      await act(() => undefined);
      const list = screen.getByRole('listbox');
      expect(within(list).getAllByRole('option')).toHaveLength(count);
      expect(press(list)).toEqual([]);
    });

    it('keepsKeys: fields, editable text and lists keep the keys; the rest of the page does not', () => {
      const make = (html: string) => {
        const box = document.createElement('div');
        box.innerHTML = html;
        document.body.append(box);
        return box;
      };
      const box = make(
        '<input id="k1"><textarea id="k2"></textarea><select id="k3"></select>' +
          '<div contenteditable="true"><b id="k4">x</b></div><div contenteditable="false" id="n1"></div>' +
          '<ul role="listbox"><li role="option" id="k5"></li></ul><div role="menu"><span id="k6"></span></div>' +
          '<div role="dialog"><button id="k7"></button></div>' +
          '<button id="n2"></button><div role="log"><p id="n3"></p></div>',
      );
      for (const id of ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7']) {
        expect(keepsKeys(document.getElementById(id)), id).toBe(true);
      }
      for (const id of ['n1', 'n2', 'n3']) {
        expect(keepsKeys(document.getElementById(id)), id).toBe(false);
      }
      expect(keepsKeys(document.body)).toBe(false);
      expect(keepsKeys(null)).toBe(false);
      expect(keepsKeys(window)).toBe(false);
      box.remove();
    });
  });

  describe('the page tells the host whether it has the focus outside its fields and lists', () => {
    const reports = () =>
      posted.filter((message) => (message as { type?: string }).type === 'pageFocus');
    const page = (focused: boolean) => ({ type: 'pageFocus', focused });

    it('follows the focus: the page, the text box, a button, a list, another part of VS Code', async () => {
      await open();
      window.dispatchEvent(new Event('blur'));
      posted = [];
      // The focus comes back to the page, on no element (a click on text).
      window.dispatchEvent(new Event('focus'));
      expect(reports()).toEqual([page(true)]);
      field()?.focus();
      expect(reports()).toEqual([page(true), page(false)]);
      (byId('chat.send')[0] as HTMLElement).focus();
      expect(reports()).toEqual([page(true), page(false), page(true)]);
      // Another button: no change, nothing new.
      (byId('chat.approval-picker')[0] as HTMLElement).focus();
      expect(reports()).toHaveLength(3);
      fireEvent.click(byId('chat.approval-picker')[0] as HTMLElement);
      await act(() => undefined);
      expect(document.activeElement?.getAttribute('role')).toBe('listbox');
      expect(reports()).toEqual([page(true), page(false), page(true), page(false)]);
      // The Side Bar, the Panel or another webview takes the focus.
      window.dispatchEvent(new Event('blur'));
      expect(reports()).toHaveLength(4);
      // Back on a button of the page, then away again.
      (byId('chat.send')[0] as HTMLElement).focus();
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('blur'));
      expect(reports().slice(4)).toEqual([page(true), page(false)]);
    });

    it('a focus that leaves an element for none counts after the task: the body has it then', async () => {
      await open();
      window.dispatchEvent(new Event('focus'));
      field()?.focus();
      posted = [];
      field()?.blur();
      expect(reports()).toEqual([]);
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(reports()).toEqual([page(true)]);
    });

    it('a focus that leaves the window reports false only, not true in between', async () => {
      await open();
      window.dispatchEvent(new Event('focus'));
      field()?.focus();
      posted = [];
      field()?.blur();
      window.dispatchEvent(new Event('blur'));
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(reports()).toEqual([]);
    });

    it('says nothing more once stopped', async () => {
      await open();
      stop?.();
      stop = undefined;
      posted = [];
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('blur'));
      expect(reports()).toEqual([]);
    });
  });

  describe('German', () => {
    it('says the buttons and the hints in German', async () => {
      const de = await import('../../l10n/bundle.l10n.de.json');
      const strings = chatStrings((key, ...args) =>
        ((de.default as Record<string, string>)[key] ?? key).replace(
          /\{(\d+)\}/g,
          (_, index: string) => String(args[Number(index)]),
        ),
      );
      await open({ busy: true }, strings);
      expect(byId('chat.queue-button')[0]?.textContent).toBe('Einreihen');
      expect(byId('chat.queue-button')[0]?.title).toBe('Einreihen (Eingabe)');
      expect(field()?.getAttribute('placeholder')).toBe(
        'Nachricht einreihen: Sie wird gesendet, sobald OpenCode fertig ist',
      );
      expect(byId('chat.provider-label')[0]?.textContent).toBe('Anbieter ');
      expect(byId('chat.key-hint')[0]?.textContent).toBe(
        'Eingabe zum Einreihen · Umschalt+Eingabe für eine neue Zeile',
      );
      expect(field()?.getAttribute('aria-label')).toBe(field()?.getAttribute('placeholder'));
    });
  });
});
