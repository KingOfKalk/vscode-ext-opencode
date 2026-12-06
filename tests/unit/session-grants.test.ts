// SPEC-PERM-02 "Allow for this session", SPEC-PERM-03 rule 1, FR-PERM-01.2 (#86): the grants this
// VS Code made (kept in the workspace state, read back as untrusted: validated and capped), the
// broker's `allowForSession`, and the automatic `once` replies of the requests a grant covers, with
// a real session store, the real broker, modes, grants and responder, and a fake client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionReplyBody, UpdateSessionBody } from '../../src/api/client';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { SignalDetector } from '../../src/notify/signals';
import { PermissionBroker } from '../../src/permissions/broker';
import {
  cardGrantPatterns,
  grantPatternsOf,
  isWholeShellCommand,
  MAX_ENTRIES_READ,
  MAX_GRANT_CHARACTERS,
  MAX_GRANT_PATTERNS,
  MAX_GRANT_SESSIONS,
  MAX_GRANTS,
  MAX_STORED_CHARACTERS,
  parseGrants,
  SessionGrants,
} from '../../src/permissions/grants';
import { ApprovalModes, approvalOf, MetadataWriter, MODES_KEY } from '../../src/permissions/modes';
import { UnattendedResponder } from '../../src/permissions/unattended';
import { MAX_PATTERN_LENGTH } from '../../src/permissions/wildcard';
import { parsePermission, type PermissionRequest } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

