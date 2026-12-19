// @vitest-environment jsdom
// SPEC-CFG-07, FR-CFG-01 (issue 204): the model list of the input toolbar. A list in the page above
// the toolbar, as the agent and approval mode pickers, with a filter on top: the models in groups by
// provider, every entry naming its provider, the current one checked, the providers that are not set
// up last. The keys of the filter, the host's answer (checked, the newest only), and the lists tried
// with 0, 1, n and very large: models, providers and texts. Issue 218: the host filters (an answer
// has `matched`; a query per pause in the typing, the previous answer stays until the newest comes);
// an answer without `matched` is an older host's: all models, filtered here.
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
import { MAX_SHOWN_MODELS, modelKey, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { filterWords, matchesWords } from '../../src/chat/modelFilter';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import {
  filterModels,
  isCurrent,
  MAX_ANSWER_MODELS,
  MAX_LEGACY_ANSWER_MODELS,
  modelsAnswerOf,
} from '../../src/webview/models';
import { keepsKeys } from '../../src/webview/page-keys';
import { FILTER_DEBOUNCE_MS } from '../../src/webview/pickers';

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
      filter?: string;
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
      /** The models that match: a host that filters (issue 218); none: an older host's answer. */
      matched?: number;
    } = {},
    seq = queries().at(-1)?.seq ?? 0,
  ) =>
    host({
      type: 'models',
      protocol: PROTOCOL,
      seq,
      models,
      notSetUp: extra.notSetUp ?? [],
      ...(extra.matched === undefined ? {} : { matched: extra.matched }),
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
  /** The pause after the last key: the page sends its query. */
  const pause = () =>
    act(() => new Promise((resolve) => setTimeout(resolve, FILTER_DEBOUNCE_MS + 60)));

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

    // SPEC-CFG-07 AC-4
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
      // Each entry says its provider, its ID (#218) and what OpenCode says of the model; its description.
      const descriptions = byId('chat.model-option-description').map((each) => each.textContent);
      expect(descriptions).toEqual([
        'Anthropic · claude-opus-5-5',
        'Anthropic · claude-sonnet-5-5 · 200K context · $3 in, $15 out per 1M tokens',
        'OpenAI · gpt-6',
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

    it('modelsAnswerOf: no answer without a sequence number or lists; at most 500 models of a host that filters, 20,000 of an older one', () => {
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
      // An older host: no `matched`, all models.
      const huge = modelsAnswerOf({
        seq: 1,
        models: many(MAX_LEGACY_ANSWER_MODELS + 5),
        notSetUp: [],
      });
      expect(huge?.models).toHaveLength(MAX_LEGACY_ANSWER_MODELS);
      expect(huge?.matched).toBeUndefined();
      // A host that filters: at most 500 models, and `matched` is at least what it sent.
      expect(MAX_ANSWER_MODELS).toBe(MAX_SHOWN_MODELS);
      const cut = modelsAnswerOf({
        seq: 1,
        models: many(MAX_ANSWER_MODELS + 5),
        notSetUp: [],
        matched: 20_000,
      });
      expect(cut?.models).toHaveLength(MAX_ANSWER_MODELS);
      expect(cut?.matched).toBe(20_000);
      // A count that is none is no host that filters; one below what it sent is what it sent.
      for (const matched of [-1, 1.5, '3', null, Number.NaN]) {
        expect(
          modelsAnswerOf({ seq: 0, models: [SONNET], notSetUp: [], matched }),
        ).not.toHaveProperty('matched');
      }
      expect(
        modelsAnswerOf({ seq: 0, models: [SONNET, GPT], notSetUp: [], matched: 1 })?.matched,
      ).toBe(2);
      expect(modelsAnswerOf({ seq: 0, models: [], notSetUp: [], matched: 0 })?.matched).toBe(0);
      expect(
        modelsAnswerOf({ seq: 0, models: [], notSetUp: [], current: { providerID: 'p' } })?.current,
      ).toBeUndefined();
    });
  });

  describe('the keys: Up, Down, PageUp, PageDown, Home and End, and typing', () => {
    it('moves over the entries of all groups, the logins included, and stops at the ends', async () => {
      await open();
      await show([OPUS, SONNET, GPT], { notSetUp: [LATER] });
      // No current model listed: the first entry is active.
      expect(active()).toBe(options()[0]);
      await keys('ArrowUp');
      expect(active()).toBe(options()[0]);
      await keys('ArrowDown', 'ArrowDown');
      expect(active()).toBe(options()[2]);
      await keys('PageDown');
      expect(active()).toBe(options()[3]);
      await keys('ArrowDown');
      expect(active()).toBe(options()[3]);
      await keys('ArrowUp');
      expect(active()).toBe(options()[2]);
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

    it('Home and End move the caret of the filter (issue 218): not prevented, the active entry stays, with 0, 1 and 500 entries', async () => {
      // `fireEvent` returns false when the page called preventDefault.
      const homeEnd = () => ['Home', 'End'].map((key) => fireEvent.keyDown(filter(), { key }));
      for (const [models, matched] of [
        [[], 0],
        [[SONNET], 1],
        [many(500), 500],
      ] as const) {
        stop?.();
        root.replaceChildren();
        posted = [];
        await open();
        await show([...models], { matched });
        const before = filter().getAttribute('aria-activedescendant');
        expect(homeEnd()).toEqual([true, true]);
        await act(() => undefined);
        expect(filter().getAttribute('aria-activedescendant')).toBe(before);
        // Arrows are still the list's: prevented.
        if (models.length > 0)
          expect(fireEvent.keyDown(filter(), { key: 'ArrowDown' })).toBe(false);
      }
    });

    it('Home and End leave the active entry where it is', async () => {
      await open();
      await show([OPUS, SONNET, GPT], { matched: 3 });
      await keys('ArrowDown', 'ArrowDown');
      expect(active()).toBe(options()[2]);
      await keys('Home');
      expect(active()).toBe(options()[2]);
      await keys('End');
      expect(active()).toBe(options()[2]);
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
      await keys('PageDown');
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
      await keys('PageDown', 'Enter');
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
      expect(byId('chat.model-option-description')[0]?.textContent).toBe(`${long} · a`);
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
      await keys('ArrowUp', 'Enter');
      expect(commands().at(-1)).toMatchObject({ model: { providerID: 'acme', id: 'shared' } });
    });
  });

  describe('the host filters (issue 218)', () => {
    const ALL = [OPUS, SONNET, GPT];
    /** What the host answers to `filter`: the first 500 that match, the logins that match, `matched`. */
    const hostAnswer = (
      catalog: ViewModel[],
      logins: ViewProviderLogin[] = [],
      filter = '',
    ): [ViewModel[], { matched: number; notSetUp: ViewProviderLogin[] }] => {
      const words = filterWords(filter);
      const hits = catalog.filter((each) => matchesWords(words, each.name, each.provider, each.id));
      return [
        hits.slice(0, MAX_SHOWN_MODELS),
        {
          matched: hits.length,
          notSetUp: logins.filter((each) => matchesWords(words, each.name, each.providerID)),
        },
      ];
    };
    /** The host answers the newest query of the page, as it does (the answer to that `seq`). */
    const ask = async (catalog: ViewModel[], logins: ViewProviderLogin[] = []) => {
      const query = queries().at(-1);
      const [models, extra] = hostAnswer(catalog, logins, query?.filter);
      await answer(models, extra, query?.seq);
    };
    /** Longer than the pause of the announcer. */
    const rest = () => act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    const announced = () => byId('chat.announcement').map((each) => each.textContent);
    const withoutCount = (strings: ChatStrings): ChatStrings => {
      const models = strings.pickers?.models;
      if (!strings.pickers || !models) return strings;
      const trimmed = { ...models };
      delete trimmed.count;
      return { ...strings, pickers: { ...strings.pickers, models: trimmed } };
    };

    it('the query that opens the list has no filter; a change of the filter is a query with one, after a pause', async () => {
      await open();
      fireEvent.click(picker());
      await act(() => undefined);
      expect(queries()).toHaveLength(1);
      expect(queries()[0]).not.toHaveProperty('filter');
      await ask(ALL);
      await type('son');
      // Not before the pause, and the list is still the one of the answer.
      expect(queries()).toHaveLength(1);
      expect(options()).toHaveLength(3);
      await pause();
      expect(queries()).toEqual([
        { type: 'modelsQuery', sessionID: 'ses_a', seq: 0 },
        { type: 'modelsQuery', sessionID: 'ses_a', seq: 1, filter: 'son' },
      ]);
      await ask(ALL);
      expect(names()).toEqual(['Claude Sonnet 5.5, Anthropic']);
    });

    it('a burst of keys is one query, with what was typed last; a filter typed and taken back is none', async () => {
      await open();
      await show(ALL, { matched: 3 });
      for (const text of ['c', 'cl', 'cla', 'clau'])
        fireEvent.input(filter(), { target: { value: text } });
      await act(() => undefined);
      await pause();
      expect(queries().map((query) => query.filter)).toEqual([undefined, 'clau']);
      // Typed and taken back within the pause: it is the filter of the newest query again.
      await type('clau');
      await type('clauX');
      await type('clau');
      await pause();
      expect(queries()).toHaveLength(2);
      // Cleared: a query with an empty filter (not the one that opens the list).
      await type('');
      await pause();
      expect(queries()).toHaveLength(3);
      expect(queries()[2]).toMatchObject({ seq: 2, filter: '' });
    });

    it('keeps the previous answer until the newest one comes: no "Loading", Enter waits, the keys move', async () => {
      await open();
      await show(ALL, { matched: 3 });
      await type('gpt');
      await pause();
      // The query is out: the list is the previous answer, the status does not say it loads.
      expect(options()).toHaveLength(3);
      expect(status()).toBeUndefined();
      await keys('ArrowDown', 'Enter');
      expect(commands()).toEqual([]);
      expect(byId('chat.model-popup')).toHaveLength(1);
      await ask(ALL);
      expect(names()).toEqual(['GPT-6, OpenAI']);
      await keys('Enter');
      expect(commands().at(-1)).toMatchObject({ model: { providerID: 'openai', id: 'gpt-6' } });
    });

    it('a keystroke burst: an answer to an older query is the previous answer, a late one after the newest is dropped', async () => {
      await open();
      await show(ALL, { matched: 3 });
      await type('o');
      await pause();
      await type('op');
      await pause();
      expect(queries().map((query) => query.seq)).toEqual([0, 1, 2]);
      // The answer to the query before the newest: shown (nothing flashes) but not acted on.
      await answer([OPUS, GPT], { matched: 2 }, 1);
      expect(options()).toHaveLength(2);
      posted = [];
      await keys('Enter');
      expect(commands()).toEqual([]);
      await answer([OPUS], { matched: 1 }, 2);
      expect(names()).toEqual(['Claude Opus 5.5, Anthropic']);
      await answer([GPT], { matched: 1 }, 1);
      expect(names()).toEqual(['Claude Opus 5.5, Anthropic']);
      // An answer to a query the page never sent is none of its.
      await answer([GPT], { matched: 1 }, 9);
      expect(names()).toEqual(['Claude Opus 5.5, Anthropic']);
    });

    it('a key while the opening query is out: only the answer to the newest one counts, the current model does not move the entry', async () => {
      await open();
      fireEvent.click(picker());
      await act(() => undefined);
      await type('claude');
      await pause();
      expect(queries().map((query) => query.filter)).toEqual([undefined, 'claude']);
      expect(status()?.getAttribute('data-oc-state')).toBe('searching');
      // The host drops the answer to the opening and answers the newest: SONNET is current.
      await ask(ALL);
      expect(names()).toEqual(['Claude Opus 5.5, Anthropic', 'Claude Sonnet 5.5, Anthropic']);
      await answer(hostAnswer(ALL, [], 'claude')[0], { matched: 2, current: SONNET });
      expect(active()).toBe(options()[0]);
    });

    it('the answer to a cleared filter does not move the active entry', async () => {
      await open();
      await show(ALL, { matched: 3, current: GPT });
      // The current model is the active entry of the first answer.
      expect(active()).toBe(options()[2]);
      await type('claude');
      await pause();
      await ask(ALL);
      await keys('ArrowDown');
      expect(active()).toBe(options()[1]);
      await type('');
      await pause();
      await answer(ALL, { matched: 3, current: GPT });
      expect(options()).toHaveLength(3);
      // Not on the current model again: the typing put it on the first entry.
      expect(active()).toBe(options()[0]);
    });

    it('opening again: a query without a filter, an answer of the list before is none of this one', async () => {
      await open();
      await show(ALL, { matched: 3 });
      await type('gpt');
      await pause();
      await keys('Escape');
      fireEvent.click(picker());
      await act(() => undefined);
      expect(queries().map((query) => query.filter)).toEqual([undefined, 'gpt', undefined]);
      await answer([GPT], { matched: 1 }, 1);
      expect(status()?.getAttribute('data-oc-state')).toBe('searching');
      await answer(ALL, { matched: 3 }, 2);
      expect(options()).toHaveLength(3);
      // The filter is empty again: the same text is a query again.
      await type('gpt');
      await pause();
      expect(queries().at(-1)).toMatchObject({ seq: 3, filter: 'gpt' });
    });

    it('Enter before the pause chooses nothing: it sends the query at once, the next Enter chooses from the answer', async () => {
      await open();
      await show(ALL, { matched: 3 });
      // Typed, Enter at once: the list is still the unfiltered one, its first entry is Opus.
      await type('gpt');
      expect(queries()).toHaveLength(1);
      await keys('Enter');
      expect(commands()).toEqual([]);
      expect(byId('chat.model-popup')).toHaveLength(1);
      expect(queries().map((query) => query.filter)).toEqual([undefined, 'gpt']);
      // The query is out: Enter does nothing, and sends no second query.
      await keys('Enter');
      expect(commands()).toEqual([]);
      expect(queries()).toHaveLength(2);
      await ask(ALL);
      expect(names()).toEqual(['GPT-6, OpenAI']);
      await keys('Enter');
      expect(commands().at(-1)).toMatchObject({ model: { providerID: 'openai', id: 'gpt-6' } });
      // The pause does not send it a second time.
      await pause();
      expect(queries()).toHaveLength(2);
    });

    it('Enter after a later key: the list of the earlier filter is no list of the new one', async () => {
      const gpt4 = model('openai', 'gpt-4', { name: 'GPT-4', provider: 'OpenAI' });
      await open();
      await show([GPT, gpt4], { matched: 2 });
      await type('gpt');
      await pause();
      await ask([GPT, gpt4]);
      expect(options()).toHaveLength(2);
      await type('gpt-4');
      await keys('Enter');
      expect(commands()).toEqual([]);
      expect(queries().at(-1)).toMatchObject({ filter: 'gpt-4' });
      await ask([GPT, gpt4]);
      expect(names()).toEqual(['GPT-4, OpenAI']);
      await keys('Enter');
      expect(commands().at(-1)).toMatchObject({ model: { providerID: 'openai', id: 'gpt-4' } });
    });

    it('the list keys are ignored while the list is the answer to an older filter: the entry on is the first of the answer', async () => {
      await open();
      await show(ALL, { matched: 3, current: GPT });
      expect(active()).toBe(options()[2]);
      await type('c');
      // In the pause, and while the query is out.
      await keys('ArrowDown', 'PageDown', 'ArrowUp');
      expect(active()).toBe(options()[0]);
      await pause();
      await keys('ArrowDown', 'ArrowDown', 'PageDown');
      expect(active()).toBe(options()[0]);
      await ask(ALL);
      expect(names()).toHaveLength(2);
      expect(active()).toBe(options()[0]);
      // The answer is there: the keys move again.
      await keys('ArrowDown');
      expect(active()).toBe(options()[1]);
    });

    it('does not announce while the list is the answer to an older filter', async () => {
      await open();
      await show(many(12), { matched: 12 });
      await rest();
      expect(announced()).toEqual(['12 models']);
      await type('m3');
      await rest();
      expect(announced()).toEqual(['12 models']);
    });

    it('a trailing or double space is no new query; the query has the words with one space', async () => {
      await open();
      await show(ALL, { matched: 3 });
      await type('claude');
      await pause();
      await type('claude ');
      await pause();
      await type(' claude');
      await pause();
      expect(queries().map((query) => query.filter)).toEqual([undefined, 'claude']);
      await type('claude   opus ');
      await pause();
      expect(queries().map((query) => query.filter)).toEqual([undefined, 'claude', 'claude opus']);
      // Blank is the same as none: back to '' is one query, more blanks are none.
      await type('   ');
      await pause();
      expect(queries().at(-1)).toMatchObject({ filter: '' });
      const count = queries().length;
      await type('     ');
      await pause();
      expect(queries()).toHaveLength(count);
    });

    it('an IME composing sends no query until it ends; a filter of more than 200 characters is cut for the host', async () => {
      await open();
      await show(ALL, { matched: 3 });
      fireEvent.compositionStart(filter());
      await type('にほ');
      await pause();
      expect(queries()).toHaveLength(1);
      fireEvent.compositionEnd(filter(), { data: 'にほ' });
      await act(() => undefined);
      await pause();
      expect(queries().map((query) => query.filter)).toEqual([undefined, 'にほ']);
      // A composition that left more than the field takes (jsdom does not cut it).
      fireEvent.compositionStart(filter());
      await type('x'.repeat(250));
      fireEvent.compositionEnd(filter());
      await act(() => undefined);
      await pause();
      expect(queries().at(-1)?.filter).toBe('x'.repeat(200));
    });

    it('the filter field takes 200 characters at most (the host drops more)', async () => {
      await open();
      await show(ALL, { matched: 3 });
      expect(filter().maxLength).toBe(200);
    });

    it('an older host (an answer without `matched`): the page filters, and sends no further query', async () => {
      await open();
      fireEvent.click(picker());
      await act(() => undefined);
      await type('gpt');
      await answer(ALL);
      // Typed before the answer: its query is not sent any more, the list is filtered here.
      await pause();
      expect(queries()).toHaveLength(1);
      expect(names()).toEqual(['GPT-6, OpenAI']);
      await type('opus');
      await pause();
      expect(queries()).toHaveLength(1);
      expect(names()).toEqual(['Claude Opus 5.5, Anthropic']);
      // Enter is not held up: the answer fits any filter.
      posted = [];
      await keys('Enter');
      expect(commands().at(-1)).toMatchObject({
        model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
      });
    });

    it('with the count text, an older host says it as well; without it, only the status', async () => {
      await open();
      await show(ALL);
      await type('c');
      await rest();
      expect(announced()).toEqual(['2 models']);
      stop?.();
      root.replaceChildren();
      await open({}, withoutCount(chatStrings(identity)));
      await show(ALL);
      await type('zzz');
      await rest();
      expect(announced()).toEqual(['No model matches the filter.']);
      await type('c');
      await rest();
      // No count text and nothing cut: nothing to say.
      expect(announced()).toEqual(['No model matches the filter.']);
    });

    it('says how many models match, once per answer that changes it', async () => {
      await open();
      await show(many(12), { matched: 12 });
      await rest();
      expect(announced()).toEqual(['12 models']);
      const first = byId('chat.announcement')[0];
      // The lists changed, the same count: not said again.
      await answer(many(12), { matched: 12 });
      await rest();
      expect(byId('chat.announcement')[0]).toBe(first);
      // One match: the singular.
      await type('m3');
      await pause();
      await answer(
        many(12).filter((each) => each.id === 'm3'),
        { matched: 1 },
      );
      await rest();
      expect(announced()).toEqual(['1 model']);
      // Not while the newest query is out.
      await type('m');
      await pause();
      await rest();
      expect(announced()).toEqual(['1 model']);
      await answer(many(12), { matched: 12 });
      await rest();
      expect(announced()).toEqual(['12 models']);
    });

    it('says 0 and the hint when nothing matches, and the models only (not the logins) when only a login matches', async () => {
      await open();
      await show(ALL, { matched: 3, notSetUp: [LATER] });
      await type('nothing like it');
      await pause();
      await answer([], { matched: 0 });
      await rest();
      expect(status()?.getAttribute('data-oc-state')).toBe('no-matches');
      expect(announced()).toEqual(['No model matches the filter.']);
      await type('mistral');
      await pause();
      await answer([], { matched: 0, notSetUp: [LATER] });
      await rest();
      expect(names()).toEqual(['Mistral']);
      expect(status()).toBeUndefined();
      expect(announced()).toEqual(['0 models']);
    });

    it('an empty catalog is "No models" for no filter, "No model matches" for a filter', async () => {
      await open();
      await show([], { matched: 0 });
      expect(status()?.getAttribute('data-oc-state')).toBe('no-models');
      await type('x');
      await pause();
      await answer([], { matched: 0 });
      expect(status()?.getAttribute('data-oc-state')).toBe('no-matches');
      await type('');
      await pause();
      await answer([], { matched: 0 });
      expect(status()?.getAttribute('data-oc-state')).toBe('no-models');
    });

    it('German: "1 Modell", "20.000 Modelle", and the plural of the models that are cut', async () => {
      const strings = chatStrings(identity);
      const models = strings.pickers?.models;
      if (!strings.pickers || !models) throw new Error('no strings');
      const de: ChatStrings = {
        ...strings,
        pickers: {
          ...strings.pickers,
          models: { ...models, count: { one: '{0} Modell', other: '{0} Modelle' } },
        },
      };
      stop = start(api, root);
      await host({ ...init({}, de), language: 'de' });
      await show([SONNET], { matched: 1 });
      await rest();
      expect(announced()).toEqual(['1 Modell']);
      await answer(many(MAX_SHOWN_MODELS), { matched: 20_000 });
      await rest();
      expect(announced()[0]).toMatch(/^20\.000 Modelle 19\.500 /u);
    });

    it('0, 1, 100, 500, 501 and 20,000 models: what the status says and how many entries show', async () => {
      const cases: [number, number, string | undefined][] = [
        [0, 0, undefined],
        [1, 1, undefined],
        [100, 100, undefined],
        [500, 500, undefined],
        [501, 501, '1 more model matches. Type to narrow the list.'],
        [20_000, 20_000, '19,500 more models match. Type to narrow the list.'],
      ];
      for (const [matched, total, more] of cases) {
        stop?.();
        root.replaceChildren();
        posted = [];
        await open();
        await show(many(Math.min(matched, MAX_SHOWN_MODELS)), { matched: total });
        await rest();
        expect(screen.queryAllByRole('option').length, `${String(matched)} models`).toBe(
          Math.min(matched, MAX_SHOWN_MODELS),
        );
        expect(status()?.textContent, `${String(matched)} models`).toBe(
          matched === 0 ? 'No models. Log in to a provider, or try again in a moment.' : more,
        );
      }
    });

    it('a catalog of 20,000 models: a filter that matches 0, 1, 500 and 501 models, asked of the host', async () => {
      const catalog = many(20_000, 40);
      const small = many(501);
      for (const [from, text, matched, shown] of [
        [catalog, 'zzz', 0, 0],
        [catalog, 'm19999', 1, 1],
        [catalog, 'p7', 500, 500],
        [small, 'p0', 501, 500],
        [catalog, 'p', 20_000, 500],
      ] as const) {
        stop?.();
        root.replaceChildren();
        posted = [];
        await open();
        await show(...hostAnswer([...from]));
        await type(text);
        await pause();
        await ask([...from]);
        expect(screen.queryAllByRole('option').length, text).toBe(shown);
        expect(status()?.textContent, text).toBe(
          matched === 0
            ? 'No model matches the filter.'
            : matched > MAX_SHOWN_MODELS
              ? `${(matched - MAX_SHOWN_MODELS).toLocaleString('en')} more ${matched - MAX_SHOWN_MODELS === 1 ? 'model matches' : 'models match'}. Type to narrow the list.`
              : undefined,
        );
      }
    });
  });

  describe('the model ID in the list (issue 218)', () => {
    const description = (index = 0) => byId('chat.model-option-description')[index]?.textContent;

    it('shows "Provider · ID · detail", and the option is described by it', async () => {
      await open();
      await show([OPUS, SONNET], { matched: 2 });
      expect(description(0)).toBe('Anthropic · claude-opus-5-5');
      expect(description(1)).toBe(
        'Anthropic · claude-sonnet-5-5 · 200K context · $3 in, $15 out per 1M tokens',
      );
      const option = options()[1] as HTMLElement;
      expect(
        document.getElementById(option.getAttribute('aria-describedby') ?? 'none')?.textContent,
      ).toBe(description(1));
    });

    it('leaves the ID out where the name is the ID, and shows it where it equals the provider or the name has it', async () => {
      await open();
      await show(
        [
          model('acme', 'same', { name: 'same', provider: 'Acme' }),
          model('acme', 'Acme', { name: 'Model', provider: 'Acme' }),
          model('acme', 'gpt', { name: 'GPT gpt 6', provider: 'Acme' }),
        ],
        { matched: 3 },
      );
      expect(byId('chat.model-option-description').map((each) => each.textContent)).toEqual([
        'Acme',
        'Acme · Acme',
        'Acme · gpt',
      ]);
    });

    it('an ID of 256 characters is whole in the description (the style sheet wraps it)', async () => {
      const long = 'x'.repeat(256);
      await open();
      await show([model('acme', long, { name: 'Long' })], { matched: 1 });
      expect(description()).toBe(`Acme · ${long}`);
      // The option's name for screen readers has no ID: it is no longer for it.
      expect(names()).toEqual(['Long, Acme']);
    });

    it('100 models and the 500 of 20,000 show their ID; the page of an older host shows it too', async () => {
      await open();
      await show(many(100), { matched: 100 });
      expect(byId('chat.model-option-description')).toHaveLength(100);
      expect(
        byId('chat.model-option-description').every((each, index) =>
          each.textContent?.endsWith(` · m${String(index)}`),
        ),
      ).toBe(true);
      stop?.();
      root.replaceChildren();
      posted = [];
      await open();
      await show(many(20_000));
      expect(byId('chat.model-option-description')).toHaveLength(MAX_SHOWN_MODELS);
      expect(description(499)).toBe('P0 · m499');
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

    it('matchesWords: no words match everything, every word must be in one of the texts, any case', () => {
      expect(matchesWords([], 'x')).toBe(true);
      expect(matchesWords([], '')).toBe(true);
      expect(matchesWords(['son', 'anth'], 'Claude Sonnet', 'Anthropic', 'id')).toBe(true);
      expect(matchesWords(['son', 'zzz'], 'Claude Sonnet', 'Anthropic', 'id')).toBe(false);
      expect(matchesWords(['id'], 'Claude', 'Anthropic', 'ID-1')).toBe(true);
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
