// The API client, event stream, session store and connection (SPEC-API-01 to -09, SPEC-SES-03,
// SPEC-INST-06) against the released OpenCode binaries and the mock LLM: the extension's own code
// (the real instance manager and spawn, the real `fetch`) with nothing faked but the model and the
// network cuts the tests make on purpose.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { Connection, type ConnectionState } from '../../src/api/connection';
import { judgeCatalog, ProviderCheck } from '../../src/api/providers';
import { InstanceManager } from '../../src/instance/manager';
import { spawnInstance } from '../../src/instance/process';
import { Logger } from '../../src/log/logger';
import { createSession } from '../../src/sessions/actions';
import type { AssistantMessage } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';
import { sessionRows } from '../../src/ui/sessionRows';
import { welcomeState } from '../../src/ui/sessionsWelcome';
import { format } from '../unit/l10n-format';
import {
  cleanUp,
  cliEnvironment,
  eventually,
  KEY_VARIABLE,
  MODEL,
  PROVIDER,
  prepare,
  type Sandbox,
  sleep,
} from './harness';
import { afterTool, both, fromUser, type MockLlm, notAfterTool, TITLE, USAGE } from './mock-llm';
import { TARGETS } from './versions';

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  await cleanUp();
});

/** Polls `check` every 20 ms until it is true. Resolves the milliseconds it took. */
async function until(what: string, check: () => boolean, ms = 20_000): Promise<number> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`waited ${String(ms)} ms, but: ${what}`);
    await sleep(20);
  }
  return Date.now() - started;
}

/** `fetch` with a switch: cut every open event stream, and refuse new connections while blocked. */
class Network {
  blocked = false;
  private readonly cuts = new Set<AbortController>();

  readonly fetch: typeof fetch = async (input, init) => {
    if (this.blocked) throw new TypeError('network cut');
    const cut = new AbortController();
    this.cuts.add(cut);
    const signal = init?.signal ? AbortSignal.any([init.signal, cut.signal]) : cut.signal;
    return fetch(input, { ...init, signal });
  };

  /** The stream breaks and no new connection works until `restore`. */
  sever(): void {
    this.blocked = true;
    for (const cut of this.cuts) cut.abort();
    this.cuts.clear();
  }

  restore(): void {
    this.blocked = false;
  }
}

interface Setup {
  manager: InstanceManager;
  store: SessionStore;
  connection: Connection;
  /** The provider check of SPEC-CFG-09 on the same connection and store. */
  providers: ProviderCheck;
  network: Network;
  mock: MockLlm;
  sandbox: Sandbox;
  /** Every line of the log at trace level. */
  lines: string[];
  /** A second client of the same instance: the TUI of SPEC-API-02 AC-2. */
  second: () => ApiClient;
  states: ConnectionState[];
  /** Every change of the connection state, with the time it was published. */
  transitions: { state: ConnectionState; at: number }[];
}

/**
 * The extension's own stack on one OpenCode: the instance manager with the real spawn code, the
 * connection, the store and the logger. Resolves when the connection is connected.
 */