/** Lets queued microtasks and promise chains run. */
const flush = async (times = 5) => {
  for (let index = 0; index < times; index++)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

const grant = (sessionID: string, action: string, patterns: unknown[]): Json => ({
  sessionID,
  action,
  patterns,
});

const parsed = (raw: Json): PermissionRequest => {
  const result = parsePermission(raw);
  if (!result) throw new Error('not a request');
  return result;
};

const shellRequest = (id: string, resources: string[], save: string[], sessionID = 'ses_a') =>
  parsed({ id, sessionID, action: 'shell', resources, save });

describe('grants in the workspace state: validated and capped (untrusted input)', () => {
  it('0, 1 and n grants; one per session and action, patterns merged, each once, oldest session first', () => {
    expect(parseGrants(undefined)).toEqual([]);
    expect(parseGrants({})).toEqual([]);
    expect(parseGrants([])).toEqual([]);
    expect(parseGrants([grant('ses_a', 'shell', ['npm test *'])])).toEqual([
      { sessionID: 'ses_a', action: 'shell', patterns: ['npm test *'] },
    ]);
    expect(
      parseGrants([
        grant('ses_a', 'shell', ['npm test *', 'npm test *']),
        grant('ses_b', 'read', ['*']),
        grant('ses_a', 'shell', ['ls *', 'npm test *']),
      ]),
    ).toEqual([
      { sessionID: 'ses_a', action: 'shell', patterns: ['npm test *', 'ls *'] },
      { sessionID: 'ses_b', action: 'read', patterns: ['*'] },
    ]);
  });

  it('ignores malformed entries one by one, keeps the valid ones', () => {
    const valid = grant('ses_a', 'shell', ['npm test *']);
    const bad: unknown[] = [
      null,
      'shell *',
      42,
      [],
      { sessionID: 'ses_a', action: 'shell' },
      { sessionID: 'ses_a', patterns: ['*'] },
      { action: 'shell', patterns: ['*'] },
      { ...(grant('ses_a', 'shell', ['*']) as object), extra: true },
      grant('ses_a', 'shell', []),
      grant('ses_a', 'shell', '*' as never),
      grant('ses_a', 'shell', [42]),
      grant('ses_a', 'shell', ['']),
      grant('ses_a', 'shell', ['ok *', null]),
      grant('ses_a', 'shell', ['npm test *\nrm -rf ~']),
      grant('ses_a', 'shell', ['npm \u202etest *']),
      grant('ses_a', 'shell', ['x'.repeat(MAX_PATTERN_LENGTH + 1)]),
      grant('ses_a', '', ['*']),
      grant('ses_a', 'she ll', ['*']),
      grant('ses_a', 'x'.repeat(65), ['*']),
      grant('ses_a', 42 as never, ['*']),
      grant(42 as never, 'shell', ['*']),
      grant('', 'shell', ['*']),
      grant('../ses', 'shell', ['*']),
      grant(
        'ses_a',
        'shell',
        Array.from({ length: MAX_GRANT_PATTERNS + 1 }, (_, i) => `c${String(i)}`),
      ),
    ];
    for (const entry of bad) {
      expect(parseGrants([entry]), JSON.stringify(entry)?.slice(0, 80)).toEqual([]);
    }
    expect(parseGrants([...bad, valid])).toEqual([
      { sessionID: 'ses_a', action: 'shell', patterns: ['npm test *'] },
    ]);
  });

  it('caps: actions, patterns and characters per session (cap + 1 ignored whole), sessions and characters in all (the oldest go), the first 1000 entries', () => {
    const actions = Array.from({ length: MAX_GRANTS + 1 }, (_, i) =>
      grant('ses_a', `tool${String(i)}`, ['*']),
    );
    const read = parseGrants(actions);
    expect(read).toHaveLength(MAX_GRANTS);
    expect(read.at(-1)?.action).toBe(`tool${String(MAX_GRANTS - 1)}`);
    const half = (from: number) =>
      Array.from({ length: MAX_GRANT_PATTERNS / 2 }, (_, i) => `c${String(from + i)} *`);
    const full = parseGrants([
      grant('ses_a', 'shell', half(0)),
      grant('ses_a', 'shell', half(100)),
      grant('ses_a', 'shell', ['one more *', 'c0 *']),
    ]);
    expect(full[0]?.patterns).toHaveLength(MAX_GRANT_PATTERNS);
    expect(full[0]?.patterns).not.toContain('one more *');
    // Characters of one session: 17 patterns of 4000 are more than 64 Ki.
    const long = (i: number) =>
      `${String(i).padStart(3, '0')}${'x'.repeat(MAX_PATTERN_LENGTH - 3)}`;
    const big = Array.from({ length: 17 }, (_, i) => grant('ses_a', `t${String(i)}`, [long(i)]));
    expect(parseGrants(big)).toHaveLength(Math.floor(MAX_GRANT_CHARACTERS / MAX_PATTERN_LENGTH));
    // Sessions: the 51st makes the oldest go.
    const sessions = Array.from({ length: MAX_GRANT_SESSIONS + 1 }, (_, i) =>
      grant(`ses_${String(i)}`, 'shell', ['ls *']),
    );
    const kept = parseGrants(sessions).map((each) => each.sessionID);
    expect(kept).toHaveLength(MAX_GRANT_SESSIONS);
    expect(kept[0]).toBe('ses_1');
    // Characters of all sessions: 5 sessions of 64 Ki are more than 256 Ki.
    const heavy = Array.from({ length: 5 }, (_, s) =>
      Array.from({ length: 16 }, (_, i) => grant(`ses_${String(s)}`, `t${String(i)}`, [long(i)])),
    ).flat();
    const stored = parseGrants(heavy);
    const characters = stored.reduce(
      (sum, each) => sum + each.patterns.reduce((all, p) => all + p.length, 0),
      0,
    );
    expect(characters).toBeLessThanOrEqual(MAX_STORED_CHARACTERS);
    expect(stored[0]?.sessionID).toBe('ses_1');
    // Very large: an entry past the first 1000 is not read at all.
    const filler = Array.from({ length: MAX_ENTRIES_READ }, () => null);
    expect(parseGrants([...filler, grant('ses_a', 'shell', ['*'])])).toEqual([]);
  });

  it('grantPatternsOf: `save`, else the resources without wildcards; nothing for none, too many, bad ones, broad shell patterns or `external_directory`', () => {
    expect(grantPatternsOf(shellRequest('a', ['npm test'], ['npm test *']))).toEqual([
      'npm test *',
    ]);
    expect(grantPatternsOf(shellRequest('a', ['echo hi', 'ls'], ['echo *', 'ls *']))).toEqual([
      'echo *',
      'ls *',
    ]);
    expect(grantPatternsOf(shellRequest('a', ['curl x'], []))).toEqual(['curl x']);
    expect(grantPatternsOf(shellRequest('a', ['ls *.ts'], []))).toBeUndefined();
    expect(grantPatternsOf(shellRequest('a', ['ls ?'], []))).toBeUndefined();
    expect(grantPatternsOf(shellRequest('a', [], []))).toBeUndefined();
    expect(grantPatternsOf(shellRequest('a', ['x'], ['x\n*']))).toBeUndefined();
    // Shell: an exact command, or literal words and a trailing ` *`; nothing broader.
    for (const broad of [
      '*',
      '* *',
      '"*" *',
      '*"" *',
      'git "*" *',
      "git '*' *",
      'git \\* *',
      'git *x',
      'git * *',
      'g?t *',
      'npm  test *',
    ]) {
      expect(grantPatternsOf(shellRequest('a', ['x'], [broad])), broad).toBeUndefined();
    }
    expect(grantPatternsOf(shellRequest('a', ['x'], ['git status --short']))).toEqual([
      'git status --short',
    ]);
    // Other actions keep `*`, with the warning.
    expect(
      grantPatternsOf(
        parsed({ id: 'r', sessionID: 's', action: 'read', resources: ['a'], save: ['*'] }),
      ),
    ).toEqual(['*']);
    expect(
      grantPatternsOf(
        parsed({
          id: 'e',
          sessionID: 's',
          action: 'external_directory',
          resources: ['/tmp/*'],
          save: ['/tmp/*'],
        }),
      ),
    ).toBeUndefined();
    const many = (n: number) => Array.from({ length: n }, (_, i) => `c${String(i)} *`);
    expect(grantPatternsOf(shellRequest('a', ['x'], many(MAX_GRANT_PATTERNS)))).toHaveLength(200);
    expect(grantPatternsOf(shellRequest('a', ['x'], many(MAX_GRANT_PATTERNS + 1)))).toBeUndefined();
    expect(grantPatternsOf(shellRequest('a', ['x'], many(1000)))).toBeUndefined();
    expect(
      grantPatternsOf(parsed({ id: 'a', sessionID: 's', action: 'bad action', resources: ['x'] })),
    ).toBeUndefined();
    const a = shellRequest('a', ['echo hi'], ['echo *']);
    const b = shellRequest('b', ['echo ho', 'ls'], ['echo *', 'ls *']);
    expect(cardGrantPatterns([a, b])).toEqual(['echo *', 'ls *']);
    expect(cardGrantPatterns([a, shellRequest('c', ['ls *.ts'], [])])).toBeUndefined();
    expect(cardGrantPatterns([])).toBeUndefined();
    expect(
      cardGrantPatterns([
        shellRequest('d', ['x'], many(150)),
        shellRequest(
          'e',
          ['y'],
          many(151).map((p) => `z${p}`),
        ),
      ]),
    ).toBeUndefined();
  });
});

/** A reply the fake client got, and how to end it. */
interface Sent {
  sessionID: string;
  requestID: string;
  body: PermissionReplyBody;
  resolve: () => void;
  reject: (error: unknown) => void;
}

describe('Allow for this session: the broker, the grants and the automatic replies', () => {
  let store: SessionStore;
  let broker: PermissionBroker;
  let modes: ApprovalModes;
  let grants: SessionGrants;
  let responder: UnattendedResponder;
  let sent: Sent[];
  let lines: string[];
  let connected: boolean;
  /** The fake OpenCode answers each reply at once and sends its `permission.replied`. */
  let auto: boolean;
  let held: (request: PermissionRequest) => boolean;
  /** The workspace state of the grants. */
  let saved: unknown;
  let saves: number;
  const metadata = new Map<string, Json>();
  const patches: { id: string; metadata: Json }[] = [];
  let call = 0;

  const session = (id: string, extra: Record<string, unknown> = {}): Json => ({
    id,
    time: { created: 1, updated: 1 },
    ...extra,
  });
  /** The tool call of a request: a shell call with its command, unless `input` says otherwise. */
  const toolCall = (
    sessionID: string,
    messageID: string,
    id: string,
    input: Json | undefined,
    name = 'shell',
  ) => {
    const base = { sessionID, assistantMessageID: messageID };
    store.applyEvent(ev('session.step.started', { ...base, started: 5 }));
    store.applyEvent(ev('session.tool.input.started', { ...base, id, name }));
    if (input !== undefined) store.applyEvent(ev('session.tool.called', { ...base, id, input }));
  };
  const ask = (
    id: string,
    data: {
      resources?: string[];
      save?: string[];
      action?: string;
      sessionID?: string;
      step?: string;
      /** The input of the tool call: `{command}` of the first resource by default; `null`: none. */
      input?: Json | null;
      /** The name of the tool call: `shell` by default. */
      tool?: string;
    } = {},
  ) => {
    call++;
    const sessionID = data.sessionID ?? 'ses_a';
    const resources = data.resources ?? ['npm test'];
    const messageID = data.step ?? `msg_${String(call)}`;
    const input = data.input === null ? undefined : (data.input ?? { command: resources[0] ?? '' });
    toolCall(sessionID, messageID, `call_${id}`, input, data.tool);
    store.applyEvent(
      ev('permission.asked', {
        id,
        sessionID,
        action: data.action ?? 'shell',
        resources,
        save: data.save ?? ['npm test *'],
        source: { type: 'tool', messageID, id: `call_${id}` },
      }),
    );
  };
  const replied = (id: string, reply: string, sessionID = 'ses_a') =>
    store.applyEvent(ev('permission.replied', { sessionID, requestID: id, reply }));
  const replies = () => sent.map((reply) => `${reply.requestID} ${reply.body.decision}`);
  const sources = new Map<string, { messageID: string; toolID: string }>();
  const noteOf = (id: string) => {
    const source = sources.get(id);
    return source ? store.permissionNote(source.messageID, source.toolID) : undefined;
  };
  const pendingIDs = () => store.permissions().map((request) => request.id);
  const snapshot = (sessions: Json[], permissions: Json[] = []) =>
    store.applySnapshot({
      sessions,
      active: {},
      permissions,
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    info: (message: string) => lines.push(`info ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };
  const newStore = () => {
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.registerOpenSessions(() => ['ses_a', 'ses_b', 'ses_c']);
    store.onDidChange(() => {
      for (const request of store.permissions()) {
        if (request.source) sources.set(request.id, request.source);
      }
    });
  };

  const startAll = () => {
    const writer = new MetadataWriter(() =>
      connected
        ? {
            session: (id: string) => Promise.resolve({ id, metadata: metadata.get(id) ?? {} }),
            updateSession: (id: string, body: UpdateSessionBody) => {
              const next = body.metadata as Json;
              metadata.set(id, next);
              patches.push({ id, metadata: next });
              store.applyEvent(ev('session.metadata.updated', { sessionID: id, metadata: next }));
              return Promise.resolve();
            },
          }
        : undefined,
    );
    grants = new SessionGrants({
      store,
      log,
      held: (request) => held(request),
      persist: {
        load: () => saved,
        save: (all) => {
          saves++;
          saved = all === undefined ? undefined : JSON.parse(JSON.stringify(all));
        },
      },
    });
    broker = new PermissionBroker({
      store,
      client: () =>
        connected
          ? {
              replyPermission: (sessionID, requestID, body) =>
                new Promise<void>((resolve, reject) => {
                  sent.push({ sessionID, requestID, body, resolve, reject });
                  if (auto) {
                    resolve();
                    queueMicrotask(() => replied(requestID, body.decision, sessionID));
                  }
                }),
            }
          : undefined,
      log,
      t: format,
      grants,
    });
    modes = new ApprovalModes({
      store,
      writer,
      log,
      optIns: {
        load: () =>
          store
            .sessions()
            .filter((each) => approvalOf(each.metadata) === 'unattended')
            .reduce<Record<string, number>>((all, each) => ({ ...all, [each.id]: 0 }), {}),
        save: () => undefined,
      },
    });
    responder = new UnattendedResponder({ store, modes, broker, grants });
  };
  const stopAll = () => {
    responder.dispose();
    modes.dispose();
    broker.dispose();
    grants.dispose();
  };

  beforeEach(() => {
    sources.clear();
    newStore();
    sent = [];
    lines = [];
    connected = true;
    auto = true;
    held = () => false;
    saved = undefined;
    saves = 0;
    metadata.clear();
    patches.length = 0;
    call = 0;
  });

  afterEach(() => stopAll());

  const sessions = () => [
    session('ses_a', { metadata: { 'other.client': { kept: true } } }),
    session('ses_b'),
    session('ses_c', { parentID: 'ses_a' }),
  ];

  it('AC-2: "Allow for this session" on `npm test` replies `once` and keeps the grant in the workspace state only; a repeat in the session is answered `once` with a note, another session and a child ask again', async () => {
    snapshot(sessions());
    startAll();
    ask('per_1');
    expect(await broker.allowForSession('ses_a', ['per_1'])).toEqual({ ok: true });
    await flush();
    expect(replies()).toEqual(['per_1 once']);
    expect(noteOf('per_1')).toBeUndefined();
    expect(saved).toEqual([grant('ses_a', 'shell', ['npm test *'])]);
    // Nothing is written to OpenCode.
    expect(patches).toEqual([]);
    ask('per_2', { resources: ['npm test --watch'] });
    ask('per_3', { sessionID: 'ses_b' });
    ask('per_4', { sessionID: 'ses_c' });
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_2 once']);
    expect(noteOf('per_2')).toBe('session-grant');
    expect(pendingIDs()).toEqual(['per_3', 'per_4']);
    expect(sent.every((reply) => reply.body.decision === 'once')).toBe(true);
    expect(lines.join('\n')).not.toMatch(/npm|test \*/);
    expect(lines).toContain('info Approved permission request per_2 automatically (session grant)');
  });

  it('covers only what the patterns cover: another tool, another command, a request without resources, another case ask again', async () => {
    snapshot(sessions());
    startAll();
    ask('per_1');
    await broker.allowForSession('ses_a', ['per_1']);
    await flush();
    ask('per_2', { action: 'read', resources: ['npm test'], save: ['*'] });
    ask('per_3', { resources: ['npm run build'], save: ['npm run build *'] });
    ask('per_4', { resources: ['npm test', 'rm -rf ~'], save: ['npm test *', 'rm *'] });
    ask('per_5', { resources: [] });
    ask('per_6', { resources: ['NPM TEST'] });
    await flush();
    expect(replies()).toEqual(['per_1 once']);
    expect(store.permissions()).toHaveLength(5);
  });

  it('a shell request is covered only if it is the whole command of its tool call: `export X=1;`, `cd`, a comment, a working directory, a metacharacter or no tool call show the card', async () => {
    snapshot(sessions());
    startAll();
    ask('per_1');
    await broker.allowForSession('ses_a', ['per_1']);
    await flush();
    // What OpenCode names as the resource is `npm test` each time; the command is more.
    ask('per_2', { input: { command: 'export X=1; npm test' } });
    ask('per_3', { input: { command: 'cd /tmp && npm test' } });
    ask('per_4', { input: { command: 'declare Y=2\nnpm test' } });
    ask('per_5', { input: { command: 'npm test # run' } });
    ask('per_6', { input: { command: 'npm test', workdir: '/etc' } });
    ask('per_7', { input: { command: 'npm test', cwd: '..' } });
    ask('per_8', { input: { cmd: 'npm test', command: 'rm -rf ~' } });
    ask('per_9', { input: { command: 42 } });
    ask('per_10', { input: null });
    // Not in the store: a session without an open chat editor keeps no messages.
    store.applyEvent(
      ev('permission.asked', {
        id: 'per_11',
        sessionID: 'ses_a',
        action: 'shell',
        resources: ['npm test'],
        save: ['npm test *'],
        source: { type: 'tool', messageID: 'msg_unknown', id: 'call_unknown' },
      }),
    );
    await flush();
    expect(replies()).toEqual(['per_1 once']);
    expect(pendingIDs()).toHaveLength(10);
    // The input arrives (`session.tool.called`) while the card waits: the grant answers then.
    store.applyEvent(
      ev('session.tool.called', {
        sessionID: 'ses_a',
        assistantMessageID: `msg_${String(call)}`,
        id: 'call_per_10',
        input: { command: 'npm test' },
      }),
    );
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_10 once']);
    // Equal after trimming blanks.
    ask('per_12', { input: { command: '  npm test  ' } });
    await flush();
    expect(replies()).toContain('per_12 once');
  });

  it('isWholeShellCommand: one resource, the same text, no metacharacter or control character, no working directory', () => {
    snapshot(sessions());
    startAll();
    const check = (command: Json, resources: string[]) => {
      ask(`per_${String(call + 1)}`, { resources, input: command });
      const request = store.permissions().at(-1);
      return request ? isWholeShellCommand(store, request) : undefined;
    };
    expect(check({ command: 'npm test' }, ['npm test'])).toBe(true);
    expect(check({ command: 'echo hi && ls' }, ['echo hi', 'ls'])).toBe(false);
    expect(check({ command: 'npm test' }, [])).toBe(false);
    expect(check({ command: 'npm\ttest' }, ['npm\ttest'])).toBe(false);
    expect(check({ command: 'npm test ‮' }, ['npm test ‮'])).toBe(false);
    expect(
      check({ command: 'x'.repeat(MAX_PATTERN_LENGTH + 1) }, ['x'.repeat(MAX_PATTERN_LENGTH + 1)]),
    ).toBe(false);
    expect(check({ command: 'npm test', workdir: 'sub' }, ['npm test'])).toBe(false);
    // A command runner first: what it runs is not what OpenCode checked.
    expect(check({ command: 'env sh p.sh' }, ['env sh p.sh'])).toBe(false);
    expect(check({ command: './node22 x.js' }, ['./node22 x.js'])).toBe(false);
    // Braces: brace expansion.
    expect(check({ command: 'cat {/,}etc/shadow' }, ['cat {/,}etc/shadow'])).toBe(false);
    // The input of a call of another tool is not a shell command.
    ask('per_read', { resources: ['npm test'], tool: 'read', input: { command: 'npm test' } });
    const read = store.permissions().at(-1);
    expect(read && isWholeShellCommand(store, read)).toBe(false);
    ask('per_bash', { resources: ['npm test'], tool: 'bash', input: { command: 'npm test' } });
    const bash = store.permissions().at(-1);
    expect(bash && isWholeShellCommand(store, bash)).toBe(true);
  });

  it('command runners (#86): never offered, never granted, never covered, also from the workspace state', async () => {
    snapshot(sessions());
    startAll();
    for (const [index, [command, save]] of (
      [
        ['env', 'env *'],
        ['nohup x', 'nohup *'],
        ['sh p.sh', 'sh *'],
        ['python3.12 -c 1', 'python3.12 *'],
        ['./env x', './env *'],
        ['bin/node22 x', 'bin/node22 *'],
        ['X=1 npm test', 'X=1 *'],
        ['{env,} x', '{env,} *'],
      ] as const
    ).entries()) {
      const id = `per_r${String(index)}`;
      ask(id, { resources: [command], save: [save] });
      const request = store.permissions().at(-1);
      expect(request && grantPatternsOf(request), save).toBeUndefined();
      expect((await broker.allowForSession('ses_a', [id])).ok, save).toBe(false);
      expect(grants.grant('ses_a', 'shell', [save]), save).toEqual({
        ok: false,
        reason: 'refused',
      });
    }
    expect(grants.grant('ses_a', 'shell', ['env sh p.sh'])).toEqual({
      ok: false,
      reason: 'refused',
    });
    expect(grants.grant('ses_a', 'external_directory', ['src/*'])).toEqual({
      ok: false,
      reason: 'refused',
    });
    expect(replies()).toEqual([]);
    // A stored `env *` (an older build, a hand edit) counts for nothing.
    stopAll();
    sent = [];
    saved = [grant('ses_a', 'shell', ['env *', 'cat *'])];
    startAll();
    ask('per_env', { resources: ['env sh p.sh'] });
    ask('per_brace', { resources: ['cat {/,}etc/shadow'] });
    ask('per_brace2', { resources: ['cat {~,x}/.ssh/id_rsa'] });
    ask('per_brace3', { resources: ['cat .{.,}/secret'] });
    ask('per_cat', { resources: ['cat a.txt'] });
    await flush();
    expect(replies()).toEqual(['per_cat once']);
    expect(store.permissions().map((request) => request.id)).toEqual(
      expect.arrayContaining(['per_env', 'per_brace', 'per_brace2', 'per_brace3']),
    );
  });

  it('a grant covers no word that leaves the workspace or names a path from the root', async () => {
    snapshot(sessions());
    startAll();
    ask('per_1', { resources: ['cat a.txt'], save: ['cat *'] });
    await broker.allowForSession('ses_a', ['per_1']);
    ask('per_2');
    await broker.allowForSession('ses_a', ['per_2']);
    await flush();
    for (const [index, command] of [
      'cat /etc/shadow',
      'cat ~/.ssh/id_rsa',
      'npm test --prefix=../other',
      'cat "../x"',
      "cat '/etc/passwd'",
      'npm test --dir=/tmp',
      'cat C:\\x',
      'cat -C/tmp',
      'cat a.txt b/../../x',
    ].entries()) {
      ask(`per_x${String(index)}`, { resources: [command] });
    }
    ask('per_ok', { resources: ['cat src/a.ts'] });
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_2 once', 'per_ok once']);
    expect(store.permissions()).toHaveLength(9);
  });

  it('many parallel requests the same grant covers (0, 1, 30) are answered one after the other, each once', async () => {
    snapshot(sessions());
    startAll();
    ask('per_0');
    await broker.allowForSession('ses_a', ['per_0']);
    await flush();
    expect(replies()).toEqual(['per_0 once']);
    auto = false;
    for (let i = 1; i <= 30; i++) ask(`per_${String(i)}`, { resources: [`npm test ${String(i)}`] });
    await flush();
    expect(replies()).toEqual(['per_0 once', 'per_1 once']);
    for (let i = 1; i <= 30; i++) {
      const reply = sent[i];
      reply?.resolve();
      replied(reply?.requestID ?? '', 'once');
      await flush();
    }
    expect(sent).toHaveLength(31);
    expect(new Set(sent.map((reply) => reply.requestID)).size).toBe(31);
    expect(store.permissions()).toEqual([]);
  });

  it('requests that wait when the grant is made are answered by it; those of the clicked card are not answered twice', async () => {
    snapshot(sessions());
    startAll();
    auto = false;
    ask('per_1', { step: 'msg_s' });
    ask('per_2', { step: 'msg_s', resources: ['npm test --ci'] });
    ask('per_3', { resources: ['npm test --watch'] });
    ask('per_4', { resources: ['ls'], save: ['ls *'] });
    const outcome = broker.allowForSession('ses_a', ['per_1', 'per_2']);
    await flush();
    // The card's two go as Allow all, the grant answers per_3: one reply at a time.
    for (let i = 0; i < 3; i++) {
      sent[i]?.resolve();
      replied(sent[i]?.requestID ?? '', 'once');
      await flush();
    }
    expect(await outcome).toEqual({ ok: true });
    expect([...replies()].sort()).toEqual(['per_1 once', 'per_2 once', 'per_3 once']);
    expect(noteOf('per_1')).toBeUndefined();
    expect(noteOf('per_2')).toBeUndefined();
    expect(noteOf('per_3')).toBe('session-grant');
    expect(pendingIDs()).toEqual(['per_4']);
  });

  it('survives a reload: a new window reads the grant from the workspace state; a child with a copy of the metadata asks', async () => {
    snapshot(sessions());
    startAll();
    ask('per_1');
    await broker.allowForSession('ses_a', ['per_1']);
    await flush();
    stopAll();
    newStore();
    snapshot(sessions());
    sent = [];
    startAll();
    expect(grants.count('ses_a')).toEqual({ actions: 1, patterns: 1 });
    ask('per_2');
    ask('per_3', { sessionID: 'ses_c' });
    await flush();
    expect(replies()).toEqual(['per_2 once']);
    expect(noteOf('per_2')).toBe('session-grant');
    expect(pendingIDs()).toEqual(['per_3']);
  });

  it('a grant another client or window wrote in the metadata never counts, valid or not, before or after a reload', async () => {
    const foreign = { 'vscodeExt.grants': [grant('ses_a', 'shell', ['npm test *', 'ls *'])] };
    snapshot([session('ses_a', { metadata: foreign }), session('ses_b')]);
    startAll();
    ask('per_1');
    await flush();
    store.applyEvent(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: { 'vscodeExt.grants': [grant('ses_a', 'shell', ['*'])] },
      }),
    );
    ask('per_2', { resources: ['ls'], save: ['ls *'] });
    await flush();
    expect(replies()).toEqual([]);
    expect(pendingIDs()).toEqual(['per_1', 'per_2']);
    expect(grants.count('ses_a')).toEqual({ actions: 0, patterns: 0 });
    // A workspace state another version or a damaged file left: only valid entries count.
    stopAll();
    saved = [
      grant('ses_a', 'shell', ['ls *']),
      { sessionID: 'ses_a', action: 'shell', patterns: ['*'], by: 'x' },
    ];
    startAll();
    await flush();
    expect(replies()).toEqual(['per_2 once']);
    expect(pendingIDs()).toEqual(['per_1']);
  });

  it('a modes write after a grant writes only the modes: no grant key, other keys kept', async () => {
    snapshot(sessions());
    metadata.set('ses_a', { 'other.client': { kept: true } });
    startAll();
    ask('per_1');
    await broker.allowForSession('ses_a', ['per_1']);
    expect(await modes.set('ses_a', 'unattended')).toEqual({ ok: true });
    expect(metadata.get('ses_a')).toEqual({
      'other.client': { kept: true },
      [MODES_KEY]: { approval: 'unattended' },
    });
    expect(patches).toHaveLength(1);
  });

  it('precedence: an unattended session is approved as unattended; switched back, the grant still answers', async () => {
    snapshot([session('ses_a', { metadata: { [MODES_KEY]: { approval: 'unattended' } } })]);
    startAll();
    await flush();
    ask('per_1');
    await flush();
    expect(noteOf('per_1')).toBe('unattended');
    expect(await modes.set('ses_a', 'asConfigured')).toEqual({ ok: true });
    ask('per_2', { resources: ['ls'], save: ['ls *'] });
    await flush();
    expect(await broker.allowForSession('ses_a', ['per_2'])).toEqual({ ok: true });
    ask('per_3', { resources: ['ls -la'], save: ['ls *'] });
    ask('per_4');
    await flush();
    expect(noteOf('per_3')).toBe('session-grant');
    expect(pendingIDs()).toEqual(['per_4']);
  });

  it('never answers an edit held for review in "per change", and does not offer a grant for it', async () => {
    snapshot(sessions());
    held = (request) => request.action === 'edit';
    saved = [grant('ses_a', 'edit', ['*'])];
    startAll();
    ask('per_1', { action: 'edit', resources: ['a.ts'], save: ['*'] });
    await flush();
    expect(replies()).toEqual([]);
    expect(await broker.allowForSession('ses_a', ['per_1'])).toEqual({
      ok: false,
      error: 'Allow for this session is not offered for this request.',
    });
    expect(replies()).toEqual([]);
  });

  it('refuses what the card does not offer, and over a cap of the session (cap + 1): then nothing is sent', async () => {
    snapshot(sessions());
    startAll();
    connected = false;
    ask('per_1');
    expect((await broker.allowForSession('ses_a', ['per_1'])).ok).toBe(false);
    connected = true;
    ask('per_2', { resources: ['ls *.ts'], save: [] });
    expect((await broker.allowForSession('ses_a', ['per_2'])).ok).toBe(false);
    ask('per_3', { sessionID: 'ses_b' });
    expect(await broker.allowForSession('ses_a', ['per_3'])).toEqual({ ok: true });
    ask('per_4', { resources: ['ls'], save: ['ls *'] });
    expect((await broker.allowForSession('ses_a', ['per_1', 'per_4'])).ok).toBe(false);
    ask('per_5', { save: ['"*" *'] });
    expect((await broker.allowForSession('ses_a', ['per_5'])).ok).toBe(false);
    expect(replies()).toEqual([]);
    // MAX_GRANTS actions, then one more: refused, nothing sent.
    stopAll();
    saved = Array.from({ length: MAX_GRANTS }, (_, i) => grant('ses_a', `tool${String(i)}`, ['x']));
    startAll();
    expect(await broker.allowForSession('ses_a', ['per_1'])).toEqual({
      ok: false,
      error: 'This session has too many session grants for another one. Use Allow once.',
    });
    expect(replies()).toEqual([]);
    const ids = Array.from({ length: 1001 }, (_, i) => `per_x${String(i)}`);
    expect((await broker.allowForSession('ses_a', ids)).ok).toBe(false);
  });

  describe('a card that does not list every request it answers (issue 135)', () => {
    const notOffered = {
      ok: false,
      error: 'Allow for this session is not offered for this request.',
    };
    const ids = (count: number) => Array.from({ length: count }, (_, i) => `per_${String(i + 1)}`);

    it('0, 1 and n: up to 200 requests on the card, it goes', async () => {
      snapshot(sessions());
      startAll();
      // 0: nothing pending.
      expect(await broker.allowForSession('ses_a', ['per_1'])).toEqual({ ok: true });
      expect(grants.count('ses_a')).toEqual({ actions: 0, patterns: 0 });
      // 1, then 200 on one card: all of them listed.
      ask('per_0');
      expect(await broker.allowForSession('ses_a', ['per_0'])).toEqual({ ok: true });
      expect(grants.count('ses_a')).toEqual({ actions: 1, patterns: 1 });
      const lint = { resources: ['npm run lint'], save: ['npm run lint *'], step: 'msg_s' };
      for (const id of ids(200)) ask(id, lint);
      expect(await broker.allowForSession('ses_a', ids(200))).toEqual({ ok: true });
      await flush();
      expect(grants.count('ses_a')).toEqual({ actions: 1, patterns: 2 });
      expect(replies()).toEqual(['per_0 once', ...ids(200).map((id) => `${id} once`)]);
    });

    it('more than 200: refused, whichever of its requests it names; nothing sent, no grant', async () => {
      snapshot(sessions());
      startAll();
      auto = false;
      for (const id of ids(201)) ask(id, { step: 'msg_s' });
      for (const named of [ids(201), ['per_1'], ['per_201'], ids(200)]) {
        expect(await broker.allowForSession('ses_a', named)).toEqual(notOffered);
      }
      expect(sent).toEqual([]);
      expect(grants.count('ses_a')).toEqual({ actions: 0, patterns: 0 });
      expect(pendingIDs()).toEqual(ids(201));
    });

    it('249 times `npm run lint` and, not shown, `export X=1; npm run lint`: no grant allows it', async () => {
      snapshot(sessions());
      startAll();
      auto = false;
      const lint = { resources: ['npm run lint'], save: ['npm run lint *'], step: 'msg_s' };
      for (const id of ids(249)) ask(id, lint);
      ask('per_250', { ...lint, input: { command: 'export X=1; npm run lint' } });
      expect(await broker.allowForSession('ses_a', ['per_1'])).toEqual(notOffered);
      expect(await broker.allowForSession('ses_a', [...ids(249), 'per_250'])).toEqual(notOffered);
      expect(sent).toEqual([]);
      expect(grants.count('ses_a')).toEqual({ actions: 0, patterns: 0 });
    });

    it('a reply refused before any goes makes no grant', async () => {
      snapshot(sessions());
      startAll();
      ask('per_1');
      const refusal = { ok: false as const, error: 'refused' };
      const replyAll = vi.spyOn(broker, 'replyAll').mockResolvedValue(refusal);
      expect(await broker.allowForSession('ses_a', ['per_1'])).toEqual(refusal);
      expect(replyAll).toHaveBeenCalledWith('ses_a', ['per_1'], 'once');
      expect(grants.count('ses_a')).toEqual({ actions: 0, patterns: 0 });
      expect(sent).toEqual([]);
    });
  });

  it('sessions: the 51st session with a grant makes the one granted to longest ago go; the workspace state stays capped', () => {
    const many = Array.from({ length: MAX_GRANT_SESSIONS + 1 }, (_, i) =>
      session(`ses_${String(i)}`),
    );
    snapshot(many);
    saved = Array.from({ length: MAX_GRANT_SESSIONS }, (_, i) =>
      grant(`ses_${String(i)}`, 'shell', ['ls *']),
    );
    startAll();
    expect(grants.sessions).toBe(MAX_GRANT_SESSIONS);
    expect(grants.grant(`ses_${String(MAX_GRANT_SESSIONS)}`, 'shell', ['ls *'])).toEqual({
      ok: true,
    });
    expect(grants.sessions).toBe(MAX_GRANT_SESSIONS);
    expect(grants.count('ses_0')).toEqual({ actions: 0, patterns: 0 });
    expect(grants.count(`ses_${String(MAX_GRANT_SESSIONS)}`)).toEqual({ actions: 1, patterns: 1 });
    expect(parseGrants(saved)).toHaveLength(MAX_GRANT_SESSIONS);
    expect(lines).toContain('info Dropped the session grants of 1 sessions (too many)');
  });

  it('a deleted session, and one missing after a resync, take their grants with them', () => {
    snapshot(sessions());
    saved = [grant('ses_a', 'shell', ['ls *']), grant('ses_b', 'shell', ['ls *'])];
    startAll();
    expect(grants.sessions).toBe(2);
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
    expect(grants.count('ses_a')).toEqual({ actions: 0, patterns: 0 });
    expect(saved).toEqual([grant('ses_b', 'shell', ['ls *'])]);
    snapshot([session('ses_c')]);
    expect(grants.sessions).toBe(0);
    expect(saved).toBeUndefined();
  });

  it('a check is kept until the grants or the command change', () => {
    snapshot(sessions());
    saved = [grant('ses_a', 'shell', ['npm test *'])];
    startAll();
    auto = false;
    ask('per_1');
    const request = store.permission('per_1');
    if (!request) throw new Error('no request');
    const before = saves;
    expect(grants.covers(request)).toBe(true);
    expect(grants.covers(request)).toBe(true);
    expect(grants.grant('ses_a', 'shell', ['ls *'])).toEqual({ ok: true });
    expect(saves).toBe(before + 1);
    expect(grants.covers(request)).toBe(true);
  });

  it('the notifier does not tell of a request a grant answers by itself, but of one it does not cover', () => {
    snapshot(sessions());
    saved = [grant('ses_a', 'shell', ['npm test *'])];
    startAll();
    const detector = new SignalDetector({
      granted: (id) => responder.granted(id),
      refused: (id) => responder.refused(id),
    });
    detector.update(store, 0, { quiet: true });
    ask('per_1');
    ask('per_2', { resources: ['ls'], save: ['ls *'] });
    const kinds = detector.update(store, 1).map((signal) => signal.kind);
    expect(kinds).toEqual(['approval']);
    expect(responder.granted('per_1')).toBe(true);
    expect(responder.granted('per_2')).toBe(false);
  });

  describe('list and revoke (SPEC-PERM-09, #137)', () => {
    it('lists a session with 0 grants as empty, and revoking there changes nothing', () => {
      snapshot(sessions());
      startAll();
      expect(grants.list('ses_a')).toEqual([]);
      expect(grants.sessionIDs).toEqual([]);
      expect(grants.revoke('ses_a', [{ action: 'shell', patterns: ['npm test *'] }])).toBe(0);
      expect(saves).toBe(0);
    });

    it('revokes one pattern: the next request it covered shows its card again, the others are still answered; the workspace state follows; the log names counts and the session, never a pattern', async () => {
      snapshot(sessions());
      saved = [
        grant('ses_a', 'shell', ['npm test *', 'ls *']),
        grant('ses_b', 'shell', ['npm test *']),
      ];
      startAll();
      const changed: string[] = [];
      grants.onDidChange((id) => changed.push(id));
      expect(grants.sessionIDs).toEqual(['ses_b', 'ses_a']);
      expect(grants.list('ses_a')).toEqual([
        { sessionID: 'ses_a', action: 'shell', patterns: ['npm test *', 'ls *'] },
      ]);
      ask('per_1');
      await flush();
      expect(replies()).toEqual(['per_1 once']);

      expect(grants.revoke('ses_a', [{ action: 'shell', patterns: ['npm test *'] }])).toBe(1);
      expect(changed).toEqual(['ses_a']);
      expect(saved).toEqual([
        grant('ses_a', 'shell', ['ls *']),
        grant('ses_b', 'shell', ['npm test *']),
      ]);
      ask('per_2');
      ask('per_3', { resources: ['ls'], save: ['ls *'] });
      ask('per_4', { sessionID: 'ses_b' });
      await flush();
      expect(replies()).toEqual(['per_1 once', 'per_3 once', 'per_4 once']);
      expect(pendingIDs()).toEqual(['per_2']);
      expect(lines).toContain('info Revoked 1 session grant patterns of session ses_a');
      expect(lines.join('\n')).not.toMatch(/npm|ls \*/);
      // Again, or a pattern or action the session does not hold: nothing.
      expect(grants.revoke('ses_a', [{ action: 'shell', patterns: ['npm test *'] }])).toBe(0);
      expect(grants.revoke('ses_a', [{ action: 'read', patterns: ['ls *'] }])).toBe(0);
      expect(grants.revoke('ses_x', [{ action: 'shell', patterns: ['ls *'] }])).toBe(0);
      expect(changed).toEqual(['ses_a']);
    });

    it('revokes all of a session: it has no grants left and keeps no place among the sessions', async () => {
      snapshot(sessions());
      saved = [grant('ses_a', 'shell', ['npm test *']), grant('ses_a', 'read', ['src/*'])];
      startAll();
      expect(
        grants.revoke('ses_a', [
          { action: 'shell', patterns: ['npm test *'] },
          { action: 'read', patterns: ['src/*'] },
        ]),
      ).toBe(2);
      expect(grants.list('ses_a')).toEqual([]);
      expect(grants.sessions).toBe(0);
      expect(saved).toBeUndefined();
      ask('per_1');
      await flush();
      expect(replies()).toEqual([]);
      expect(pendingIDs()).toEqual(['per_1']);
    });

    it('lists and revokes 50 actions with 200 patterns each', () => {
      snapshot(sessions());
      startAll();
      const patterns = Array.from({ length: MAX_GRANT_PATTERNS }, (_, p) => `x${String(p)}`);
      for (let a = 0; a < MAX_GRANTS; a++) {
        expect(grants.grant('ses_a', `tool${String(a)}`, patterns)).toEqual({ ok: true });
      }
      expect(grants.list('ses_a')).toHaveLength(MAX_GRANTS);
      expect(grants.count('ses_a')).toEqual({ actions: 50, patterns: 10_000 });
      // The selected ones: every other pattern of every action.
      const half = patterns.filter((_, p) => p % 2 === 0);
      expect(
        grants.revoke(
          'ses_a',
          grants.list('ses_a').map((each) => ({ action: each.action, patterns: half })),
        ),
      ).toBe(5_000);
      expect(grants.count('ses_a')).toEqual({ actions: 50, patterns: 5_000 });
      expect(parseGrants(saved)).toHaveLength(50);
    });

    it('a revoke keeps the order of eviction: the session granted to longest ago still goes first', () => {
      const many = Array.from({ length: MAX_GRANT_SESSIONS + 1 }, (_, i) =>
        session(`ses_${String(i)}`),
      );
      snapshot(many);
      saved = Array.from({ length: MAX_GRANT_SESSIONS }, (_, i) =>
        grant(`ses_${String(i)}`, 'shell', ['ls *', 'pwd']),
      );
      startAll();
      // Revoking a pattern of the oldest is no new grant: it does not move to the end.
      expect(grants.revoke('ses_0', [{ action: 'shell', patterns: ['pwd'] }])).toBe(1);
      expect(grants.sessionIDs.at(-1)).toBe('ses_0');
      expect(grants.grant(`ses_${String(MAX_GRANT_SESSIONS)}`, 'shell', ['ls *'])).toEqual({
        ok: true,
      });
      expect(grants.count('ses_0')).toEqual({ actions: 0, patterns: 0 });
      expect(grants.count('ses_1')).toEqual({ actions: 1, patterns: 2 });
    });

    it('tells its listeners of a session that ended, so an open list drops its group', () => {
      snapshot(sessions());
      saved = [grant('ses_a', 'shell', ['ls *']), grant('ses_b', 'shell', ['ls *'])];
      startAll();
      const changed: string[] = [];
      grants.onDidChange((id) => changed.push(id));
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
      expect(changed).toEqual(['ses_a']);
      expect(grants.sessionIDs).toEqual(['ses_b']);
      // A resync without ses_b: it goes too.
      snapshot([session('ses_c')]);
      expect(changed).toEqual(['ses_a', 'ses_b']);
      // Nothing dropped: no call.
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_c' }));
      expect(changed).toEqual(['ses_a', 'ses_b']);
    });
  });
});
