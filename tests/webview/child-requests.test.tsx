// @vitest-environment jsdom
// SPEC-SUB-03, FR-SUB-04 (#304): "from subagent <name>" on a permission or question card is a link
// to the subagent's chat; a subagent of a subagent reads "from subagent general (under explore)".
// The link posts the card's ID and nothing else. 0, 1, 30 and 200 cards from 1, 5 and 50
// subagents; the chain at depth 1, 2 and 10; a name of 200 characters (the host cuts it); EN and
// DE; a host without the strings shows the plain label.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatStrings, HostMessage, InitMessage, ViewPending } from '../../src/chat/protocol';
import { PARENT_NAME_LENGTH, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';

const identity = (key: string, ...args: unknown[]) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
const DE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;
const german = chatStrings((key, ...args) =>
  (DE[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);
const english = chatStrings(identity);

const permission = (id: string, extra: Partial<ViewPending> = {}): ViewPending => ({
  id,
  kind: 'permission',
  text: `read ${id}.ts`,
  key: `card-${id}`,
  action: 'read',
  targets: [`${id}.ts`],
  ...extra,
});

const question = (id: string, extra: Partial<ViewPending> = {}): ViewPending => ({
  id,
  kind: 'question',
  text: 'Which one?',
  questions: true,
  fields: [
    {
      type: 'string',
      key: 'q0',
      title: 'Pick',
      options: ['A', 'B'].map((value) => ({ value, label: value })),
    },
  ],
  ...extra,
});

describe('child requests (SPEC-SUB-03, FR-SUB-04)', () => {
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
  const init = (pending: ViewPending[], texts: ChatStrings = english): InitMessage => ({
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings: texts,
    theme: 'dark',
    session: {
      id: 'ses_a',
      title: 'Deploy',
      status: 'working',
      statusText: 'Working',
      icon: 'sync~spin',
      presence: 'known',
      busy: true,
      approval: 'asConfigured',
      review: 'perTask',
      ...(pending.length > 0 ? { pending } : {}),
    },
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages: [],
  });
  const open = async (pending: ViewPending[], texts?: ChatStrings) => {
    stop = start(api, root);
    await host(init(pending, texts));
  };
  const links = () => [
    ...root.querySelectorAll<HTMLElement>(
      '[data-oc-id="chat.permission-subagent-link"], [data-oc-id="chat.form-subagent-link"]',
    ),
  ];
  const commands = () =>
    posted.filter((message) => (message as { type?: string }).type === 'command');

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

  it("0 cards: no link; the session's own request has none either", async () => {
    await open([]);
    expect(links()).toHaveLength(0);
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: init([permission('per_own')]).session,
    });
    expect(root.querySelector('[data-request="per_own"]')).not.toBeNull();
    expect(links()).toHaveLength(0);
    expect(root.querySelector('[data-oc-id="chat.permission-subagent"]')).toBeNull();
  });

  it('depth 1: "from subagent explore" is a link, its tooltip names the subagent, and a click posts the card only', async () => {
    await open([permission('per_1', { subagent: 'explore' })]);
    const link = screen.getByRole('button', { name: 'from subagent explore' });
    expect(link).toBe(links()[0]);
    expect(link.getAttribute('data-oc-id')).toBe('chat.permission-subagent-link');
    expect(link.title).toBe('Open the chat of subagent explore');
    // The label stays inside the card's heading, as before.
    expect(link.closest('[data-oc-id="chat.permission-subagent"]')).not.toBeNull();
    fireEvent.click(link);
    expect(commands()).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.openRequester.command,
        sessionID: 'ses_a',
        card: 'per_1',
      },
    ]);
    // No session ID of a subagent, no child ID, nothing but the card.
    expect(Object.keys(commands()[0] as object).sort()).toEqual([
      'card',
      'command',
      'sessionID',
      'type',
    ]);
  });

  it('depth 2: "from subagent general (under explore)", on a permission card and on a question card', async () => {
    await open([
      permission('per_1', { subagent: 'general', under: ['explore'] }),
      question('que_1', { subagent: 'general', under: ['explore'] }),
    ]);
    const [one, two] = links();
    expect(one?.textContent).toBe('from subagent general (under explore)');
    expect(two?.textContent).toBe('from subagent general (under explore)');
    expect(one?.getAttribute('data-oc-id')).toBe('chat.permission-subagent-link');
    expect(two?.getAttribute('data-oc-id')).toBe('chat.form-subagent-link');
    // The tooltip names the subagent that asks, not the chain.
    expect(one?.title).toBe('Open the chat of subagent general');
    // The name of each card says it too, for a screen reader.
    expect(
      screen.getByRole('group', {
        name: 'Permission needed: read per_1.ts, from subagent general (under explore)',
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole('group', {
        name: 'Question waiting: Which one?, from subagent general (under explore)',
      }),
    ).toBeTruthy();
    fireEvent.click(two as HTMLElement);
    expect(commands()).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.openRequester.command,
        sessionID: 'ses_a',
        card: 'que_1',
      },
    ]);
  });

  it('depth 3 and 10: the chain joins with " › ", the names left out are "…"', async () => {
    await open([
      permission('per_1', { subagent: 'c', under: ['a', 'b'] }),
      permission('per_2', { subagent: 'j', under: ['a', 'h', 'i'], underMore: true }),
    ]);
    expect(links().map((link) => link.textContent)).toEqual([
      'from subagent c (under a › b)',
      'from subagent j (under a › … › h › i)',
    ]);
  });

  it('a name of 200 characters (the host cuts longer ones) and hidden characters: shown in full, as escapes, no overflow-making markup', async () => {
    const long = `${'x'.repeat(PARENT_NAME_LENGTH - 1)}…`;
    await open([
      permission('per_1', { subagent: long, under: [long, long, long] }),
      permission('per_2', { subagent: 'ex‮plore', under: ['a⁦b'] }),
    ]);
    const [one, two] = links();
    expect(one?.textContent).toBe(
      `from subagent ${long} (under ${[long, long, long].join(' › ')})`,
    );
    expect(two?.textContent).toBe('from subagent ex\\u{202E}plore (under a\\u{2066}b)');
    expect((two?.textContent ?? '').includes('‮')).toBe(false);
    // The tooltip carries the name as it is: a tooltip is no card text.
    expect(one?.title).toBe(`Open the chat of subagent ${long}`);
  });

  it('German: "vom Subagenten general (unter explore)"', async () => {
    await open([permission('per_1', { subagent: 'general', under: ['explore'] })], german);
    const [link] = links();
    expect(link?.textContent).toBe('vom Subagenten general (unter explore)');
    expect(link?.title).toBe('Chat des Subagenten general öffnen');
    expect(screen.getByRole('button', { name: 'vom Subagenten general (unter explore)' })).toBe(
      link,
    );
  });

  it('a host without the strings (an older build) shows the plain label, no link, and the chain is not told', async () => {
    const permissionStrings = { ...english.permission };
    delete permissionStrings.openSubagent;
    delete permissionStrings.fromSubagentUnder;
    const older: ChatStrings = { ...english, permission: permissionStrings };
    await open([permission('per_1', { subagent: 'general', under: ['explore'] })], older);
    expect(links()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /from subagent/ })).toBeNull();
    expect(
      within(screen.getByRole('group', { name: /^Permission needed/ })).getByText(
        'from subagent general',
      ),
    ).toBeTruthy();
  });

  it.each([
    { cards: 1, subagents: 1 },
    { cards: 30, subagents: 1 },
    { cards: 30, subagents: 5 },
    { cards: 200, subagents: 5 },
    { cards: 200, subagents: 50 },
  ])(
    '$cards cards from $subagents subagents: one link each, each posts its own card',
    async ({ cards, subagents }) => {
      const items = Array.from({ length: cards }, (_, index) => {
        const owner = (index % subagents) + 1;
        const extra: Partial<ViewPending> = {
          subagent: `agent${String(owner)}`,
          ...(owner > 1 ? { under: [`agent${String(owner - 1)}`] } : {}),
        };
        return index % 3 === 0
          ? question(`que_${String(index)}`, extra)
          : permission(`per_${String(index)}`, extra);
      });
      await open(items);
      expect(links()).toHaveLength(cards);
      const last = cards - 1;
      const link = links()[last];
      const owner = (last % subagents) + 1;
      expect(link?.textContent).toBe(
        owner > 1
          ? `from subagent agent${String(owner)} (under agent${String(owner - 1)})`
          : `from subagent agent${String(owner)}`,
      );
      fireEvent.click(link as HTMLElement);
      expect(commands()).toEqual([
        expect.objectContaining({
          command: WEBVIEW_ACTIONS.openRequester.command,
          card: items[last]?.id,
        }),
      ]);
    },
  );
});
