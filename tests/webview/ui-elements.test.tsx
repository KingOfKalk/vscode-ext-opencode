// @vitest-environment jsdom
// docs/ui-elements.md: the catalog of UI element IDs, kept in sync with the webview (the IDs and
// states it renders, `ELEMENT_STATES`) and with what VS Code renders from package.json.
import { act } from '@testing-library/preact';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostMessage, InitMessage, ViewMessage, ViewSession } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { CONTEXT } from '../../src/ids';
import { WELCOME_STATES } from '../../src/ui/sessionsWelcome';
import { start } from '../../src/webview/app';
import { ELEMENT_STATES, type ElementId } from '../../src/webview/elements';

const ROOT = join(import.meta.dirname, '..', '..');
const WEBVIEW = join(ROOT, 'src', 'webview');
const catalogText = readFileSync(join(ROOT, 'docs', 'ui-elements.md'), 'utf8');

/** The catalog rows: ID and the states listed for it. */
const catalog = new Map<string, string[]>();
for (const line of catalogText.split('\n')) {
  const cells = line.split('|').map((cell) => cell.trim());
  const id = /^`([^`]+)`$/.exec(cells[1] ?? '')?.[1];
  if (!id || cells.length !== 7) continue;
  expect(catalog.has(id), `${id} is listed twice`).toBe(false);
  catalog.set(
    id,
    [...(cells[5] ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? ''),
  );
}
const catalogIds = (prefix: string) =>
  [...catalog.keys()]
    .filter((id) => id.startsWith(prefix))
    .map((id) => id.slice(prefix.length))
    .sort();

const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  contributes: {
    commands: { command: string }[];
    configuration: { properties: Record<string, unknown> };
    views: Record<string, { id: string }[]>;
    viewsContainers: { activitybar: { id: string }[] };
    viewsWelcome: { when: string }[];
  };
};

// Fixtures that together show every element in every state.
const session = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_a',
  title: 'Title',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  ...extra,
});
const assistant = (id: string, extra: Partial<ViewMessage>): ViewMessage => ({
  id,
  role: 'assistant',
  parts: [],
  ...extra,
});
const MESSAGES: ViewMessage[] = [
  { id: 'msg_u', role: 'user', text: 'Hi' },
  assistant('msg_s', {
    streaming: true,
    parts: [
      { kind: 'reasoning', text: 'r', state: 'streaming' },
      { kind: 'text', text: 't', state: 'streaming' },
      { kind: 'tool', id: 'c1', name: 'read', status: 'streaming' },
      { kind: 'tool', id: 'c2', name: 'read', status: 'running' },
    ],
  }),
  assistant('msg_c', {
    parts: [
      { kind: 'reasoning', text: 'r', state: 'done' },
      { kind: 'text', text: 't', state: 'done' },
      { kind: 'tool', id: 'c3', name: 'read', status: 'completed' },
      { kind: 'tool', id: 'c4', name: 'read', status: 'error' },
      { kind: 'unknown', type: 'future' },
    ],
  }),
  assistant('msg_i', {
    streaming: true,
    incomplete: true,
    parts: [
      { kind: 'reasoning', text: 'r', state: 'incomplete' },
      { kind: 'text', text: 't', state: 'incomplete' },
    ],
  }),
];
const init = (extra: Partial<InitMessage>): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language: 'en',
  strings: chatStrings((text) => text),
  theme: 'dark',
  session: session(),
  connection: { state: 'connected', text: '', retry: false },
  messages: MESSAGES,
  ...extra,
});
const STATUSES = ELEMENT_STATES['chat.status'];
const FIXTURES: HostMessage[] = [
  init({ session: session({ folder: 'api' }) }),
  ...STATUSES.map((status): HostMessage => ({
    type: 'patch',
    protocol: PROTOCOL,
    session: session({ status, statusText: status }),
  })),
  ...(['connecting', 'disconnected', 'error'] as const).map((state): HostMessage => ({
    type: 'patch',
    protocol: PROTOCOL,
    connection: { state, text: state, retry: state !== 'connecting' },
  })),
  init({ messages: [] }),
  init({ messages: [], session: session({ presence: 'loading' }) }),
  init({ session: session({ presence: 'deleted' }) }),
];

describe('UI element IDs (docs/ui-elements.md)', () => {
  let root: HTMLElement;
  let stop: () => void;
  /** Every ID rendered by the fixtures, with the states it had. */
  const rendered = new Map<string, Set<string>>();
  const unnamed: string[] = [];

  beforeEach(async () => {
    root = document.createElement('div');
    document.body.append(root);
    stop = start(
      { postMessage: () => undefined, getState: () => undefined, setState: () => undefined },
      root,
    );
    rendered.clear();
    unnamed.length = 0;
    for (const message of FIXTURES) {
      await act(() => {
        window.dispatchEvent(new MessageEvent('message', { data: message }));
      });
      for (const element of root.querySelectorAll('*')) {
        const id = element.getAttribute('data-oc-id');
        if (id === null) {
          unnamed.push(element.outerHTML.slice(0, 80));
          continue;
        }
        const states = rendered.get(id) ?? new Set<string>();
        const state = element.getAttribute('data-oc-state');
        if (state !== null) states.add(state);
        rendered.set(id, states);
      }
    }
  });

  afterEach(() => {
    stop();
    root.remove();
  });

  it('gives every element the webview renders an ID', () => {
    expect(unnamed).toEqual([]);
  });

  it('renders every ID of ELEMENT_STATES, in every state listed there, and no other', () => {
    expect([...rendered.keys()].sort()).toEqual(Object.keys(ELEMENT_STATES).sort());
    for (const [id, states] of rendered) {
      expect([...states].sort(), id).toEqual(
        [...(ELEMENT_STATES[id as ElementId] as readonly string[])].sort(),
      );
    }
  });

  it('lists every webview ID in the catalog with the same states, and no other', () => {
    expect(catalogIds('chat.').map((id) => `chat.${id}`)).toEqual(
      Object.keys(ELEMENT_STATES).sort(),
    );
    for (const [id, states] of Object.entries(ELEMENT_STATES)) {
      expect(catalog.get(id), id).toEqual([...states]);
    }
  });

  it('lists every contributed command, setting, view and welcome key, and no other', () => {
    const { contributes } = manifest;
    expect(catalogIds('command.')).toEqual(contributes.commands.map((c) => c.command).sort());
    expect(catalogIds('setting.')).toEqual(
      Object.keys(contributes.configuration.properties).sort(),
    );
    expect(catalogIds('view.')).toEqual(
      Object.values(contributes.views)
        .flat()
        .map((view) => view.id)
        .sort(),
    );
    expect(catalogIds('view-container.')).toEqual(
      contributes.viewsContainers.activitybar.map((container) => container.id).sort(),
    );
    const welcome = contributes.viewsWelcome.map((entry) => /'(\w+)'$/.exec(entry.when)?.[1]);
    expect(catalogIds('welcome.')).toEqual([...welcome].sort());
    expect(catalogIds('context.')).toEqual(Object.values(CONTEXT).sort());
    expect(catalog.get(`context.${CONTEXT.sessionsWelcome}`)).toEqual([...WELCOME_STATES]);
  });

  it('writes data-oc-id and data-oc-state in one place only, and styles no ID', () => {
    for (const file of readdirSync(WEBVIEW).filter((name) => name !== 'elements.ts')) {
      const text = readFileSync(join(WEBVIEW, file), 'utf8');
      if (file.endsWith('.css')) {
        expect(text, file).not.toContain('data-oc-id');
      } else {
        expect(text, file).not.toMatch(/data-oc-(id|state)/);
      }
    }
  });

  it('uses classes for styling only: `oc-` prefixed (codicons excepted), never naming a state', () => {
    const states = new Set(Object.values(ELEMENT_STATES).flat() as string[]);
    const classes: string[] = [];
    for (const file of readdirSync(WEBVIEW)) {
      const text = readFileSync(join(WEBVIEW, file), 'utf8');
      if (file.endsWith('.css')) {
        const plain = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{[^}]*\}/g, '{}');
        // VS Code's own classes on body are not ours.
        for (const match of plain.matchAll(/(?<!body)\.([a-zA-Z][\w-]*)/g))
          classes.push(match[1] ?? '');
      } else if (file.endsWith('.tsx')) {
        for (const match of text.matchAll(/class=(?:"([^"]*)"|\{`([^`]*)`\})/g)) {
          classes.push(...(match[1] ?? match[2] ?? '').replace(/\$\{[^}]*\}/g, '').split(/\s+/));
        }
      }
    }
    const own = classes.filter((name) => name !== '' && !name.startsWith('codicon'));
    expect(own.length).toBeGreaterThan(10);
    for (const name of own) {
      expect(name).toMatch(/^oc-[a-z0-9-]*$/);
      expect(name).not.toMatch(/(^|-)(is|has)-|--/);
      const words = name.split('-');
      expect(
        words.some((word) => states.has(word)),
        `${name} names a state`,
      ).toBe(false);
    }
  });
});
