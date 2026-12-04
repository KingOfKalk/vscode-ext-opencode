// SPEC-DIST-06, SPEC-PLAT-04: the dev command "Dump Store" writes IDs, statuses, counts and types,
// never user content. A canary with a space and a slash stands in for every kind of content; none
// may reach the dump, and a field the store gets later stays out until the dump names it.
import { describe, expect, it } from 'vitest';
import type { Json } from '../../src/api/json';
import { dumpStore, LIMITS, type StoreDump } from '../../src/dev/storeDump';
import { MAX_ID_LENGTH, safeId } from '../../src/dev/safe';
import { SessionStore } from '../../src/store/store';

const log = { debug: () => undefined, warn: () => undefined };

/** Content that is no ID: it has a space and a slash, so not even `safeId` would let it through. */
const canary = (kind: string) => `secret plan /canary-${kind}`;

const CANARIES = {
  prompt: canary('prompt'),
  'session title': canary('session-title'),
  directory: canary('directory'),
  agent: canary('agent'),
  'model ID': canary('model'),
  'session metadata': canary('session-metadata'),
  'assistant text': canary('assistant-text'),
  reasoning: canary('reasoning'),
  'tool input': canary('tool-input'),
  'tool output': canary('tool-output'),
  'tool error message': canary('tool-error'),
  'tool metadata': canary('tool-metadata'),
  'unknown part': canary('unknown-part'),
  'assistant error message': canary('assistant-error'),
  'other message': canary('other-message'),
  'queued prompt': canary('queued-prompt'),
  'permission target': canary('permission-target'),
  'permission save pattern': canary('permission-save'),
  'permission message': canary('permission-message'),
  'form title': canary('form-title'),
  'form field': canary('form-field'),
  'form answer': canary('form-answer'),
  'form metadata': canary('form-metadata'),
  'file path': canary('file-path'),
} as const;

function session(id: string, extra: Json = {}): Json {
  return {
    id,
    title: CANARIES['session title'],
    location: { directory: CANARIES.directory },
    agent: CANARIES.agent,
    model: { id: CANARIES['model ID'], providerID: 'mock' },
    metadata: { note: CANARIES['session metadata'] },
    time: { created: 1, updated: 2 },
    ...extra,
  };
}

const user = (id: string, created: number, text: string = CANARIES.prompt): Json => ({
  id,
  type: 'user',
  text,
  time: { created },
});

function tool(id: string, name = 'bash'): Json {
  return {
    type: 'tool',
    id,
    name,
    state: {
      status: 'completed',
      input: { command: CANARIES['tool input'] },
      content: [{ type: 'text', text: CANARIES['tool output'] }],
      error: { type: 'tool.failed', message: CANARIES['tool error message'] },
      metadata: { note: CANARIES['tool metadata'] },
    },
  };
}

/** A store full of content: every field that can hold user content holds a canary. */
function fullStore(): SessionStore {
  const store = new SessionStore(log);
  store.applySnapshot({
    sessions: [session('ses_1', { outcome: 'failed' }), session('ses_2', { parentID: 'ses_1' })],
    active: { ses_2: { type: 'running' } },
    permissions: [
      {
        id: 'perm_1',
        sessionID: 'ses_1',
        action: 'bash',
        resources: [CANARIES['permission target'], '/etc/passwd'],
        save: [CANARIES['permission save pattern']],
        message: CANARIES['permission message'],
        source: { messageID: 'msg_2', id: 'call_1' },
      },
    ],
    forms: [
      {
        id: 'form_1',
        sessionID: 'ses_1',
        title: CANARIES['form title'],
        fields: [{ label: CANARIES['form field'], answer: CANARIES['form answer'] }],
        metadata: { note: CANARIES['form metadata'] },
      },
    ],
    messages: new Map<string, Json[]>([
      [
        'ses_1',
        [
          {
            id: 'msg_3',
            type: 'other-kind',
            raw: CANARIES['other message'],
            time: { created: 3 },
            note: CANARIES['other message'],
          },
          {
            id: 'msg_2',
            type: 'assistant',
            time: { created: 2, completed: 3 },
            error: { type: 'provider.auth', message: CANARIES['assistant error message'] },
            content: [
              { type: 'text', text: CANARIES['assistant text'] },
              { type: 'reasoning', text: CANARIES.reasoning },
              tool('call_1'),
              { type: 'novel', payload: CANARIES['unknown part'] },
            ],
          },
          user('msg_1', 1),
        ],
      ],
    ]),
    inbox: new Map<string, Json[]>([
      [
        'ses_1',
        [
          {
            id: 'inbox_1',
            type: 'user',
            delivery: 'queue',
            payload: { text: CANARIES['queued prompt'] },
          },
        ],
      ],
    ]),
  });
  // The files of a step come with `session.step.ended` only; the live message gets them here.
  for (const message of store.messages('ses_1')) {
    if (message.kind === 'assistant') message.files = [CANARIES['file path']];
  }
  return store;
}

