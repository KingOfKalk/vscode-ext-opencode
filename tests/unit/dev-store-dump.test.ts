// SPEC-DIST-06, SPEC-PLAT-04: the dev command "Dump Store" writes IDs, statuses, counts and types,
// never user content. A canary stands in for every kind of content; none may reach the dump, and a
// field the store gets later stays out until the dump names it.
//
// A canary that `safeId` would reject (a space, a slash) proves little: it never gets through, whatever
// the routing. So every kind of content is also tried as a canary that is shaped like an ID (a word,
// an API key, 40 hex characters, base64url), which `safeId` lets through: only the dump leaving the
// field out keeps it out. And a mutation test proves that: it writes a leak into the dump source
// (`title: safeId(session.title)`, ...) and the canary check must catch each one.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runInThisContext } from 'node:vm';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import type { Json } from '../../src/api/json';
import { dumpStore, LIMITS, type StoreDump } from '../../src/dev/storeDump';
import { MAX_ID_LENGTH, safeId } from '../../src/dev/safe';
import { SessionStore } from '../../src/store/store';

const log = { debug: () => undefined, warn: () => undefined };

/** Every kind of content a store holds, each with a canary of its own. */
const KINDS = [
  'prompt',
  'session title',
  'directory',
  'agent',
  'model ID',
  'session metadata',
  'assistant text',
  'reasoning',
  'tool input',
  'tool output',
  'tool error message',
  'tool metadata',
  'unknown part',
  'assistant error message',
  'other message',
  'queued prompt',
  'permission target',
  'permission save pattern',
  'permission message',
  'form title',
  'form field',
  'form answer',
  'form metadata',
  'form default',
  'form option',
  'question text',
  'question answer',
  'file path',
] as const;

type Kind = (typeof KINDS)[number];
type Canaries = Record<Kind, string>;

const words = (kind: string) =>
  kind.split(' ').map((word) => word[0]?.toUpperCase() + word.slice(1));

/** How a canary is written: the first has a space and a slash, the others pass `safeId`. */
const STYLES: Record<string, (kind: string) => string> = {
  'text with a space and a slash': (kind) => `secret plan /canary-${kind.replaceAll(' ', '-')}`,
  'ID-shaped word': (kind) => `canary${words(kind).join('')}X1`,
  'API-key-shaped': (kind) => `sk-canary_${kind.replaceAll(' ', '_')}_0123456789abcdef`,
  '40 hex characters': (kind) => `c4a${createHash('sha1').update(kind).digest('hex').slice(0, 37)}`,
  base64url: (kind) => Buffer.from(`canary ${kind}`).toString('base64url'),
};

const canaries = (style: string): Canaries =>
  Object.fromEntries(KINDS.map((kind) => [kind, STYLES[style]?.(kind) ?? ''])) as Canaries;

const PLAIN = canaries('text with a space and a slash');

function session(id: string, c: Canaries, extra: Json = {}): Json {
  return {
    id,
    title: c['session title'],
    location: { directory: c.directory },
    agent: c.agent,
    model: { id: c['model ID'], providerID: 'mock' },
    metadata: { note: c['session metadata'] },
    time: { created: 1, updated: 2 },
    ...extra,
  };
}

const user = (id: string, created: number, c: Canaries): Json => ({
  id,
  type: 'user',
  text: c.prompt,
  time: { created },
});

function tool(id: string, c: Canaries, name = 'bash'): Json {
  return {
    type: 'tool',
    id,
    name,
    state: {
      status: 'completed',
      input: { command: c['tool input'] },
      content: [{ type: 'text', text: c['tool output'] }],
      error: { type: 'tool.failed', message: c['tool error message'] },
      metadata: { note: c['tool metadata'] },
    },
  };
}

/** A `question` call with its questions, choices and the answers (SPEC-PERM-05). */
function question(id: string, c: Canaries): Json {
  return {
    type: 'tool',
    id,
    name: 'question',
    state: {
      status: 'completed',
      input: {
        questions: [
          {
            question: c['question text'],
            header: c['question text'],
            options: [{ label: c['form option'], description: c['form option'] }],
          },
        ],
      },
      content: [{ type: 'text', text: `User has answered: ${c['question answer']}` }],
      metadata: { answers: [[c['question answer']]] },
    },
  };
}

