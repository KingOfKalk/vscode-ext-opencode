// SPEC-PERM-02 "Allow for this session", SPEC-PERM-03 rule 1, FR-PERM-01.2 (#86): the grants in
// `Session.metadata["vscodeExt.grants"]` (untrusted: validated and capped), the broker's
// `allowForSession`, and the automatic `once` replies of the requests a grant covers, with a real
// session store, the real broker, modes, grants and responder, and a fake client.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PermissionReplyBody, UpdateSessionBody } from '../../src/api/client';
import type { ApiEvent } from '../../src/api/events';
import { isRecord, type Json } from '../../src/api/json';
import { SignalDetector } from '../../src/notify/signals';
import { PermissionBroker } from '../../src/permissions/broker';
import {
  cardGrantPatterns,
  GRANTS_KEY,
  grantPatternsOf,
  grantsIn,
  MAX_ENTRIES_READ,
  MAX_GRANT_CHARACTERS,
  MAX_GRANT_PATTERNS,
  MAX_GRANTS,
  SessionGrants,
  withGrant,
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

describe('grants in metadata: validated, capped, never another session’s (untrusted input)', () => {
  it('0, 1 and n grants; one entry per action, patterns merged, each once', () => {
    expect(grantsIn(undefined, 'ses_a')).toEqual([]);
    expect(grantsIn({}, 'ses_a')).toEqual([]);
    expect(grantsIn({ [GRANTS_KEY]: [] }, 'ses_a')).toEqual([]);
    expect(grantsIn({ [GRANTS_KEY]: [grant('ses_a', 'shell', ['npm test *'])] }, 'ses_a')).toEqual([
      { sessionID: 'ses_a', action: 'shell', patterns: ['npm test *'] },
    ]);
    expect(
      grantsIn(
        {
          [GRANTS_KEY]: [
            grant('ses_a', 'shell', ['npm test *', 'npm test *']),
            grant('ses_a', 'read', ['*']),
            grant('ses_a', 'shell', ['ls *', 'npm test *']),
          ],
        },
        'ses_a',
      ),
    ).toEqual([
      { sessionID: 'ses_a', action: 'shell', patterns: ['npm test *', 'ls *'] },
      { sessionID: 'ses_a', action: 'read', patterns: ['*'] },
    ]);
  });

  it('ignores the entries of another session: the copies OpenCode makes into a child or a fork (OS-1)', () => {
    const copied = { [GRANTS_KEY]: [grant('ses_parent', 'shell', ['*'])] };
    expect(grantsIn(copied, 'ses_child')).toEqual([]);
    expect(grantsIn(copied, 'ses_parent')).toHaveLength(1);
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
      { ...grant('ses_a', 'shell', ['*']), extra: true },
      grant('ses_a', 'shell', []),
      grant('ses_a', 'shell', '*' as never),
      grant('ses_a', 'shell', [42]),
      grant('ses_a', 'shell', ['']),
      grant('ses_a', 'shell', ['ok *', null]),
      grant('ses_a', 'shell', ['npm test *\nrm -rf ~']),
      grant('ses_a', 'shell', ['npm ‮test *']),
      grant('ses_a', 'shell', ['x'.repeat(MAX_PATTERN_LENGTH + 1)]),
      grant('ses_a', '', ['*']),
      grant('ses_a', 'she ll', ['*']),
      grant('ses_a', 'x'.repeat(65), ['*']),
      grant('ses_a', 42 as never, ['*']),
      grant(42 as never, 'shell', ['*']),
      grant(
        'ses_a',
        'shell',
        Array.from({ length: MAX_GRANT_PATTERNS + 1 }, (_, i) => `c${String(i)}`),
      ),
    ];
    for (const entry of bad) {
      expect(
        grantsIn({ [GRANTS_KEY]: [entry] }, 'ses_a'),
        JSON.stringify(entry)?.slice(0, 80),
      ).toEqual([]);
    }
    expect(grantsIn({ [GRANTS_KEY]: [...bad, valid] }, 'ses_a')).toEqual([
      { sessionID: 'ses_a', action: 'shell', patterns: ['npm test *'] },
    ]);
    // Not a list at all.
    for (const key of [{}, 'x', 1, null, { 0: valid }]) {
      expect(grantsIn({ [GRANTS_KEY]: key }, 'ses_a')).toEqual([]);
    }
  });

  it('caps: MAX_GRANTS actions, MAX_GRANT_PATTERNS per action, MAX_GRANT_CHARACTERS in all, the first MAX_ENTRIES_READ entries', () => {
    const actions = Array.from({ length: MAX_GRANTS + 1 }, (_, i) =>
      grant('ses_a', `tool${String(i)}`, ['*']),
    );
    const read = grantsIn({ [GRANTS_KEY]: actions }, 'ses_a');
    expect(read).toHaveLength(MAX_GRANTS);
    expect(read.at(-1)?.action).toBe(`tool${String(MAX_GRANTS - 1)}`);
    // 200 patterns of one action in two entries; the entry that would make 201 is ignored whole.
    const half = (from: number) =>
      Array.from({ length: MAX_GRANT_PATTERNS / 2 }, (_, i) => `c${String(from + i)} *`);
    const full = grantsIn(
      {
        [GRANTS_KEY]: [
          grant('ses_a', 'shell', half(0)),
          grant('ses_a', 'shell', half(100)),
          grant('ses_a', 'shell', ['one more *', 'c0 *']),
        ],
      },
      'ses_a',
    );
    expect(full[0]?.patterns).toHaveLength(MAX_GRANT_PATTERNS);
    expect(full[0]?.patterns).not.toContain('one more *');
    // Characters: 17 patterns of 4000 are more than 64 Ki; the entries after the cap are ignored.
    const long = (i: number) =>
      `${String(i).padStart(3, '0')}${'x'.repeat(MAX_PATTERN_LENGTH - 3)}`;
    const big = Array.from({ length: 17 }, (_, i) => grant('ses_a', `t${String(i)}`, [long(i)]));
    const characters = grantsIn({ [GRANTS_KEY]: big }, 'ses_a');
    expect(characters).toHaveLength(Math.floor(MAX_GRANT_CHARACTERS / MAX_PATTERN_LENGTH));
    // Very large: an entry past the first 1000 is not read at all.
    const filler = Array.from({ length: MAX_ENTRIES_READ }, () => null);
    expect(
      grantsIn({ [GRANTS_KEY]: [...filler, grant('ses_a', 'shell', ['*'])] }, 'ses_a'),
    ).toEqual([]);
  });

  it('withGrant keeps every other key, the other keys of the extension included, and drops copies and malformed entries of its own key', () => {
    const metadata = {
      [MODES_KEY]: { approval: 'unattended', review: 'later' },
      'other.client': { kept: [1, 2] },
      [GRANTS_KEY]: [grant('ses_parent', 'shell', ['*']), 'junk', grant('ses_a', 'read', ['*'])],
    };
    expect(
      withGrant(metadata, { sessionID: 'ses_a', action: 'shell', patterns: ['ls *'] }),
    ).toEqual({
      [MODES_KEY]: { approval: 'unattended', review: 'later' },
      'other.client': { kept: [1, 2] },
      [GRANTS_KEY]: [grant('ses_a', 'read', ['*']), grant('ses_a', 'shell', ['ls *'])],
    });
    // Nothing new: no write.
    expect(withGrant(metadata, { sessionID: 'ses_a', action: 'read', patterns: ['*'] })).toBe(
      undefined,
    );
    // Over a cap: no write, and it says so.
    const crowded = {
      [GRANTS_KEY]: Array.from({ length: MAX_GRANTS }, (_, i) =>
        grant('ses_a', `t${String(i)}`, ['*']),
      ),
    };
    expect(withGrant(crowded, { sessionID: 'ses_a', action: 'shell', patterns: ['*'] })).toBe(
      'full',
    );
    expect(withGrant(undefined, { sessionID: 'ses_a', action: 'shell', patterns: ['*'] })).toEqual({
      [GRANTS_KEY]: [grant('ses_a', 'shell', ['*'])],
    });
  });

  it('grantPatternsOf: `save`, else the resources without wildcards; nothing for none, too many or bad ones', () => {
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
    const many = (n: number) => Array.from({ length: n }, (_, i) => `c${String(i)} *`);
    expect(grantPatternsOf(shellRequest('a', ['x'], many(MAX_GRANT_PATTERNS)))).toHaveLength(200);
    expect(grantPatternsOf(shellRequest('a', ['x'], many(MAX_GRANT_PATTERNS + 1)))).toBeUndefined();
    expect(grantPatternsOf(shellRequest('a', ['x'], many(1000)))).toBeUndefined();
    expect(
      grantPatternsOf(parsed({ id: 'a', sessionID: 's', action: 'bad action', resources: ['x'] })),
    ).toBeUndefined();
    // A card: all of them, each once; not if one of them offers none or they are too many.
    const a = shellRequest('a', ['echo hi'], ['echo *']);
    const b = shellRequest('b', ['echo ho', 'ls'], ['echo *', 'ls *']);
    expect(cardGrantPatterns([a, b])).toEqual(['echo *', 'ls *']);
    expect(cardGrantPatterns([a, shellRequest('c', ['ls *.ts'], [])])).toBeUndefined();
    expect(cardGrantPatterns([])).toBeUndefined();
    const halves = [
      shellRequest('d', ['x'], many(150)),
      shellRequest(
        'e',
        ['y'],
        many(151).map((p) => `z${p}`),
      ),
    ];
    expect(cardGrantPatterns(halves)).toBeUndefined();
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
  let writer: MetadataWriter;
  let sent: Sent[];
  let lines: string[];
  let connected: boolean;
  /** The fake OpenCode answers each reply at once and sends its `permission.replied`. */
  let auto: boolean;
  /** Writes of metadata fail (`PATCH` refused). */
  let failWrites: boolean;
  /** Each metadata write waits for this before it lands, if set. */
  let gate: Promise<void> | undefined;
  let held: (request: PermissionRequest) => boolean;
  const metadata = new Map<string, Json>();
  const patches: { id: string; metadata: Json }[] = [];

  const session = (id: string, extra: Record<string, unknown> = {}): Json => ({
    id,
    time: { created: 1, updated: 1 },
    ...extra,
  });
  let call = 0;
  const ask = (
    id: string,
    data: {
      resources?: string[];
      save?: string[];
      action?: string;
      sessionID?: string;
      step?: string;
    } = {},
  ) => {
    call++;
    store.applyEvent(
      ev('permission.asked', {
        id,
        sessionID: data.sessionID ?? 'ses_a',
        action: data.action ?? 'shell',
        resources: data.resources ?? ['npm test'],
        save: data.save ?? ['npm test *'],
        source: { type: 'tool', messageID: data.step ?? `msg_${String(call)}`, id: `call_${id}` },
      }),
    );
  };
  const replied = (id: string, reply: string, sessionID = 'ses_a') =>
    store.applyEvent(ev('permission.replied', { sessionID, requestID: id, reply }));
  const replies = () => sent.map((reply) => `${reply.requestID} ${reply.body.decision}`);
  const noteOf = (id: string) => {
    const request = sentRequests.get(id);
    return request ? store.permissionNote(request.messageID, request.toolID) : undefined;
  };
  /** The tool call of each request asked, for its note. */
  const sentRequests = new Map<string, { messageID: string; toolID: string }>();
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

  const startAll = () => {
    writer = new MetadataWriter(() =>
      connected
        ? {
            session: (id: string) => Promise.resolve({ id, metadata: metadata.get(id) ?? {} }),
            updateSession: async (id: string, body: UpdateSessionBody) => {
              await gate;
              if (failWrites) throw new Error('PATCH refused');
              const next = body.metadata as Json;
              metadata.set(id, next);
              patches.push({ id, metadata: next });
              store.applyEvent(ev('session.metadata.updated', { sessionID: id, metadata: next }));
            },
          }
        : undefined,
    );
    grants = new SessionGrants({ store, writer, log, held: (request) => held(request) });
    broker = new PermissionBroker({
      store,
      client: () =>
        connected
          ? {
              replyPermission: (sessionID, requestID, body) =>
                new Promise<void>((resolve, reject) => {
                  const reply = { sessionID, requestID, body, resolve, reject };
                  sent.push(reply);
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
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    sent = [];
    lines = [];
    connected = true;
    auto = true;
    failWrites = false;
    gate = undefined;
    held = () => false;
    metadata.clear();
    patches.length = 0;
    sentRequests.clear();
    call = 0;
    // Remember the tool call of every request, for its note.
    store.onDidChange(() => {
      for (const request of store.permissions()) {
        if (request.source) sentRequests.set(request.id, request.source);
      }
    });
  });

  afterEach(() => stopAll());

  const sessions = () => [
    session('ses_a', { metadata: { 'other.client': { kept: true } } }),
    session('ses_b'),
    session('ses_c', { parentID: 'ses_a' }),
  ];

  it('AC-2: "Allow for this session" on `npm test` replies `once` and stores the grant; a repeat in the session is answered `once` with a note, in another session and in a child it asks again', async () => {
    snapshot(sessions());
    metadata.set('ses_a', { 'other.client': { kept: true } });
    startAll();
    ask('per_1');
    expect(await broker.allowForSession('ses_a', ['per_1'])).toEqual({ ok: true });
    await flush();
    expect(replies()).toEqual(['per_1 once']);
    // The user answered it: no note.
    expect(noteOf('per_1')).toBeUndefined();
    expect(metadata.get('ses_a')).toEqual({
      'other.client': { kept: true },
      [GRANTS_KEY]: [grant('ses_a', 'shell', ['npm test *'])],
    });
    ask('per_2', { resources: ['npm test --watch'] });
    ask('per_3', { sessionID: 'ses_b' });
    ask('per_4', { sessionID: 'ses_c' });
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_2 once']);
    expect(noteOf('per_2')).toBe('session-grant');
    expect(store.permissions().map((request) => request.id)).toEqual(['per_3', 'per_4']);
    // Never `always`, and the log names IDs and counts only.
    expect(sent.every((reply) => reply.body.decision === 'once')).toBe(true);
    expect(lines.join('\n')).not.toMatch(/npm|test \*/);
    expect(lines).toContain('info Approved permission request per_2 automatically (session grant)');
  });

  it('covers only what the patterns cover: another tool, another command, a chained command, a request without resources ask again', async () => {
    snapshot(sessions());
    startAll();
    ask('per_1');
    await broker.allowForSession('ses_a', ['per_1']);
    await flush();
    ask('per_2', { action: 'read', resources: ['npm test'], save: ['*'] });
    ask('per_3', { resources: ['npm run build'], save: ['npm run build *'] });
    ask('per_4', { resources: ['npm test', 'rm -rf ~'], save: ['npm test *', 'rm *'] });
    ask('per_5', { resources: ['npm test; rm -rf ~'] });
    ask('per_6', { resources: ['npm test $(curl x)'] });
    ask('per_7', { resources: [] });
    ask('per_8', { resources: ['NPM TEST'] });
    await flush();
    expect(replies()).toEqual(['per_1 once']);
    expect(store.permissions()).toHaveLength(7);
  });

  it('many parallel requests the same grant covers (0, 1, 30) are answered one after the other, each once', async () => {
    snapshot(sessions());
    startAll();
    ask('per_0');
    await broker.allowForSession('ses_a', ['per_0']);
    await flush();
    // 0: nothing waits, nothing is sent.
    expect(replies()).toEqual(['per_0 once']);
    auto = false;
    for (let i = 1; i <= 30; i++) ask(`per_${String(i)}`, { resources: [`npm test ${String(i)}`] });
    await flush();
    // One at a time.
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
    // Two of one card (one step), one of another step, one another command.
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
    // Each once, whatever the order: the card's second and the grant's first take turns.
    expect([...replies()].sort()).toEqual(['per_1 once', 'per_2 once', 'per_3 once']);
    expect(noteOf('per_1')).toBeUndefined();
    expect(noteOf('per_2')).toBeUndefined();
    expect(noteOf('per_3')).toBe('session-grant');
    expect(store.permissions().map((request) => request.id)).toEqual(['per_4']);
  });

  it('survives a reload: a new window reads the grant from the metadata', async () => {
    snapshot(sessions());
    startAll();
    ask('per_1');
    await broker.allowForSession('ses_a', ['per_1']);
    await flush();
    stopAll();
    // The reloaded window: a new store from OpenCode's records, new grants, nothing in memory.
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    snapshot([
      session('ses_a', { metadata: metadata.get('ses_a') }),
      session('ses_b'),
      // OpenCode copied the parent's metadata into the child: it is not the child's grant.
      session('ses_c', { parentID: 'ses_a', metadata: metadata.get('ses_a') }),
    ]);
    store.onDidChange(() => {
      for (const request of store.permissions()) {
        if (request.source) sentRequests.set(request.id, request.source);
      }
    });
    sent = [];
    startAll();
    ask('per_2', { resources: ['npm test'] });
    ask('per_3', { resources: ['npm test'], sessionID: 'ses_c' });
    await flush();
    expect(replies()).toEqual(['per_2 once']);
    expect(noteOf('per_2')).toBe('session-grant');
    expect(store.permissions().map((request) => request.id)).toEqual(['per_3']);
  });

  it('a grant another client wrote: honoured if valid and of the session; another session’s, malformed or a child’s copy are not', async () => {
    snapshot([
      session('ses_a', {
        metadata: {
          [GRANTS_KEY]: [
            grant('ses_b', 'shell', ['*']),
            { ...grant('ses_a', 'read', ['*']), note: 'unknown key' },
            grant('ses_a', 'shell', ['git status *']),
          ],
        },
      }),
      session('ses_b'),
    ]);
    startAll();
    ask('per_1', { resources: ['git status'], save: ['git status *'] });
    ask('per_2', { action: 'read', resources: ['a.ts'], save: ['*'] });
    ask('per_3', { resources: ['ls'], save: ['ls *'] });
    await flush();
    expect(replies()).toEqual(['per_1 once']);
    // Written elsewhere later (a `session.metadata.updated`): it counts from then on.
    store.applyEvent(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: { [GRANTS_KEY]: [grant('ses_a', 'shell', ['ls *'])] },
      }),
    );
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_3 once']);
  });

  it('a grant write racing a modes write: one write at a time, both keys and the other client’s key kept', async () => {
    snapshot(sessions());
    metadata.set('ses_a', { 'other.client': { kept: true } });
    startAll();
    let open: () => void = () => undefined;
    gate = new Promise((resolve) => {
      open = resolve;
    });
    ask('per_1');
    const granting = broker.allowForSession('ses_a', ['per_1']);
    const switching = modes.set('ses_a', 'unattended');
    await flush();
    open();
    expect(await granting).toEqual({ ok: true });
    expect(await switching).toEqual({ ok: true });
    expect(metadata.get('ses_a')).toEqual({
      'other.client': { kept: true },
      [GRANTS_KEY]: [grant('ses_a', 'shell', ['npm test *'])],
      [MODES_KEY]: { approval: 'unattended' },
    });
    expect(patches).toHaveLength(2);
  });

  it('precedence: an unattended session is approved as unattended; switched back, the grant still answers', async () => {
    snapshot([session('ses_a', { metadata: { [MODES_KEY]: { approval: 'unattended' } } })]);
    startAll();
    await flush();
    ask('per_1');
    await flush();
    expect(noteOf('per_1')).toBe('unattended');
    // Back to "as configured": a grant of the session now answers what it covers, nothing else.
    expect(await modes.set('ses_a', 'asConfigured')).toEqual({ ok: true });
    ask('per_2', { resources: ['ls'], save: ['ls *'] });
    await flush();
    expect(await broker.allowForSession('ses_a', ['per_2'])).toEqual({ ok: true });
    ask('per_3', { resources: ['ls -la'], save: ['ls *'] });
    ask('per_4');
    await flush();
    expect(noteOf('per_3')).toBe('session-grant');
    expect(store.permissions().map((request) => request.id)).toEqual(['per_4']);
  });

  it('never answers an edit held for review in "per change", and does not offer a grant for it', async () => {
    snapshot(sessions());
    held = (request) => request.action === 'edit';
    startAll();
    store.applyEvent(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: { [GRANTS_KEY]: [grant('ses_a', 'edit', ['*'])] },
      }),
    );
    ask('per_1', { action: 'edit', resources: ['a.ts'], save: ['*'] });
    await flush();
    expect(replies()).toEqual([]);
    expect(await broker.allowForSession('ses_a', ['per_1'])).toEqual({
      ok: false,
      error: 'Allow for this session is not offered for this request.',
    });
    expect(replies()).toEqual([]);
  });

  it('a write that fails: the grant holds in this window, and the user is told it ends with a reload', async () => {
    snapshot(sessions());
    failWrites = true;
    startAll();
    ask('per_1');
    const outcome = await broker.allowForSession('ses_a', ['per_1']);
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? '' : outcome.error).toContain('in this window only');
    ask('per_2');
    await flush();
    expect(replies()).toEqual(['per_1 once', 'per_2 once']);
    expect(metadata.get('ses_a')).toBeUndefined();
    expect(lines.some((line) => line.startsWith('warn A session grant of session ses_a'))).toBe(
      true,
    );
  });

  it('refuses what the card does not offer, and over the cap (cap + 1): then nothing is sent', async () => {
    snapshot(sessions());
    startAll();
    // Not connected: nothing.
    connected = false;
    ask('per_1');
    expect((await broker.allowForSession('ses_a', ['per_1'])).ok).toBe(false);
    connected = true;
    // A request whose resource has a wildcard and no `save`.
    ask('per_2', { resources: ['ls *.ts'], save: [] });
    expect((await broker.allowForSession('ses_a', ['per_2'])).ok).toBe(false);
    // Not pending in this chat editor's tree: ignored.
    ask('per_3', { sessionID: 'ses_b' });
    expect(await broker.allowForSession('ses_a', ['per_3'])).toEqual({ ok: true });
    // Two requests of two cards.
    ask('per_4', { resources: ['ls'], save: ['ls *'] });
    expect((await broker.allowForSession('ses_a', ['per_1', 'per_4'])).ok).toBe(false);
    expect(replies()).toEqual([]);
    // MAX_GRANTS actions, then one more: refused, nothing sent.
    store.applyEvent(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: {
          [GRANTS_KEY]: Array.from({ length: MAX_GRANTS }, (_, i) =>
            grant('ses_a', `tool${String(i)}`, ['x']),
          ),
        },
      }),
    );
    expect(await broker.allowForSession('ses_a', ['per_1'])).toEqual({
      ok: false,
      error: 'This session has too many session grants for another one. Use Allow once.',
    });
    expect(replies()).toEqual([]);
    // Very large: more than MAX_STEP IDs.
    const ids = Array.from({ length: 1001 }, (_, i) => `per_x${String(i)}`);
    expect((await broker.allowForSession('ses_a', ids)).ok).toBe(false);
  });

  it('a card of several: every pending request of it must offer it; the grant holds the patterns of all, each once', async () => {
    snapshot(sessions());
    startAll();
    ask('per_1', { step: 'msg_s', resources: ['echo a'], save: ['echo *'] });
    ask('per_2', { step: 'msg_s', resources: ['echo b', 'ls'], save: ['echo *', 'ls *'] });
    ask('per_3', { step: 'msg_s', resources: ['ls *.ts'], save: [] });
    // per_3 is on the card and offers no grant: a subset is no way round.
    expect((await broker.allowForSession('ses_a', ['per_1', 'per_2'])).ok).toBe(false);
    replied('per_3', 'once');
    expect(await broker.allowForSession('ses_a', ['per_1', 'per_2'])).toEqual({ ok: true });
    await flush();
    expect(grantsIn(metadata.get('ses_a'), 'ses_a')).toEqual([
      { sessionID: 'ses_a', action: 'shell', patterns: ['echo *', 'ls *'] },
    ]);
  });

  it('the notifier does not tell of a request a grant answers by itself, but of one OpenCode refused', () => {
    snapshot(sessions());
    startAll();
    const detector = new SignalDetector({
      granted: (id) => responder.granted(id),
      refused: (id) => responder.refused(id),
    });
    detector.update(store, 0, { quiet: true });
    store.applyEvent(
      ev('session.metadata.updated', {
        sessionID: 'ses_a',
        metadata: { [GRANTS_KEY]: [grant('ses_a', 'shell', ['npm test *'])] },
      }),
    );
    ask('per_1');
    ask('per_2', { resources: ['ls'], save: ['ls *'] });
    const kinds = detector.update(store, 1).map((signal) => signal.kind);
    expect(kinds).toEqual(['approval']);
    expect(responder.granted('per_1')).toBe(true);
    expect(responder.granted('per_2')).toBe(false);
  });

  it('a deleted session takes the grants of this window with it', async () => {
    snapshot(sessions());
    failWrites = true;
    startAll();
    ask('per_1');
    await broker.allowForSession('ses_a', ['per_1']);
    expect(grants.count('ses_a')).toEqual({ actions: 1, patterns: 1 });
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
    expect(grants.count('ses_a')).toEqual({ actions: 0, patterns: 0 });
    expect(isRecord(metadata.get('ses_a'))).toBe(false);
  });
});
