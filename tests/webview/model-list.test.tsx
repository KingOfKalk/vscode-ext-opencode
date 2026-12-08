// @vitest-environment jsdom
// SPEC-CFG-07, FR-CFG-01 (issue 204): the model list of the input toolbar. A list in the page above
// the toolbar, as the agent and approval mode pickers, with a filter on top: the models in groups by
// provider, every entry naming its provider, the current one checked, the providers that are not set
// up last. The keys of the filter, the host's answer (checked, the newest only), and the lists tried
// with 0, 1, n and very large: models, providers and texts.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewAgentList,
  ViewModel,
  ViewProviderLogin,
  ViewSession,
} from '../../src/chat/protocol';
import { MAX_SHOWN_MODELS, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import {
  filterModels,
  filterWords,
  isCurrent,
  MAX_ANSWER_MODELS,
  modelKey,
  modelsAnswerOf,
} from '../../src/webview/models';
import { keepsKeys } from '../../src/webview/page-keys';

const identity = (key: string, ...args: unknown[]) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

const BASE: ViewSession = {
  id: 'ses_a',
  title: 'Model list',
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

const model = (providerID: string, id: string, extra: Partial<ViewModel> = {}): ViewModel => ({
  providerID,
  id,
  name: `Model ${id}`,
  provider: providerID.charAt(0).toUpperCase() + providerID.slice(1),
  ...extra,
});

/** `count` models of `providers` providers, in groups as the host sends them. */
const many = (count: number, providers = 1): ViewModel[] =>
  Array.from({ length: count }, (_, index) =>
    model(`p${String(index % providers)}`, `m${String(index)}`),
  ).sort((a, b) => a.providerID.localeCompare(b.providerID, 'en', { numeric: true }));

const SONNET = model('anthropic', 'claude-sonnet-5-5', {
  name: 'Claude Sonnet 5.5',
  provider: 'Anthropic',
  detail: '200K context · $3 in, $15 out per 1M tokens',
});
const OPUS = model('anthropic', 'claude-opus-5-5', {
  name: 'Claude Opus 5.5',
  provider: 'Anthropic',
});
const GPT = model('openai', 'gpt-6', { name: 'GPT-6', provider: 'OpenAI' });
const LATER: ViewProviderLogin = { providerID: 'mistral', name: 'Mistral' };

/** `agents: null`: the host sends no agent list (#188). */
function init(
  given: Partial<ViewSession> & { agents?: ViewAgentList | null } = {},
  strings?: ChatStrings,
): InitMessage {
  const { agents, ...session } = given;
  return {
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings: strings ?? chatStrings(identity),
    theme: 'dark',
    session: { ...BASE, ...session },
    ...(agents === null
      ? {}
      : { agents: agents ?? { list: [{ name: 'build' }, { name: 'plan' }] } }),
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages: [],
  };
}

describe('the model list (SPEC-CFG-07, issue 204)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: unknown[];
  const api = {
    postMessage: (message: unknown) => {
      if ((message as { type?: unknown }).type !== 'pageFocus') posted.push(message);
    },
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const open = async (
    session: Partial<ViewSession> & { agents?: ViewAgentList | null } = {},
    strings?: ChatStrings,
  ) => {
    stop = start(api, root);
    await host(init(session, strings));
  };
  const byId = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const picker = () => byId('chat.model-picker')[0] as HTMLElement;
  const filter = () => byId('chat.model-filter')[0] as HTMLInputElement;
  const queries = () =>
    posted.filter((message) => (message as { type?: string }).type === 'modelsQuery') as {
      seq: number;
    }[];
  const commands = () =>
    posted.filter((message) => (message as { type?: string }).type === 'command');
  /** The host's answer to the newest query. */
  const answer = (
    models: ViewModel[],
    extra: {
      notSetUp?: ViewProviderLogin[];
      current?: ViewModel;
      moreModels?: number;
      moreProviders?: number;
    } = {},
    seq = queries().at(-1)?.seq ?? 0,
  ) =>
    host({
      type: 'models',
      protocol: PROTOCOL,
      seq,
      models,
      notSetUp: extra.notSetUp ?? [],
      ...(extra.current
        ? { current: { providerID: extra.current.providerID, id: extra.current.id } }
        : {}),
      moreModels: extra.moreModels ?? 0,
      ...(extra.moreProviders === undefined ? {} : { moreProviders: extra.moreProviders }),
    });
  /** Opens the list and answers with `models`. */
  const show = async (...args: Parameters<typeof answer>) => {
    fireEvent.click(picker());
    await act(() => undefined);
    await answer(...args);
  };
  const list = () => screen.getByRole('listbox', { name: 'Models' });
  const options = () => within(list()).getAllByRole('option');
  /** The accessible names of the options: the visually hidden name, the rest is hidden from them. */
  const names = () =>
    options().map(
      (option) =>
        option.querySelector('[data-oc-id="chat.model-option-name"]')?.textContent ?? undefined,
    );
  const active = () =>
    document.getElementById(filter().getAttribute('aria-activedescendant') ?? 'none');
  const keys = async (...names: string[]) => {
    for (const key of names) fireEvent.keyDown(filter(), { key });
    await act(() => undefined);
  };
  const type = async (text: string) => {
    fireEvent.input(filter(), { target: { value: text } });
    await act(() => undefined);
  };
  const status = () => byId('chat.model-status')[0];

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

  describe('opening, choosing, closing', () => {
    it('opens above the toolbar with the filter focused, asks the host, and says it loads', async () => {
      await open();
      expect(picker().getAttribute('aria-haspopup')).toBe('listbox');
      expect(picker().getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(picker());
      await act(() => undefined);
      expect(picker().getAttribute('aria-expanded')).toBe('true');
      expect(picker().getAttribute('data-oc-state')).toBe('expanded');
      expect(queries()).toEqual([{ type: 'modelsQuery', sessionID: 'ses_a', seq: 0 }]);
      expect(document.activeElement).toBe(filter());
      expect(filter().getAttribute('role')).toBe('combobox');
      expect(filter().getAttribute('aria-label')).toBe('Filter models');
      expect(status()?.getAttribute('data-oc-state')).toBe('searching');
      expect(status()?.textContent).toBe('Loading models...');
      expect(screen.queryByRole('listbox')).toBeNull();
      // The list lies in the toolbar, as the lists of the other pickers.
      expect(byId('chat.input-toolbar')[0]?.contains(byId('chat.model-popup')[0] ?? null)).toBe(
        true,
      );
    });

    it('groups by provider, names the provider of every entry, and checks the current model', async () => {
      await open();
      await show([OPUS, SONNET, GPT], { notSetUp: [LATER], current: SONNET });
      const groups = byId('chat.model-group-label').map((label) => label.textContent);
      expect(groups).toEqual(['Anthropic', 'OpenAI', 'Not set up']);
      expect(names()).toEqual([
        'Claude Opus 5.5, Anthropic',
        'Claude Sonnet 5.5, Anthropic, current',
        'GPT-6, OpenAI',
        'Mistral',
      ]);
      // A screen reader finds the current model by its name.
      expect(screen.getByRole('option', { name: 'Claude Sonnet 5.5, Anthropic, current' })).toBe(
        options()[1],
      );
      // Exactly one check mark: the current model's.
      expect(byId('chat.model-check-icon')).toHaveLength(1);
      expect(options()[1]?.contains(byId('chat.model-check-icon')[0] ?? null)).toBe(true);
      // Each entry says its provider, and what OpenCode says of the model; its description.
      const descriptions = byId('chat.model-option-description').map((each) => each.textContent);
      expect(descriptions).toEqual([
        'Anthropic',
        'Anthropic · 200K context · $3 in, $15 out per 1M tokens',
        'OpenAI',
        'Log in to use its models',
      ]);
      for (const option of options()) {
        const described = document.getElementById(option.getAttribute('aria-describedby') ?? '');
        expect(option.contains(described)).toBe(true);
      }
      // The providers that are not set up are last; their entries are logins.
      expect(options()[3]?.getAttribute('data-oc-id')).toBe('chat.model-login-option');
      // The current model is the active entry.
      expect(active()).toBe(options()[1]);
      expect(options()[1]?.getAttribute('aria-selected')).toBe('true');
      expect(status()).toBeUndefined();
    });

    it('Enter chooses the active model by provider and ID; the list closes and the focus goes back', async () => {
      await open();
      await show([OPUS, SONNET, GPT], { current: SONNET });
      await keys('ArrowDown');
      posted = [];
      await keys('Enter');
      expect(commands()).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.selectModel.command,
          sessionID: 'ses_a',
          model: { providerID: 'openai', id: 'gpt-6' },
        },
      ]);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(byId('chat.model-popup')).toHaveLength(0);
      expect(document.activeElement).toBe(picker());
      // The button shows the model the host sends, not the one chosen.
      expect(picker().textContent).toBe('Claude Sonnet 5.5');
    });

    it('a click on an entry chooses it; a provider that is not set up opens the login', async () => {
      await open();
      await show([SONNET], { notSetUp: [LATER] });
      posted = [];
      fireEvent.click(screen.getByRole('option', { name: /^Claude Sonnet/ }));
      await act(() => undefined);
      expect(commands()).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.selectModel.command,
          sessionID: 'ses_a',
          model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
        },
      ]);
      await show([SONNET], { notSetUp: [LATER] });
      posted = [];
      fireEvent.click(screen.getByRole('option', { name: 'Mistral' }));
      await act(() => undefined);
      expect(commands()).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.providerLogin.command, sessionID: 'ses_a' },
      ]);
      expect(WEBVIEW_ACTIONS.providerLogin.elements).toContain('chat.model-login-option');
      expect(WEBVIEW_ACTIONS.selectModel.elements).toContain('chat.model-option');
    });

    it('Escape and Shift+Tab close without choosing; a click outside closes; the button toggles', async () => {
      await open();
      await show([SONNET]);
      await keys('Escape');
      expect(byId('chat.model-popup')).toHaveLength(0);
      expect(document.activeElement).toBe(picker());
      await show([SONNET]);
      fireEvent.keyDown(filter(), { key: 'Tab', shiftKey: true });
      await act(() => undefined);
      expect(byId('chat.model-popup')).toHaveLength(0);
      await show([SONNET]);
      fireEvent.mouseDown(document.body);
      await act(() => undefined);
      expect(byId('chat.model-popup')).toHaveLength(0);
      await show([SONNET]);
      fireEvent.click(picker());
      await act(() => undefined);
      expect(byId('chat.model-popup')).toHaveLength(0);
      expect(commands()).toEqual([]);
    });

    it('Escape and Enter stay in the list: the page and VS Code do not see them', async () => {
      await open();
      await show([SONNET]);
      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      let reached = false;
      const listener = () => (reached = true);
      document.addEventListener('keydown', listener);
      filter().dispatchEvent(escape);
      document.removeEventListener('keydown', listener);
      expect(escape.defaultPrevented).toBe(true);
      expect(reached).toBe(false);
    });

    it('the list keeps Delete, Backspace and F2 for itself: it is a listbox (issue 202)', async () => {
      await open();
      await show([SONNET]);
      expect(keepsKeys(filter())).toBe(true);
      expect(keepsKeys(list())).toBe(true);
    });

    it('the header model opens the list too, and the focus goes back to it', async () => {
      await open();
      const header = byId('chat.model')[0] as HTMLElement;
      expect(header.getAttribute('aria-haspopup')).toBe('listbox');
      header.focus();
      fireEvent.click(header);
      await act(() => undefined);
      await answer([SONNET]);
      expect(document.activeElement).toBe(filter());
      expect(options()).toHaveLength(1);
      await keys('Escape');
      expect(document.activeElement).toBe(header);
    });

    it('a host without the list strings keeps its Quick Pick: the button runs the command', async () => {
      const strings = chatStrings(identity);
      delete strings.pickers?.models;
      await open({}, strings);
      expect(picker().getAttribute('aria-haspopup')).toBe('dialog');
      expect(picker().getAttribute('aria-expanded')).toBeNull();
      fireEvent.click(picker());
      fireEvent.click(byId('chat.model')[0] as HTMLElement);
      await act(() => undefined);
      const expected = {
        type: 'command',
        command: WEBVIEW_ACTIONS.selectModel.command,
        sessionID: 'ses_a',
      };
      expect(commands()).toEqual([expected, expected]);
      expect(queries()).toEqual([]);
      expect(byId('chat.model-popup')).toHaveLength(0);
    });

    it('/models and /agents typed in the chat open the lists of the toolbar (run modelList, agentList)', async () => {
      await open();
      const input = byId('chat.input')[0] as HTMLElement;
      input.focus();
      await host({ type: 'run', protocol: PROTOCOL, action: 'modelList' });
      expect(queries()).toHaveLength(1);
      expect(document.activeElement).toBe(filter());
      await answer([SONNET]);
      await keys('Escape');
      // The focus goes back where it was: the input box.
      expect(document.activeElement).toBe(input);
      await host({ type: 'run', protocol: PROTOCOL, action: 'agentList' });
      expect(screen.getByRole('listbox', { name: 'Agent' })).toBeTruthy();
    });

    it("no list in a subagent's chat: the host sends no agents, so there is no picker", async () => {
      await open({ agentPicker: undefined, agents: null });
      expect(byId('chat.model-picker')).toHaveLength(0);
      // Asked for anyway (`run modelList` of an older host): no query, no list, no Quick Pick.
      await host({ type: 'run', protocol: PROTOCOL, action: 'modelList' });
      expect(queries()).toEqual([]);
      expect(commands()).toEqual([]);
      expect(byId('chat.model-popup')).toHaveLength(0);
    });

    it('the button controls the list while it is open, and nothing while it is closed', async () => {
      await open();
      expect(picker().getAttribute('aria-controls')).toBeNull();
      await show([SONNET]);
      expect(picker().getAttribute('aria-controls')).toBe(list().id);
      await keys('Escape');
      expect(picker().getAttribute('aria-controls')).toBeNull();
    });
  });

  describe("the host's answer", () => {
    it('takes the answer to the newest query only: an older one is dropped', async () => {
      await open();
      fireEvent.click(picker());
      await act(() => undefined);
      await keys('Escape');
      fireEvent.click(picker());
      await act(() => undefined);
      expect(queries().map((query) => query.seq)).toEqual([0, 1]);
      await answer([GPT], {}, 0);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(status()?.getAttribute('data-oc-state')).toBe('searching');
      await answer([SONNET], {}, 1);
      expect(names()).toEqual(['Claude Sonnet 5.5, Anthropic']);
    });

    it('drops what is no model, and a second model of the same provider and ID', async () => {
      await open();
      fireEvent.click(picker());
      await act(() => undefined);
      await host({
        type: 'models',
        protocol: PROTOCOL,
        seq: 0,
        models: [
          SONNET,
          SONNET,
          { providerID: '', id: 'x', name: 'X', provider: 'P' },
          { providerID: 'p', id: 'x', name: '', provider: 'P' },
          { providerID: 'p', id: 'x'.repeat(10_000), name: 'X', provider: 'P' },
          7,
          null,
        ] as unknown as ViewModel[],
        notSetUp: [LATER, LATER, { providerID: 'q' }] as unknown as ViewProviderLogin[],
        moreModels: -3,
      });
      expect(names()).toEqual(['Claude Sonnet 5.5, Anthropic', 'Mistral']);
    });

    it('modelsAnswerOf: no answer without a sequence number or lists; at most 20,000 models', () => {
      expect(modelsAnswerOf({ models: [], notSetUp: [] })).toBeUndefined();
      expect(modelsAnswerOf({ seq: -1, models: [], notSetUp: [] })).toBeUndefined();
      expect(modelsAnswerOf({ seq: 0, models: {}, notSetUp: [] })).toBeUndefined();
      expect(modelsAnswerOf({ seq: 0, models: [], notSetUp: [] })).toEqual({
        seq: 0,
        models: [],
        notSetUp: [],
        moreModels: 0,
        moreProviders: 0,
      });
      const huge = modelsAnswerOf({ seq: 1, models: many(MAX_ANSWER_MODELS + 5), notSetUp: [] });
      expect(huge?.models).toHaveLength(MAX_ANSWER_MODELS);
      expect(
        modelsAnswerOf({ seq: 0, models: [], notSetUp: [], current: { providerID: 'p' } })?.current,
      ).toBeUndefined();
    });
  });

  describe('the keys: Up, Down, Home, End, PageUp, PageDown, and typing', () => {
    it('moves over the entries of all groups, the logins included, and stops at the ends', async () => {
      await open();
      await show([OPUS, SONNET, GPT], { notSetUp: [LATER] });
      // No current model listed: the first entry is active.
      expect(active()).toBe(options()[0]);
      await keys('ArrowUp');
      expect(active()).toBe(options()[0]);
      await keys('ArrowDown', 'ArrowDown');
      expect(active()).toBe(options()[2]);
      await keys('End');
      expect(active()).toBe(options()[3]);
      await keys('ArrowDown');
      expect(active()).toBe(options()[3]);
      await keys('Home');
      expect(active()).toBe(options()[0]);
      await keys('PageDown');
      expect(active()).toBe(options()[3]);
      await keys('PageUp');
      expect(active()).toBe(options()[0]);
      // Only the active entry is selected (the combobox pattern, as the completion popup).
      expect(options().map((option) => option.getAttribute('aria-selected'))).toEqual([
        'true',
        'false',
        'false',
        'false',
      ]);
      // The keys move nothing in the text box of the filter.
      expect(filter().value).toBe('');
    });

    it('typing filters by model name, ID and provider; every word must match; the first match is active', async () => {
      await open();
      await show([OPUS, SONNET, GPT], { notSetUp: [LATER], current: SONNET });
      await type('opus');
      expect(names()).toEqual(['Claude Opus 5.5, Anthropic']);
      expect(active()).toBe(options()[0]);
      // By provider: all models of OpenAI.
      await type('openai');
      expect(names()).toEqual(['GPT-6, OpenAI']);
      // By provider and model, in any order, any case.
      await type('SONNET anthropic');
      expect(names()).toEqual(['Claude Sonnet 5.5, Anthropic, current']);
      // By ID.
      await type('gpt-6');
      expect(options()).toHaveLength(1);
      // A provider that is not set up, by its name.
      await type('mistral');
      expect(names()).toEqual(['Mistral']);
      expect(byId('chat.model-group-label').map((label) => label.textContent)).toEqual([
        'Not set up',
      ]);
      // No match: the list goes, the status says so, Enter chooses nothing.
      await type('nothing like it');
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(status()?.getAttribute('data-oc-state')).toBe('no-matches');
      expect(status()?.textContent).toBe('No model matches the filter.');
      expect(filter().getAttribute('aria-activedescendant')).toBeNull();
      expect(filter().getAttribute('aria-expanded')).toBe('false');
      posted = [];
      await keys('Enter');
      expect(commands()).toEqual([]);
      expect(byId('chat.model-popup')).toHaveLength(1);
      // Clearing the filter brings all back.
      await type('');
      expect(options()).toHaveLength(4);
    });

    it('says the status through the polite announcer of the input box', async () => {
      await open();
      await show([SONNET]);
      await type('zzz');
      // The announcer speaks once the keys rest.
      await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(byId('chat.announcement').map((each) => each.textContent)).toContain(
        'No model matches the filter.',
      );
    });
  });

  describe('0, 1, n and very large', () => {
    it('0 models and 0 providers: says so and offers nothing', async () => {
      await open();
      await show([]);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(status()?.getAttribute('data-oc-state')).toBe('no-models');
      expect(status()?.textContent).toBe(
        'No models. Log in to a provider, or try again in a moment.',
      );
    });

    it('0 models, 1 provider not set up: the login only, with the hint', async () => {
      await open();
      await show([], { notSetUp: [LATER] });
      expect(names()).toEqual(['Mistral']);
      expect(status()?.getAttribute('data-oc-state')).toBe('no-models');
    });

    it('1 model of 1 provider', async () => {
      await open();
      await show([SONNET], { current: SONNET });
      expect(byId('chat.model-group')).toHaveLength(1);
      expect(options()).toHaveLength(1);
      await type('claude');
      expect(options()).toHaveLength(1);
      await type('x');
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('100 models of 30 providers: 30 groups in the order the host sends, filtering narrows them', async () => {
      await open();
      await show(many(100, 30));
      expect(byId('chat.model-group')).toHaveLength(30);
      expect(options()).toHaveLength(100);
      expect(byId('chat.model-group-label')[0]?.textContent).toBe('P0');
      expect(byId('chat.model-group-label')[29]?.textContent).toBe('P29');
      await type('p7 ');
      // p7 matches the provider P7 (4 models: m7, m37, m67, m97) and the IDs that contain "p7": none.
      expect(byId('chat.model-group')).toHaveLength(1);
      expect(options()).toHaveLength(4);
      await keys('End');
      expect(active()).toBe(options()[3]);
    });

    it('1,000 models: 500 shown, the status says how many more match; the filter finds the rest', async () => {
      await open();
      await show(many(1000), { moreModels: 0 });
      expect(options()).toHaveLength(MAX_SHOWN_MODELS);
      expect(status()?.getAttribute('data-oc-state')).toBe('more');
      expect(status()?.textContent).toBe('500 more models match. Type to narrow the list.');
      await type('m999');
      expect(names()).toEqual(['Model m999, P0']);
      expect(status()).toBeUndefined();
      await type('m99');
      expect(options()).toHaveLength(11);
      await keys('End', 'Enter');
      expect(commands().at(-1)).toMatchObject({ model: { providerID: 'p0', id: 'm999' } });
    });

    it('says what the host left out of a very large catalog', async () => {
      await open();
      await show([SONNET], { moreModels: 25_000 });
      expect(status()?.textContent).toBe('25,000 more models are not listed.');
    });

    it('says how many providers that are not set up the host left out, as the Quick Pick does', async () => {
      await open();
      await show([SONNET], { notSetUp: [LATER], moreProviders: 1 });
      expect(status()?.textContent).toBe('1 more provider that is not set up is not listed.');
      await answer([SONNET], { notSetUp: [LATER], moreModels: 3, moreProviders: 12 });
      expect(status()?.textContent).toBe(
        '3 more models are not listed. 12 more providers that are not set up are not listed.',
      );
      // A count that is none (an older host sends no count at all) says nothing.
      await answer([SONNET], { moreProviders: -1 });
      expect(status()).toBeUndefined();
    });

    it('a new answer to the open query updates the list and the check mark (issue 204)', async () => {
      await open();
      await show([SONNET], { current: SONNET });
      expect(names()).toEqual(['Claude Sonnet 5.5, Anthropic, current']);
      // The catalog read late, a login, a switch from the Command Palette: the host answers again.
      await answer([OPUS, SONNET, GPT], { current: OPUS });
      expect(names()).toEqual([
        'Claude Opus 5.5, Anthropic, current',
        'Claude Sonnet 5.5, Anthropic',
        'GPT-6, OpenAI',
      ]);
      expect(byId('chat.model-check-icon')).toHaveLength(1);
      expect(document.activeElement).toBe(filter());
    });

    it('a provider name of 200 characters stays whole: the style sheet breaks it', async () => {
      const long = 'P'.repeat(200);
      await open();
      await show([model('long', 'a', { provider: long })], {
        notSetUp: [{ providerID: 'other', name: long }],
      });
      expect(byId('chat.model-group-label')[0]?.textContent).toBe(long);
      expect(names()[0]).toBe(`Model a, ${long}`);
      expect(byId('chat.model-option-description')[0]?.textContent).toBe(long);
      expect(names()[1]).toBe(long);
    });

    it('one model ID of two providers is two entries; the check mark and the choice keep them apart (issue 191)', async () => {
      const mine = model('acme', 'shared', { name: 'Shared', provider: 'Acme' });
      const theirs = model('zeta', 'shared', { name: 'Shared', provider: 'Zeta' });
      await open();
      await show([mine, theirs], { current: theirs });
      expect(names()).toEqual(['Shared, Acme', 'Shared, Zeta, current']);
      expect(new Set(options().map((option) => option.id)).size).toBe(2);
      expect(byId('chat.model-check-icon')).toHaveLength(1);
      expect(active()).toBe(options()[1]);
      await keys('Home', 'Enter');
      expect(commands().at(-1)).toMatchObject({ model: { providerID: 'acme', id: 'shared' } });
    });
  });

  describe('models.ts', () => {
    const answerOf = (models: ViewModel[], notSetUp: ViewProviderLogin[] = []) => ({
      models,
      notSetUp,
    });

    it('filterWords: none for an empty or blank filter, lower case words otherwise', () => {
      expect(filterWords('')).toEqual([]);
      expect(filterWords('   ')).toEqual([]);
      expect(filterWords(' Claude  SONNET ')).toEqual(['claude', 'sonnet']);
    });

    it('filterModels with 0, 1, 100 and 1,000 models, with and without a filter', () => {
      expect(filterModels(answerOf([]), '', 'Not set up')).toEqual({
        groups: [],
        flat: [],
        more: 0,
      });
      expect(filterModels(answerOf([SONNET]), '', 'Not set up').flat).toHaveLength(1);
      expect(filterModels(answerOf([SONNET]), 'gpt', 'Not set up').flat).toHaveLength(0);
      const hundred = filterModels(answerOf(many(100, 30)), '', 'Not set up');
      expect(hundred.groups).toHaveLength(30);
      expect(hundred.flat).toHaveLength(100);
      expect(filterModels(answerOf(many(100, 30)), 'm5', 'Not set up').flat).toHaveLength(11);
      const thousand = filterModels(answerOf(many(1000)), '', 'Not set up');
      expect(thousand.flat).toHaveLength(MAX_SHOWN_MODELS);
      expect(thousand.more).toBe(500);
      expect(filterModels(answerOf(many(1000)), 'm1', 'Not set up').flat).toHaveLength(111);
    });

    it('filterModels with 0, 1 and 30 providers that are not set up: always last', () => {
      const logins = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
          providerID: `l${String(index)}`,
          name: `Login ${String(index)}`,
        }));
      for (const count of [0, 1, 30]) {
        const shown = filterModels(answerOf([SONNET], logins(count)), '', 'Not set up');
        expect(shown.flat).toHaveLength(1 + count);
        expect(shown.groups.at(-1)?.label).toBe(count === 0 ? 'Anthropic' : 'Not set up');
      }
      expect(
        filterModels(answerOf([SONNET], logins(30)), 'login 2', 'Not set up').flat,
      ).toHaveLength(12);
    });

    it('a filter of 10,000 characters matches nothing and takes no time', () => {
      const started = performance.now();
      const shown = filterModels(answerOf(many(1000)), 'x'.repeat(10_000), 'Not set up');
      expect(shown.flat).toHaveLength(0);
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it('modelKey and isCurrent keep the same ID of two providers apart (issue 191)', () => {
      expect(modelKey({ providerID: 'a', id: 'b/c' })).not.toBe(
        modelKey({ providerID: 'a/b', id: 'c' }),
      );
      expect(isCurrent({ providerID: 'a', id: 'x' }, { providerID: 'b', id: 'x' })).toBe(false);
      expect(isCurrent({ providerID: 'a', id: 'x' }, { providerID: 'a', id: 'x' })).toBe(true);
      expect(isCurrent({ providerID: 'a', id: 'x' }, undefined)).toBe(false);
    });
  });
});