/** A store full of content: every field that can hold user content holds a canary. */
function fullStore(c: Canaries): SessionStore {
  const store = new SessionStore(log);
  store.applySnapshot({
    sessions: [
      session('ses_1', c, { outcome: 'failed' }),
      session('ses_2', c, { parentID: 'ses_1' }),
    ],
    active: { ses_2: { type: 'running' } },
    permissions: [
      {
        id: 'perm_1',
        sessionID: 'ses_1',
        action: 'bash',
        resources: [c['permission target'], '/etc/passwd'],
        save: [c['permission save pattern']],
        message: c['permission message'],
        source: { messageID: 'msg_2', id: 'call_1' },
      },
    ],
    forms: [
      {
        id: 'form_1',
        sessionID: 'ses_1',
        title: c['form title'],
        fields: [
          {
            key: 'q0',
            type: 'string',
            label: c['form field'],
            default: c['form default'],
            options: [{ value: c['form option'], label: c['form option'] }],
            answer: c['form answer'],
          },
        ],
        metadata: { note: c['form metadata'] },
      },
    ],
    messages: new Map<string, Json[]>([
      [
        'ses_1',
        [
          {
            id: 'msg_3',
            type: 'other-kind',
            raw: c['other message'],
            time: { created: 3 },
            note: c['other message'],
          },
          {
            id: 'msg_2',
            type: 'assistant',
            time: { created: 2, completed: 3 },
            error: { type: 'provider.auth', message: c['assistant error message'] },
            content: [
              { type: 'text', text: c['assistant text'] },
              { type: 'reasoning', text: c.reasoning },
              tool('call_1', c),
              question('call_q', c),
              { type: 'novel', payload: c['unknown part'] },
            ],
          },
          user('msg_1', 1, c),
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
            payload: { text: c['queued prompt'] },
          },
        ],
      ],
    ]),
  });
  // The files of a step come with `session.step.ended` only; the live message gets them here.
  for (const message of store.messages('ses_1')) {
    if (message.kind === 'assistant') message.files = [c['file path']];
  }
  return store;
}

/** The kinds whose canary is in `text`. */
const leaked = (text: string, c: Canaries): Kind[] =>
  KINDS.filter((kind) => text.includes(c[kind]));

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

/** What a string of a dump looks like: an ID or a word, or `?(<n> characters)` for a long one. */
const SAFE_STRING = /^(\?\(\d+ characters\)|[A-Za-z0-9_.:?-]+)$/;

const dumpText = (store: SessionStore) => JSON.stringify(dumpStore(store), undefined, 2);