async function connect(
  binary: string,
  version: string,
  // `mockKey: false` leaves the environment variable of the mock provider unset. `userConfig`
  // replaces the user config (`opencode.json`) the sandbox has: it gets the URL of the mock LLM.
  options: { mockKey?: boolean; userConfig?: (mockUrl: string) => Record<string, unknown> } = {},
): Promise<Setup> {
  const { mock, sandbox } = await prepare();
  const env: Record<string, string | undefined> = cliEnvironment(sandbox);
  if (options.mockKey === false) delete env[KEY_VARIABLE];
  if (options.userConfig) {
    mkdirSync(join(sandbox.config, 'opencode'), { recursive: true });
    writeFileSync(
      join(sandbox.config, 'opencode', 'opencode.json'),
      JSON.stringify(options.userConfig(mock.url)),
    );
  }
  const lines: string[] = [];
  const logger = new Logger({
    trace: (m) => lines.push(`trace ${m}`),
    debug: (m) => lines.push(`debug ${m}`),
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  });
  const db = join(sandbox.root, 'storage', 'opencode.db');
  mkdirSync(join(db, '..'), { recursive: true });
  const manager = new InstanceManager({
    isTrusted: () => true,
    check: () =>
      Promise.resolve({ ok: true, path: binary, shell: false, version, verdict: 'supported' }),
    spawn: (checked, signal) => {
      const password = `pw-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
      logger.addSecret(password);
      return spawnInstance({
        binary: checked,
        cwd: sandbox.work,
        db,
        env,
        logLevel: 'INFO',
        password,
        signal,
      });
    },
    log: logger,
  });
  const store = new SessionStore(logger);
  const network = new Network();
  const connection = new Connection({ source: manager, store, log: logger, fetch: network.fetch });
  const states: ConnectionState[] = [];
  const transitions: { state: ConnectionState; at: number }[] = [];
  connection.onDidChangeState((status) => {
    if (states.at(-1) === status.state) return;
    states.push(status.state);
    transitions.push({ state: status.state, at: Date.now() });
  });
  const providers = new ProviderCheck({
    connection,
    store,
    directory: () => sandbox.work,
    log: logger,
  });
  closers.push(async () => {
    providers.dispose();
    connection.dispose();
    await manager.dispose();
  });
  await manager.start();
  await until('the connection is connected', () => connection.state === 'connected');
  return {
    manager,
    store,
    connection,
    providers,
    network,
    mock,
    sandbox,
    lines,
    states,
    transitions,
    second: () => {
      const instance = manager.instance;
      if (!instance) throw new Error('no instance');
      return new ApiClient({ origin: instance.url, authorization: instance.authorization });
    },
  };
}

/** A session through the connection's own client. */
async function newSession(setup: Setup): Promise<string> {
  const created = await setup.connection.client?.createSession({
    location: { directory: setup.sandbox.work },
  });
  const id = created?.id;
  if (typeof id !== 'string') throw new Error('no session created');
  await until('the store knows the session', () => setup.store.session(id) !== undefined);
  return id;
}

const idle = (setup: Setup, id: string) => () =>
  setup.store.serverStatus(id) === 'idle' && setup.store.session(id)?.outcome !== undefined;

const lastAssistant = (setup: Setup, id: string): AssistantMessage => {
  const message = setup.store.messages(id).findLast((entry) => entry.kind === 'assistant');
  if (message?.kind !== 'assistant') throw new Error('no answer');
  return message;
};

describe.each(TARGETS)('OpenCode $version: client, stream and store', ({ binary, version }) => {
  it('reduces a full turn to the expected store state, and logs no prompt text (SPEC-API-03, SPEC-PLAT-04 AC-1)', async () => {
    const setup = await connect(binary, version);
    const { store, mock, connection } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    mock.script({
      kind: 'text',
      when: fromUser('HELLO'),
      reasoning: 'Thinking.',
      text: 'Hello there.',
    });
    await connection.client?.prompt(id, { text: 'HELLO secret plan' });
    await until('the turn ended', idle(setup, id));

    expect(store.session(id)).toMatchObject({
      id,
      title: TITLE,
      directory: setup.sandbox.work,
      outcome: 'succeeded',
      // The title request is billed to the session too (spike F4).
      tokens: { input: 2 * USAGE.prompt_tokens, output: 2 * USAGE.completion_tokens },
    });
    const messages = store.messages(id);
    expect(messages.map((message) => message.kind)).toEqual(['user', 'assistant']);
    expect(messages[0]).toMatchObject({ kind: 'user', text: 'HELLO secret plan' });
    expect(lastAssistant(setup, id)).toMatchObject({
      agent: 'build',
      model: { id: MODEL, providerID: PROVIDER },
      finish: 'stop',
      complete: true,
      incomplete: false,
      tokens: { input: USAGE.prompt_tokens, output: USAGE.completion_tokens },
      parts: [
        { kind: 'reasoning', ordinal: 0, text: 'Thinking.', state: 'done' },
        { kind: 'text', ordinal: 0, text: 'Hello there.', state: 'done' },
      ],
    });
    expect(store.displayStatus(id)).toBe('done');
    store.markSeen(id);
    expect(store.displayStatus(id)).toBe('idle');

    // What the events built is what the durable history says.
    const live = JSON.stringify(
      store
        .messages(id)
        .map((message) => (message.kind === 'assistant' ? message.parts : message.id)),
    );
    await connection.loadHistory(id);
    const durable = store.messages(id);
    expect(durable.map((message) => message.kind)).toEqual(['user', 'assistant', 'other']);
    expect(
      JSON.stringify(
        durable
          .slice(0, 2)
          .map((message) => (message.kind === 'assistant' ? message.parts : message.id)),
      ),
    ).toBe(live);

    const log = setup.lines.join('\n');
    expect(log).toContain('debug POST /api/session/');
    expect(log).toContain('trace event session.text.delta');
    expect(log).not.toContain('secret plan');
    expect(log).not.toMatch(/Basic [A-Za-z0-9+/=]{8,}/);
    // Every event of a real turn is understood or ignored, and none is dropped.
    expect(log).not.toContain('warn Dropped');
    const ignored = setup.lines.filter((line) => line.startsWith('debug Ignored events'));
    expect(new Set(ignored).size).toBe(ignored.length);
  });

  it('keeps no messages of a session without an editor, and loads its history, marked as having a gap, when the editor opens mid-turn', async () => {
    const setup = await connect(binary, version);
    const { store, mock, connection } = setup;
    const id = await newSession(setup);
    mock.script({ kind: 'partial', when: fromUser('MID'), text: 'Streaming now' });
    await connection.client?.prompt(id, { text: 'MID' });
    await until('the turn works', () => store.serverStatus(id) === 'busy');
    await until('the model got the request', () => mock.turns().some(fromUser('MID')));
    await sleep(300);
    // Status, record and display status are there, messages are not kept.
    expect(store.displayStatus(id)).toBe('working');
    expect(store.messages(id)).toEqual([]);
    store.registerOpenSessions(() => [id]);
    await connection.loadHistory(id);
    const messages = store.messages(id);
    expect(messages.map((message) => message.kind)).toEqual(['user', 'assistant']);
    // What streamed before the editor opened is not in the history yet: the part says so.
    expect(lastAssistant(setup, id).parts).toMatchObject([
      { kind: 'text', state: 'streaming', gap: true },
    ]);
    mock.release();
    await until('the turn ended', idle(setup, id));
  });

  it('shows a rename by a second client within 1 s (SPEC-API-02 AC-2)', async () => {
    const setup = await connect(binary, version);
    const id = await newSession(setup);
    await setup.second().updateSession(id, { title: 'Renamed by the TUI' });
    // The second client's round trip is not part of it: the 1 s run from the answer to the PATCH.
    const started = Date.now();
    await until(
      'the new title shows',
      () => setup.store.session(id)?.title === 'Renamed by the TUI',
      1000,
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('streams three sessions independently (SPEC-API-07 AC-1)', async () => {
    const setup = await connect(binary, version);
    const { store, mock, connection } = setup;
    const [one, two, three] = [
      await newSession(setup),
      await newSession(setup),
      await newSession(setup),
    ] as [string, string, string];
    store.registerOpenSessions(() => [one, two, three]);
    mock.script(
      { kind: 'partial', when: fromUser('ONE'), text: 'First half' },
      { kind: 'text', when: fromUser('TWO'), text: 'Second answer' },
      { kind: 'text', when: fromUser('THREE'), text: 'Third answer' },
    );
    await connection.client?.prompt(one, { text: 'ONE' });
    await until('the first answer streams', () => {
      const message = store.messages(one).findLast((entry) => entry.kind === 'assistant');
      return (
        message?.kind === 'assistant' &&
        message.parts.some((part) => part.kind === 'text' && part.text === 'First half')
      );
    });
    await Promise.all([
      connection.client?.prompt(two, { text: 'TWO' }),
      connection.client?.prompt(three, { text: 'THREE' }),
    ]);
    await until('the other two ended', () => idle(setup, two)() && idle(setup, three)());
    expect(store.serverStatus(one)).toBe('busy');
    expect(store.displayStatus(one)).toBe('working');
    expect(store.workingSessions()).toEqual([one]);
    for (const [session, text] of [
      [two, 'Second answer'],
      [three, 'Third answer'],
    ] as const) {
      expect(lastAssistant(setup, session).parts).toEqual([
        { kind: 'text', ordinal: 0, text, state: 'done' },
      ]);
      expect(store.displayStatus(session)).toBe('done');
    }
    expect(lastAssistant(setup, one).parts).toEqual([
      { kind: 'text', ordinal: 0, text: 'First half', state: 'streaming' },
    ]);
    mock.release();
    await until('the first session ended too', idle(setup, one));
  });

  it('holds a pending permission as waiting for permission and withdraws it when it is answered elsewhere (SPEC-API-06 AC-1, SPEC-API-05 AC-2)', async () => {
    const setup = await connect(binary, version);
    const { store, mock, network, connection } = setup;
    writeEnv(setup.sandbox);
    const id = await newSession(setup);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('SECRET'), notAfterTool),
        calls: [{ name: 'read', args: { path: '.env' } }],
      },
      { kind: 'text', when: both(fromUser('SECRET'), afterTool), text: 'Done.' },
    );
    await connection.client?.prompt(id, { text: 'SECRET' });
    await until('the request is pending', () => store.permissions(id).length === 1);
    expect(store.permissions(id)[0]).toMatchObject({ action: 'read', resources: ['.env'] });
    expect(store.displayStatus(id)).toBe('waiting-permission');
    // The turn still runs: it counts as working and as waiting.
    expect(store.workingSessions()).toEqual([id]);
    expect(store.waitingSessions()).toEqual([id]);

    // The connection drops; another client answers; the resync finds the request gone.
    network.sever();
    await until('the connection notices', () => connection.state === 'connecting');
    const request = store.permissions(id)[0];
    await setup
      .second()
      .request('POST', `/api/session/${id}/permission/${request?.id ?? ''}/reply`, {
        body: { decision: 'once' },
      });
    await eventually('the turn ended without us', async () =>
      Object.keys(await setup.second().activeSessions()).length === 0 ? true : undefined,
    );
    network.restore();
    connection.retry();
    await until('the connection is back', () => connection.state === 'connected');
    expect(store.permissions()).toEqual([]);
    await until('the turn is over in the store', idle(setup, id));
    expect(store.displayStatus(id)).toBe('done');
  });

  it('shows the final answer of a turn that ended during a disconnect (SPEC-API-05 AC-3)', async () => {
    const setup = await connect(binary, version);
    const { store, mock, network, connection } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    mock.script({ kind: 'text', when: fromUser('LATER'), text: 'The final answer.' });
    network.sever();
    await until('the connection notices', () => connection.state === 'connecting');
    // Another client runs the turn while we are away.
    await setup.second().prompt(id, { text: 'LATER' });
    await eventually('the turn ended', async () =>
      (await setup.second().messages(id)).some((message) => message.type === 'idle')
        ? true
        : undefined,
    );
    expect(store.messages(id)).toEqual([]);
    network.restore();
    connection.retry();
    await until('the connection is back', () => connection.state === 'connected');
    expect(store.session(id)?.outcome).toBe('succeeded');
    expect(lastAssistant(setup, id)).toMatchObject({
      complete: true,
      parts: [{ kind: 'text', text: 'The final answer.', state: 'done' }],
    });
    expect(store.messages(id)[0]).toMatchObject({ kind: 'user', text: 'LATER' });
  });

  it('keeps the half answer, marked incomplete, when OpenCode is killed, and shows connecting within 1 s (SPEC-API-09 AC-1, SPEC-INST-06 AC-1)', async () => {
    const setup = await connect(binary, version);
    const { store, mock, connection, manager } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    mock.script({
      kind: 'partial',
      when: fromUser('KILL'),
      reasoning: 'Half thought.',
      text: 'Half answer',
    });
    await connection.client?.prompt(id, { text: 'KILL' });
    await until('the half answer streams', () =>
      lastAssistantText(setup, id).includes('Half answer'),
    );
    const title = store.session(id)?.title;
    expect(title).toBe(TITLE);
    const first = manager.instance;
    if (!first?.pid) throw new Error('no instance');

    process.kill(first.pid, 'SIGKILL');
    await first.exited;
    const exitedAt = Date.now();
    // A slow runner gets time to notice, but the state change itself must be within 1 s of the
    // process end (SPEC-SES-03 AC-2): the stream breaks with the process.
    await until('the connection shows connecting', () => connection.state !== 'connected', 10_000);
    expect(connection.state).toBe('connecting');
    const changedAt = setup.transitions.findLast((entry) => entry.state === 'connecting')?.at;
    expect((changedAt ?? Infinity) - exitedAt).toBeLessThan(1000);
    // The stream ends first; the instance manager reports the exit a moment later.
    await until(
      'the end of the instance reaches the store',
      () => store.serverStatus(id) === 'idle',
      1000,
    );
    expect(lastAssistant(setup, id)).toMatchObject({ incomplete: true });

    // The manager starts a new process (SPEC-INST-06); the connection follows and resyncs.
    await until(
      'the connection is connected again',
      () => connection.state === 'connected',
      30_000,
    );
    expect(manager.instance).not.toBe(first);
    expect(manager.instance?.pid).not.toBe(first.pid);
    expect(store.session(id)?.title).toBe(title);
    expect(store.sessions().map((session) => session.id)).toEqual([id]);
    expect(store.serverStatus(id)).toBe('idle');
    const half = lastAssistant(setup, id);
    expect(half.incomplete).toBe(true);
    expect(half.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'reasoning', text: 'Half thought.', state: 'incomplete' }),
        expect.objectContaining({ kind: 'text', text: 'Half answer', state: 'incomplete' }),
      ]),
    );
    // Nothing resumes the old turn; a new message ends the note (SPEC-API-09).
    expect(await connection.client?.activeSessions()).toEqual({});
    mock.script({ kind: 'text', when: fromUser('AGAIN'), text: 'Fresh answer.' });
    await connection.client?.prompt(id, { text: 'AGAIN' });
    await until('the new turn ended', idle(setup, id));
    expect(store.messages(id).filter((m) => m.kind === 'assistant' && m.incomplete)).toEqual([]);
  });

  it('has the same sessions in the store after a restart as before it (SPEC-SES-03 AC-2, SPEC-INST-06 AC-1)', async () => {
    const setup = await connect(binary, version);
    const ids = [await newSession(setup), await newSession(setup)];
    const first = setup.manager.instance;
    if (!first?.pid) throw new Error('no instance');
    const states = setup.states.length;
    process.kill(first.pid, 'SIGKILL');
    await until('connecting', () => setup.connection.state === 'connecting', 10_000);
    await until('connected again', () => setup.connection.state === 'connected', 30_000);
    expect(setup.states.slice(states)).toEqual(['connecting', 'connected']);
    expect(
      setup.store
        .sessions()
        .map((session) => session.id)
        .sort(),
    ).toEqual([...ids].sort());
  });
});

function lastAssistantText(setup: Setup, id: string): string {
  const message = setup.store.messages(id).findLast((entry) => entry.kind === 'assistant');
  return message?.kind === 'assistant'
    ? message.parts.map((part) => ('text' in part ? part.text : '')).join('')
    : '';
}

/** A `.env` in the workspace: reading it asks for a permission (2.4.x). */
function writeEnv(sandbox: Sandbox): void {
  writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
}

describe.each(TARGETS)('OpenCode $version: Sessions view', ({ binary, version }) => {
  const rowsOf = (setup: Setup, root: string) =>
    sessionRows(setup.store, { root, now: Date.now(), language: 'en', t: format });

  it('New session creates a session in the session root folder that appears in the store and in the rows (SPEC-SES-02 AC-1, SPEC-INST-12)', async () => {
    const setup = await connect(binary, version);
    const { client } = setup.connection;
    if (!client) throw new Error('no client');
    const created = await createSession(client, setup.sandbox.work);
    if (!created.ok) throw new Error(`${created.type}: ${created.message}`);
    await until('the store knows the session', () => setup.store.session(created.id) !== undefined);
    expect(setup.store.session(created.id)).toMatchObject({
      id: created.id,
      directory: setup.sandbox.work,
    });
    expect(rowsOf(setup, setup.sandbox.work).map((row) => [row.id, row.status])).toEqual([
      [created.id, 'idle'],
    ]);

    // A session in another folder is the same database's, but not this folder's (SPEC-INST-12).
    const other = join(setup.sandbox.root, 'other');
    mkdirSync(other);
    const elsewhere = await createSession(client, other);
    if (!elsewhere.ok) throw new Error(`${elsewhere.type}: ${elsewhere.message}`);
    await until('the store knows it', () => setup.store.session(elsewhere.id) !== undefined);
    expect(rowsOf(setup, setup.sandbox.work).map((row) => row.id)).toEqual([created.id]);
    expect(rowsOf(setup, other).map((row) => row.id)).toEqual([elsewhere.id]);
  });

  it('reports a refused New session with the error type and message of OpenCode (overview §6)', async () => {
    const setup = await connect(binary, version);
    const { client } = setup.connection;
    if (!client) throw new Error('no client');
    // An empty folder is no location: OpenCode refuses, and the command shows what it said.
    const refused = await createSession(client, '');
    expect(refused).toMatchObject({ ok: false, type: expect.any(String) as string });
    if (refused.ok) throw new Error('OpenCode accepted an empty directory');
    expect(refused.type).not.toBe('');
    expect(refused.message).not.toBe('');
    // Nothing was created.
    expect(setup.store.sessions()).toEqual([]);
  });

  // SPEC-CFG-09, probed with the mock LLM and without a network (2.4.1–2.4.3 all show the same):
  // `/api/provider` lists the active providers, all `enabled`; only a key in an environment
  // variable or a stored login is a connection of the integration. The built-in `opencode` provider
  // is listed from the bundled catalog, so no case needs the network.
  // The catalog of a location settles in stages: first nothing, then (about 60 to 150 ms later,
  // seen on 2.4.1 under load) the built-in `opencode` provider although the config disables it,
  // then the final lists. The check can say "ok" on such a stage, so a test that looks at the
  // catalog waits until it is the one it expects, polling with a bound, and does not read once.
  type Catalog = NonNullable<Awaited<ReturnType<ApiClient['catalog']>>>;
  const settled = async (setup: Setup, ready: (catalog: Catalog) => boolean): Promise<Catalog> =>
    eventually('the catalog has settled', async () => {
      const catalog = await setup.connection.client?.catalog(setup.sandbox.work);
      return catalog && ready(catalog) ? catalog : undefined;
    });
  const providerIDs = (catalog: Catalog) => catalog.providers.map((provider) => provider.id);
  const recordOf = (catalog: Catalog, id: string) => ({
    provider: catalog.providers.find((provider) => provider.id === id),
    connections: catalog.integrations.find((integration) => integration.id === id)?.connections,
    models: catalog.models.filter((model) => model.providerID === id),
  });
  const PROBE_MODEL = {
    name: 'M',
    cost: { input: 1, output: 2 },
    limit: { context: 1000, output: 100 },
  };
  const probeProvider = (extra: Record<string, unknown>) => ({
    name: 'Probe',
    package: '@opencode/ai/providers/openai-compatible',
    models: { m: PROBE_MODEL },
    ...extra,
  });

  it('SPEC-CFG-09 (a): a key in an environment variable is a connection, so the check is ok', async () => {
    const setup = await connect(binary, version);
    await until('the provider check is ok', () => setup.providers.state === 'ok');
    expect(
      welcomeState({
        status: setup.connection.status,
        instance: setup.manager.state,
        provider: setup.providers.state,
        rows: 0,
      }),
    ).toBe('empty');
    const catalog = await settled(setup, (found) => {
      const { connections } = recordOf(found, PROVIDER);
      return Array.isArray(connections) && connections.length === 1;
    });
    const { connections, models } = recordOf(catalog, PROVIDER);
    expect(connections).toEqual([{ type: 'env', name: KEY_VARIABLE }]);
    expect(models).toEqual(expect.arrayContaining([expect.objectContaining({ id: MODEL })]));
    expect(judgeCatalog(catalog)).toBe('ok');
  });

  // The free provider is disabled in these cases, so that rule (c) alone makes the check ok.
  it.each([
    [
      'a provider of the config whose key variable is unset',
      (url: string) => probeProvider({ env: [KEY_VARIABLE], settings: { baseURL: url } }),
    ],
    [
      'a keyless provider of the config with only a baseURL (a local model)',
      (url: string) => probeProvider({ settings: { baseURL: url } }),
    ],
    [
      'a provider of the config with an API key in `settings`',
      (url: string) => probeProvider({ settings: { baseURL: url, apiKey: 'dummy-not-a-key' } }),
    ],
    [
      'a provider of the config with an API key in `options`',
      (url: string) => probeProvider({ options: { baseURL: url, apiKey: 'dummy-not-a-key' } }),
    ],
  ])(
    'SPEC-CFG-09 (c): %s is listed as enabled without a connection, so the check is ok',
    async (_name, provider) => {
      const setup = await connect(binary, version, {
        mockKey: false,
        userConfig: (url) => ({
          disabled_providers: ['opencode'],
          providers: { probe: provider(url) },
        }),
      });
      // Not "the check is ok" alone: it can be ok on the stage that still lists `opencode`.
      const catalog = await settled(setup, (found) => providerIDs(found).join() === 'probe');
      const { provider: listed, connections, models } = recordOf(catalog, 'probe');
      expect(listed).toMatchObject({ id: 'probe', activation: 'enabled' });
      // No login of any kind: the rule that counts it is "OpenCode reports it enabled".
      expect(connections ?? []).toEqual([]);
      expect(models.length).toBe(1);
      expect(judgeCatalog(catalog)).toBe('ok');
      await until('the provider check is ok', () => setup.providers.state === 'ok');
    },
  );

  it('SPEC-CFG-09 (b): the free built-in provider with nothing configured is listed offline, so the check is ok', async () => {
    const setup = await connect(binary, version, { mockKey: false, userConfig: () => ({}) });
    const catalog = await settled(setup, (found) => providerIDs(found).includes('opencode'));
    const { provider, connections, models } = recordOf(catalog, 'opencode');
    expect(provider).toMatchObject({ id: 'opencode', activation: 'enabled' });
    expect(connections ?? []).toEqual([]);
    expect(models.length).toBeGreaterThan(0);
    // Nothing else is listed: no provider of the config, no catalog provider without a login.
    expect(providerIDs(catalog)).toEqual(['opencode']);
    expect(judgeCatalog(catalog)).toBe('ok');
    await until('the provider check is ok', () => setup.providers.state === 'ok');
  });

  it('SPEC-CFG-09: with the free provider disabled and nothing else configured the catalog stays empty, so the check stays unknown and shows no hint', async () => {
    const setup = await connect(binary, version, {
      mockKey: false,
      userConfig: () => ({ disabled_providers: ['opencode'] }),
    });
    // Read again after 1, 2 and 4 s, then it is `unknown`: an empty catalog looks like one that
    // has not loaded (SPEC-CFG-09), and nothing is blocked.
    await until('the provider check gave up', () => setup.providers.state === 'unknown', 30_000);
    // The catalog passes a stage that still lists the disabled `opencode` provider (see
    // `settled`): wait for the final, empty lists, and for the check to end on `unknown` again.
    const catalog = await settled(
      setup,
      (found) => found.providers.length === 0 && found.models.length === 0,
    );
    expect(judgeCatalog(catalog)).toBe('loading');
    await until(
      'the provider check ends unknown',
      () => setup.providers.state === 'unknown',
      30_000,
    );
  });
});