/** Every key path of a JSON value, arrays as `[]`. */
function paths(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => paths(item, `${prefix}[]`));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => [
      `${prefix}.${key}`,
      ...paths(item, `${prefix}.${key}`),
    ]);
  }
  return [];
}

/** Every string of a JSON value. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(strings);
  return [];
}

/**
 * The only key paths a dump may have. Adding a field to src/dev/storeDump.ts fails the test below
 * until it is added here, deliberately: a reviewer sees what the dump now says.
 */
const ALLOWED_PATHS = [
  '.source',
  '.schema',
  '.counts',
  '.counts.sessions',
  '.counts.permissions',
  '.counts.forms',
  '.sessionsOmitted',
  '.sessions',
  '.sessions[].id',
  '.sessions[].parentID',
  '.sessions[].archived',
  '.sessions[].serverStatus',
  '.sessions[].displayStatus',
  '.sessions[].outcome',
  '.sessions[].flags',
  '.sessions[].open',
  '.sessions[].hasOlderHistory',
  '.sessions[].retryAttempt',
  '.sessions[].permissionCount',
  '.sessions[].formCount',
  '.sessions[].inboxCount',
  '.sessions[].inbox',
  '.sessions[].inbox[].id',
  '.sessions[].inbox[].type',
  '.sessions[].inbox[].delivery',
  '.sessions[].messageCount',
  '.sessions[].messagesOmitted',
  '.sessions[].messages',
  '.sessions[].messages[].id',
  '.sessions[].messages[].kind',
  '.sessions[].messages[].type',
  '.sessions[].messages[].complete',
  '.sessions[].messages[].incomplete',
  '.sessions[].messages[].errorType',
  '.sessions[].messages[].partCount',
  '.sessions[].messages[].partsOmitted',
  '.sessions[].messages[].parts',
  '.sessions[].messages[].parts[].kind',
  '.sessions[].messages[].parts[].state',
  '.sessions[].messages[].parts[].tool',
  '.sessions[].messages[].parts[].callID',
  '.sessions[].messages[].parts[].toolStatus',
  '.sessions[].messages[].parts[].type',
  '.permissions',
  '.permissions[].id',
  '.permissions[].sessionID',
  '.permissions[].action',
  '.permissions[].resourceCount',
  '.permissions[].saveCount',
  '.forms',
  '.forms[].id',
  '.forms[].sessionID',
  '.forms[].fieldCount',
];

/** What a string of a dump looks like: an ID or a word, possibly cut with its length. */
const SAFE_STRING = /^[A-Za-z0-9_.:?-]+(\.\.\.\(\d+ characters\))?$/;

const dumpText = (store: SessionStore) => JSON.stringify(dumpStore(store), undefined, 2);