describe('Dump Store (SPEC-DIST-06)', () => {
  describe.each(Object.keys(STYLES))('redaction (SPEC-PLAT-04) with a canary: %s', (style) => {
    const c = canaries(style);
    const text = dumpText(fullStore(c));

    it('has a canary for every kind of content in the store, all in the store', () => {
      // The fixture works: the store keeps the content, so a leak would show.
      const store = fullStore(c);
      const held = JSON.stringify([
        store.sessions(),
        store.messages('ses_1'),
        store.inbox('ses_1'),
        store.permissions(),
        store.forms(),
      ]);
      for (const kind of KINDS) expect(held, kind).toContain(JSON.stringify(c[kind]).slice(1, -1));
      // Whether it passes safeId is what the style is about.
      for (const kind of KINDS) {
        expect(safeId(c[kind]) === c[kind], kind).toBe(style !== 'text with a space and a slash');
      }
    });

    it.each(KINDS)('does not contain the %s', (kind) => {
      expect(text).not.toContain(c[kind]);
    });

    it('contains no canary at all', () => {
      expect(leaked(text, c)).toEqual([]);
    });
  });

  describe('redaction (SPEC-PLAT-04)', () => {
    const text = dumpText(fullStore(PLAIN));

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
        partCount: 5,
        parts: [
          { kind: 'text' },
          { kind: 'reasoning' },
          { kind: 'tool', tool: 'bash', callID: 'call_1', toolStatus: 'completed' },
          { kind: 'tool', tool: 'question', callID: 'call_q', toolStatus: 'completed' },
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
      const found = new Set(paths(dumpStore(fullStore(PLAIN))));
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
      for (const value of strings(dumpStore(fullStore(PLAIN)))) expect(value).toMatch(SAFE_STRING);
    });

    // The default for a field nobody thought of: out. The live objects of the store get a field
    // that holds content, as a new version of the store might add one; the content passes safeId.
    it('leaves out a field the store gets later', () => {
      const store = fullStore(PLAIN);
      const leak = 'canaryNewFieldX1';
      const add = (target: unknown) => Object.assign(target as object, { added: leak, text: leak });
      for (const record of store.sessions()) add(record);
      for (const message of store.messages('ses_1')) {
        add(message);
        if (message.kind === 'assistant') for (const part of message.parts) add(part);
      }
      for (const item of store.inbox('ses_1')) add(item);
      for (const request of store.permissions()) add(request);
      for (const form of store.forms()) add(form);
      expect(dumpText(store)).not.toContain(leak);
      expect(dumpText(store)).toBe(dumpText(fullStore(PLAIN)));
    });

    it('is built field by field: the dump source copies no store object', () => {
      const source = readFileSync(new URL('../../src/dev/storeDump.ts', import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      for (const copy of [/structuredClone/, /Object\.assign/, /\braw\b/, /\.text\b/, /\.\.\./]) {
        expect(source).not.toMatch(copy);
      }
    });
  });

  // The negative check: the canary tests above must fail if the dump leaks a content field through
  // safeId. The dump source is changed here, in memory, to do just that, and every such change must
  // be seen. (A canary with a space would not see any of them: safeId drops it anyway.)
  describe('the canary tests see a leak (mutation check)', () => {
    const SOURCE = new URL('../../src/dev/storeDump.ts', import.meta.url);
    const path = SOURCE.pathname;

    /** The dump function of the source with one change, built and run in memory. */
    async function mutant(anchor: string, change: string): Promise<typeof dumpStore> {
      const original = readFileSync(SOURCE, 'utf8');
      expect(original, anchor).toContain(anchor);
      const result = await build({
        stdin: {
          contents: original.replace(anchor, change),
          resolveDir: dirname(path),
          loader: 'ts',
          sourcefile: path,
        },
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'node',
        logLevel: 'silent',
      });
      const module = { exports: {} as { dumpStore: typeof dumpStore } };
      (
        runInThisContext(
          `(function (module, exports) {${result.outputFiles[0]?.text ?? ''}\n})`,
        ) as (m: object, e: object) => void
      )(module, module.exports);
      return module.exports.dumpStore;
    }

    const MUTANTS: [string, string, string, Kind][] = [
      [
        'session title',
        'archived: session.archived,',
        'archived: session.archived, title: safeId(session.title),',
        'session title',
      ],
      [
        'directory',
        'archived: session.archived,',
        'archived: session.archived, directory: safeId(session.directory),',
        'directory',
      ],
      [
        'agent',
        'archived: session.archived,',
        'archived: session.archived, agent: safeId(session.agent),',
        'agent',
      ],
      [
        'prompt',
        "return { id: safeId(message.id), kind: 'user' };",
        "return { id: safeId(message.id), kind: 'user', text: safeId(message.text) };",
        'prompt',
      ],
      [
        'tool error message',
        'callID: safeId(part.id),',
        'callID: safeId(part.id), error: safeId(part.error?.message),',
        'tool error message',
      ],
      [
        'assistant error message',
        'if (message.error) dump.errorType = safeId(message.error.type);',
        'if (message.error) dump.errorType = safeId(message.error.message);',
        'assistant error message',
      ],
      [
        'permission message',
        'action: safeId(request.action),',
        'action: safeId(request.action), message: safeId(request.message),',
        'permission message',
      ],
      [
        'permission target',
        'action: safeId(request.action),',
        'action: safeId(request.action), target: safeId(request.resources[0]),',
        'permission target',
      ],
      [
        'form title',
        'fieldCount: count(form.fields.length),',
        'fieldCount: count(form.fields.length), title: safeId(form.title),',
        'form title',
      ],
      [
        'queued prompt',
        'delivery: oneOf(item.delivery, DELIVERIES),',
        'delivery: oneOf(item.delivery, DELIVERIES), text: safeId(item.text),',
        'queued prompt',
      ],
      [
        'file path',
        'partCount: count(message.parts.length),',
        'partCount: count(message.parts.length), file: safeId(message.files?.[0]),',
        'file path',
      ],
    ];

    it('the unchanged source passes, with every ID-shaped canary', () => {
      for (const style of Object.keys(STYLES)) {
        const c = canaries(style);
        expect(leaked(dumpText(fullStore(c)), c), style).toEqual([]);
      }
    });

    it.each(MUTANTS)('catches a dump that writes the %s', async (_name, anchor, change, kind) => {
      const leakyDump = await mutant(anchor, change);
      for (const style of Object.keys(STYLES).filter(
        (name) => name !== 'text with a space and a slash',
      )) {
        const c = canaries(style);
        const out = JSON.stringify(leakyDump(fullStore(c)));
        expect(leaked(out, c), style).toContain(kind);
      }
    });

    it('would not see it with a canary that has a space: that is why the others exist', async () => {
      const leakyDump = await mutant(MUTANTS[0]?.[1] ?? '', MUTANTS[0]?.[2] ?? '');
      expect(leaked(JSON.stringify(leakyDump(fullStore(PLAIN))), PLAIN)).toEqual([]);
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
      snapshot(store, [session('ses_1', PLAIN)]);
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
        Array.from({ length: 30 }, (_, index) => session(`ses_${String(index)}`, PLAIN)),
      );
      const dump = dumpStore(store);
      expect(dump.sessions).toHaveLength(30);
      expect(dump.sessionsOmitted).toBeUndefined();
    });

    it('very large: more sessions than the limit, the rest counted', () => {
      const store = new SessionStore(log);
      snapshot(
        store,
        Array.from({ length: 600 }, (_, index) => session(`ses_${String(index)}`, PLAIN)),
      );
      const dump = dumpStore(store);
      expect(dump.sessions).toHaveLength(LIMITS.sessions);
      expect(dump.sessionsOmitted).toBe(100);
      expect(dump.counts.sessions).toBe(600);
    });

    it('very large: 1000 messages, the newest 200 listed, all counted', () => {
      const store = new SessionStore(log);
      const history = Array.from({ length: 1000 }, (_, index) =>
        user(`msg_${String(index).padStart(4, '0')}`, index, PLAIN),
      ).reverse();
      snapshot(store, [session('ses_1', PLAIN)], new Map([['ses_1', history]]));
      const [entry] = dumpStore(store).sessions;
      expect(entry?.messageCount).toBe(1000);
      expect(entry?.messages).toHaveLength(LIMITS.messages);
      expect(entry?.messagesOmitted).toBe(800);
      expect(entry?.messages.at(-1)?.id).toBe('msg_0999');
      expect(entry?.messages[0]?.id).toBe('msg_0800');
    });

    it('very large: a message of 120 parts lists 50, all counted', () => {
      const store = new SessionStore(log);
      const parts = Array.from({ length: 120 }, (_, index) => tool(`call_${String(index)}`, PLAIN));
      snapshot(
        store,
        [session('ses_1', PLAIN)],
        new Map([
          ['ses_1', [{ id: 'msg_1', type: 'assistant', time: { created: 1 }, content: parts }]],
        ]),
      );
      const message = dumpStore(store).sessions[0]?.messages[0];
      expect(message?.partCount).toBe(120);
      expect(message?.parts).toHaveLength(LIMITS.parts);
      expect(message?.partsOmitted).toBe(70);
    });

    // 100 sessions of 60 messages of 60 parts: 6000 messages and 360000 parts in the store.
    it('very large: the whole dump has a budget of messages and parts, and counts the rest', () => {
      const store = new SessionStore(log);
      const sessions = Array.from({ length: 100 }, (_, index) => `ses_${String(index)}`);
      const messages = new Map(
        sessions.map((id) => [
          id,
          Array.from({ length: 60 }, (_, index) => ({
            id: `${id}_msg_${String(index)}`,
            type: 'assistant',
            time: { created: index, completed: index },
            content: Array.from({ length: 60 }, (_, part) => tool(`call_${String(part)}`, PLAIN)),
          })).reverse(),
        ]),
      );
      snapshot(
        store,
        sessions.map((id) => session(id, PLAIN)),
        messages,
      );
      const text = dumpText(store);
      const dump = JSON.parse(text) as StoreDump;
      const listed = dump.sessions.flatMap((entry) => entry.messages);
      expect(listed).toHaveLength(LIMITS.totalMessages);
      const parts = listed.reduce((sum, message) => sum + (message.parts?.length ?? 0), 0);
      expect(parts).toBeLessThanOrEqual(LIMITS.totalParts);
      expect(parts).toBeGreaterThan(LIMITS.totalParts - LIMITS.parts);
      // What is left out is counted: per session and per message.
      for (const entry of dump.sessions) {
        expect(entry.messageCount).toBe(60);
        expect(entry.messages.length + (entry.messagesOmitted ?? 0)).toBe(60);
      }
      for (const message of listed) {
        expect(message.partCount).toBe(60);
        expect((message.parts?.length ?? 0) + (message.partsOmitted ?? 0)).toBe(60);
      }
      // The sessions after the budget is spent are still there, with their counts and no messages.
      expect(dump.sessions).toHaveLength(100);
      expect(dump.sessions.at(-1)?.messages).toEqual([]);
      expect(dump.sessions.at(-1)?.messagesOmitted).toBe(60);
      // The dump stays small, as text a few MB at most.
      expect(text.length).toBeLessThan(4_000_000);
    });

    it('very large: a store at every limit at once still dumps in bounded size', () => {
      const store = new SessionStore(log);
      const sessions = Array.from({ length: 500 }, (_, index) => `ses_${String(index)}`);
      const messages = new Map(
        sessions.map((id) => [
          id,
          Array.from({ length: 30 }, (_, index) => ({
            id: `${id}_msg_${String(index)}`,
            type: 'assistant',
            time: { created: index, completed: index },
            content: Array.from({ length: 5 }, (_, part) => tool(`call_${String(part)}`, PLAIN)),
          })).reverse(),
        ]),
      );
      snapshot(
        store,
        sessions.map((id) => session(id, PLAIN)),
        messages,
      );
      const text = dumpText(store);
      expect(text.length).toBeLessThan(4_000_000);
      const dump = JSON.parse(text) as StoreDump;
      expect(dump.sessions.flatMap((entry) => entry.messages)).toHaveLength(LIMITS.totalMessages);
    });

    it('very long IDs and token-shaped strings are dropped, only their length is written', () => {
      const store = new SessionStore(log);
      const long = 'ses_' + 'a'.repeat(100_000);
      snapshot(store, [session(long, PLAIN)]);
      const text = dumpText(store);
      expect(text.length).toBeLessThan(2000);
      expect(text).toContain('"?(100004 characters)"');
      expect(text).not.toContain('ses_aaaa');
      expect(safeId(long)).toBe('?(100004 characters)');
    });

    it('deeply nested children: a chain of 5000 sessions is flat, no recursion', () => {
      const store = new SessionStore(log);
      snapshot(
        store,
        Array.from({ length: 5000 }, (_, index) =>
          session(
            `ses_${String(index)}`,
            PLAIN,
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
      snapshot(store, [session('/home/me/secret plan', PLAIN)]);
      expect(dumpStore(store).sessions[0]?.id).toBe('?');
    });
  });
});

describe('safeId', () => {
  it.each([
    ['ses_01JABC', 'ses_01JABC'],
    ['provider.invalid-request', 'provider.invalid-request'],
    ['a'.repeat(MAX_ID_LENGTH), 'a'.repeat(MAX_ID_LENGTH)],
    ['', '?'],
    ['two words', '?'],
    ['a/b', '?'],
    ['a"b', '?'],
    ['line\nbreak', '?'],
    ['ä', '?'],
  ])('%j gives %j', (value, expected) => {
    expect(safeId(value)).toBe(expected);
  });

  // A long string of ID characters is more a token than an ID: no prefix of it is written.
  it.each([
    ['a'.repeat(MAX_ID_LENGTH + 1), `?(${String(MAX_ID_LENGTH + 1)} characters)`],
    ['sk-' + 'A1b2C3d4'.repeat(10), '?(83 characters)'],
    [createHash('sha256').update('x').digest('hex') + 'ff', '?(66 characters)'],
    [Buffer.from('secret plan '.repeat(10)).toString('base64url'), '?(160 characters)'],
  ])('drops %j over the limit, with its length only: %j', (value, expected) => {
    expect(safeId(value)).toBe(expected);
    expect(safeId(value)).not.toContain(value.slice(0, 8));
  });

  it.each([undefined, null, 7, {}, [], true])('%j gives ? (no string)', (value) => {
    expect(safeId(value)).toBe('?');
  });
});