describe('Dump Store (SPEC-DIST-06)', () => {
  describe('redaction (SPEC-PLAT-04)', () => {
    const text = dumpText(fullStore());

    it('has a canary for every kind of content in the store, all in the store', () => {
      // The fixture works: the store keeps the content, so a leak would show.
      const store = fullStore();
      const held = JSON.stringify([
        store.sessions(),
        store.messages('ses_1'),
        store.inbox('ses_1'),
        store.permissions(),
        store.forms(),
      ]);
      for (const [kind, value] of Object.entries(CANARIES)) {
        expect(held, kind).toContain(JSON.stringify(value).slice(1, -1));
      }
    });

    it.each(Object.entries(CANARIES))('does not contain the %s', (_kind, value) => {
      expect(text).not.toContain(value);
    });

    it.each(['secret plan', 'canary', '/etc/passwd', '/'])('does not contain %j at all', (word) => {
      expect(text.toLowerCase()).not.toContain(word.toLowerCase());
    });

    it('says what a dump is for: IDs, statuses, counts and types', () => {
      const dump = JSON.parse(text) as StoreDump;
      expect(dump.counts).toEqual({ sessions: 2, permissions: 1, forms: 1 });
      expect(dump.sessions.map((entry) => entry.id)).toEqual(['ses_1', 'ses_2']);
      const [first, second] = dump.sessions;
      expect(first).toMatchObject({
        outcome: 'failed',
        displayStatus: 'waiting-permission',
        permissionCount: 1,
        formCount: 1,
        inboxCount: 1,
        messageCount: 3,
      });
      expect(second).toMatchObject({ parentID: 'ses_1', serverStatus: 'busy' });
      expect(first?.messages.map((message) => message.kind)).toEqual([
        'user',
        'assistant',
        'other',
      ]);
      expect(first?.messages[1]).toMatchObject({
        errorType: 'provider.auth',
        partCount: 4,
        parts: [
          { kind: 'text' },
          { kind: 'reasoning' },
          { kind: 'tool', tool: 'bash', callID: 'call_1', toolStatus: 'completed' },
          { kind: 'unknown', type: 'novel' },
        ],
      });
      expect(first?.inbox).toEqual([{ id: 'inbox_1', type: 'user', delivery: 'queue' }]);
      expect(dump.permissions).toEqual([
        { id: 'perm_1', sessionID: 'ses_1', action: 'bash', resourceCount: 2, saveCount: 1 },
      ]);
      expect(dump.forms).toEqual([{ id: 'form_1', sessionID: 'ses_1', fieldCount: 1 }]);
    });

    it('has only key paths of the allowlist, so a new field in the dump is a decision', () => {
      const found = new Set(paths(dumpStore(fullStore())));
      expect([...found].filter((path) => !ALLOWED_PATHS.includes(path))).toEqual([]);
      // The fixture reaches most of the allowlist: a path nobody can fill is a dead entry.
      const unreached = ALLOWED_PATHS.filter((path) => !found.has(path));
      expect(unreached).toEqual([
        '.sessionsOmitted',
        '.sessions[].retryAttempt',
        '.sessions[].messagesOmitted',
        '.sessions[].messages[].partsOmitted',
      ]);
    });

    it('writes only IDs and words: every string is made of ID characters', () => {
      for (const value of strings(dumpStore(fullStore()))) expect(value).toMatch(SAFE_STRING);
    });

    // The default for a field nobody thought of: out. The live objects of the store get a field
    // that holds content, as a new version of the store might add one.
    it('leaves out a field the store gets later', () => {
      const store = fullStore();
      const leak = 'secret plan /canary-new-field';
      const add = (target: unknown) => Object.assign(target as object, { added: leak, text: leak });
      for (const record of store.sessions()) add(record);
      for (const message of store.messages('ses_1')) {
        add(message);
        if (message.kind === 'assistant') for (const part of message.parts) add(part);
      }
      for (const item of store.inbox('ses_1')) add(item);
      for (const request of store.permissions()) add(request);
      for (const form of store.forms()) add(form);
      expect(dumpText(store)).not.toContain('canary');
      expect(dumpText(store)).toBe(dumpText(fullStore()));
    });

    it('is built field by field: the dump source copies no store object', async () => {
      const { readFileSync } = await import('node:fs');
      const source = readFileSync(new URL('../../src/dev/storeDump.ts', import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      for (const copy of [/structuredClone/, /Object\.assign/, /\braw\b/, /\.text\b/, /\.\.\./]) {
        expect(source).not.toMatch(copy);
      }
    });
  });

  describe('0, 1, n, very large', () => {
    const snapshot = (store: SessionStore, sessions: Json[], messages?: Map<string, Json[]>) =>
      store.applySnapshot({
        sessions,
        active: {},
        permissions: [],
        forms: [],
        messages: messages ?? new Map(),
        inbox: new Map(),
      });

    it('0: an empty store', () => {
      const dump = dumpStore(new SessionStore(log));
      expect(dump).toEqual({
        source: 'oc-dev-store-dump',
        schema: 1,
        counts: { sessions: 0, permissions: 0, forms: 0 },
        sessions: [],
        permissions: [],
        forms: [],
      });
    });

    it('1: one session without messages', () => {
      const store = new SessionStore(log);
      snapshot(store, [session('ses_1')]);
      const dump = dumpStore(store);
      expect(dump.sessions).toHaveLength(1);
      expect(dump.sessions[0]).toMatchObject({
        id: 'ses_1',
        messageCount: 0,
        messages: [],
        open: false,
        displayStatus: 'idle',
      });
    });

    it('30: 30 sessions, all listed', () => {
      const store = new SessionStore(log);
      snapshot(
        store,
        Array.from({ length: 30 }, (_, index) => session(`ses_${String(index)}`)),
      );
      const dump = dumpStore(store);
      expect(dump.sessions).toHaveLength(30);
      expect(dump.sessionsOmitted).toBeUndefined();
    });

    it('very large: more sessions than the limit, the rest counted', () => {
      const store = new SessionStore(log);
      snapshot(
        store,
        Array.from({ length: 600 }, (_, index) => session(`ses_${String(index)}`)),
      );
      const dump = dumpStore(store);
      expect(dump.sessions).toHaveLength(LIMITS.sessions);
      expect(dump.sessionsOmitted).toBe(100);
      expect(dump.counts.sessions).toBe(600);
    });

    it('very large: 1000 messages, the newest 200 listed, all counted', () => {
      const store = new SessionStore(log);
      const history = Array.from({ length: 1000 }, (_, index) =>
        user(`msg_${String(index).padStart(4, '0')}`, index),
      ).reverse();
      snapshot(store, [session('ses_1')], new Map([['ses_1', history]]));
      const [entry] = dumpStore(store).sessions;
      expect(entry?.messageCount).toBe(1000);
      expect(entry?.messages).toHaveLength(LIMITS.messages);
      expect(entry?.messagesOmitted).toBe(800);
      expect(entry?.messages.at(-1)?.id).toBe('msg_0999');
      expect(entry?.messages[0]?.id).toBe('msg_0800');
    });

    it('very large: a message of 120 parts lists 50, all counted', () => {
      const store = new SessionStore(log);
      const parts = Array.from({ length: 120 }, (_, index) => tool(`call_${String(index)}`));
      snapshot(
        store,
        [session('ses_1')],
        new Map([
          ['ses_1', [{ id: 'msg_1', type: 'assistant', time: { created: 1 }, content: parts }]],
        ]),
      );
      const message = dumpStore(store).sessions[0]?.messages[0];
      expect(message?.partCount).toBe(120);
      expect(message?.parts).toHaveLength(LIMITS.parts);
      expect(message?.partsOmitted).toBe(70);
    });

    it('very long IDs are cut, with their length', () => {
      const store = new SessionStore(log);
      const long = `ses_${'a'.repeat(100_000)}`;
      snapshot(store, [session(long)]);
      const text = dumpText(store);
      expect(text.length).toBeLessThan(2000);
      expect(text).toContain('(100004 characters)');
      expect(safeId(long)).toBe(`${long.slice(0, MAX_ID_LENGTH)}...(100004 characters)`);
    });

    it('deeply nested children: a chain of 5000 sessions is flat, no recursion', () => {
      const store = new SessionStore(log);
      snapshot(
        store,
        Array.from({ length: 5000 }, (_, index) =>
          session(
            `ses_${String(index)}`,
            index === 0 ? {} : { parentID: `ses_${String(index - 1)}` },
          ),
        ),
      );
      const dump = dumpStore(store);
      expect(dump.counts.sessions).toBe(5000);
      expect(dump.sessions[499]?.parentID).toBe('ses_498');
    });

    it('an ID that is no ID (a path, a sentence) is written as ?', () => {
      const store = new SessionStore(log);
      snapshot(store, [session('/home/me/secret plan')]);
      expect(dumpStore(store).sessions[0]?.id).toBe('?');
    });
  });
});

describe('safeId', () => {
  it.each([
    ['ses_01JABC', 'ses_01JABC'],
    ['provider.invalid-request', 'provider.invalid-request'],
    ['', '?'],
    ['two words', '?'],
    ['a/b', '?'],
    ['a"b', '?'],
    ['line\nbreak', '?'],
    ['ä', '?'],
  ])('%j gives %j', (value, expected) => {
    expect(safeId(value)).toBe(expected);
  });

  it.each([undefined, null, 7, {}, [], true])('%j gives ? (no string)', (value) => {
    expect(safeId(value)).toBe('?');
  });
});
