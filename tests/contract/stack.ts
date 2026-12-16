// The extension's own stack on one OpenCode for the contract tests: the instance manager with the
// real spawn code, the connection, the session store, the provider check and the logger, with
// nothing faked but the model and the network cuts the tests make on purpose.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiClient } from '../../src/api/client';
import { Connection, type ConnectionState } from '../../src/api/connection';
import { ProviderCheck } from '../../src/api/providers';
import { modelLimits } from '../../src/store/model';
import {
  ChatActionRunner,
  type ContextPreparer,
  type ContextRestorer,
} from '../../src/chat/actions';
import { InstanceManager } from '../../src/instance/manager';
import { spawnInstance } from '../../src/instance/process';
import { type Persisted, SessionRecovery } from '../../src/instance/recovery';
import { Logger, type LogSink, serverLineLevel } from '../../src/log/logger';
import { type LogRing, teeSink } from '../../src/log/ring';
import type { AssistantMessage } from '../../src/store/model';
import { RevertGate } from '../../src/review/revertGate';
import { SessionStore } from '../../src/store/store';
import {
  assertBackstop,
  assertMockOnly,
  cliEnvironment,
  KEY_VARIABLE,
  prepare,
  PROVIDER,
  type Sandbox,
  sleep,
} from './harness';
import type { MockLlm } from './mock-llm';
import { format } from '../unit/l10n-format';

const closers: (() => Promise<void> | void)[] = [];
/** The guard of each stack of the test, run by `closeStacks` (#404). */
const guards: (() => string | undefined)[] = [];

/**
 * Ends every stack of the test: call it in `afterEach`, before `cleanUp`. Then fails the test if a
 * stack has an answer the mock LLM did not serve (#404).
 */
export async function closeStacks(): Promise<void> {
  const found = guards.splice(0).flatMap((guard) => guard() ?? []);
  for (const close of closers.splice(0).reverse()) await close();
  if (found.length > 0) throw new Error(found.join('\n'));
}

/**
 * The check of one stack against its mock LLM (#404), on what the store holds: every answer is of
 * the mock provider, and there are no more finished answers (steps) than model requests the mock
 * served. A stack without the mock has no answer at all.
 */
function stackGuard(store: SessionStore, mock: MockLlm, withoutMock: boolean) {
  return (): string | undefined => {
    const answers = store
      .sessions()
      .flatMap((session) => store.messages(session.id))
      .filter((message) => message.kind === 'assistant');
    if (withoutMock && answers.length > 0) {
      return `#404 guard: a stack without the mock LLM has ${String(answers.length)} answers`;
    }
    const other = answers.find(
      (answer) => answer.model !== undefined && answer.model.providerID !== PROVIDER,
    );
    if (other) {
      return `#404 guard: an answer of the provider ${other.model?.providerID ?? '?'}, not the mock`;
    }
    const finished = answers.filter((answer) => answer.complete && !answer.error).length;
    if (finished > mock.served()) {
      return (
        `#404 guard: ${String(finished)} finished answers, but the mock LLM served ` +
        `${String(mock.served())} model requests: another provider answered`
      );
    }
    return undefined;
  };
}

/** Polls `check` every 20 ms until it is true. Resolves the milliseconds it took. */
export async function until(what: string, check: () => boolean, ms = 20_000): Promise<number> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`waited ${String(ms)} ms, but: ${what}`);
    await sleep(20);
  }
  return Date.now() - started;
}

/** `fetch` with a switch: cut every open event stream, and refuse new connections while blocked. */
export class Network {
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

export interface Setup {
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
  /** Interrupted sessions and the session side of Stop and Restart (SPEC-INST-07, -08). */
  recovery: SessionRecovery;
  /**
   * Replaces the recovery with one whose stored sets are empty, as after a crash that lost the
   * last writes: only the fallback check of SPEC-INST-07 is left.
   */
  forgetStoredSets: () => void;
  /** The revert calls on their way: give it to the planner, so that a send waits (#354). */
  revertGate: RevertGate;
  /** Send, Stop, Retry and Continue, as the chat editors run them. */
  actions: ChatActionRunner;
  /** The logger's redaction, with the instance passwords (the bug report, #431). */
  redact: (text: string) => string;
}

/** A workspace state value in memory. */
class Memory<T> implements Persisted<T> {
  value: T | undefined;
  load(): unknown {
    return this.value;
  }
  save(value: T | undefined): void {
    this.value = value;
  }
}

/**
 * The extension's own stack on one OpenCode: the instance manager with the real spawn code, the
 * connection, the store and the logger. Resolves when the connection is connected.
 */
export async function connect(
  binary: string,
  version: string,
  // `mockKey: false` leaves the environment variable of the mock provider unset. `userConfig`
  // replaces the user config (`opencode.json`) the sandbox has: it gets the URL of the mock LLM.
  // `config` adds to the sandbox's user config (permission rules, ...). `beforeStart` prepares the
  // workspace folder before OpenCode starts in it (a Git repository for the snapshots). `restore`
  // checks the chips Edit gives back (#194); the extension's check needs VS Code.
  options: {
    mockKey?: boolean;
    userConfig?: (mockUrl: string) => Record<string, unknown>;
    config?: Record<string, unknown>;
    beforeStart?: (sandbox: Sandbox) => void;
    restore?: ContextRestorer;
    /** `ActionDeps.context`: checks the chips of a send (the extension's check needs VS Code). */
    context?: ContextPreparer;
    /** Replaces variables of OpenCode's environment (a `git` that waits, #354). */
    env?: (sandbox: Sandbox) => Record<string, string | undefined>;
    /** `ActionDeps.revertWaitMs`: how long a send waits for a revert call. */
    revertWaitMs?: number;
    /**
     * A `userConfig` without the mock provider, for the checks of the provider catalog: they send
     * no prompt. The backstop stays on, and `closeStacks` fails the test if the stack has any
     * answer (#404). Without it, the start is refused unless the mock is the model.
     */
    withoutMock?: boolean;
    /**
     * The log tails of the bug report (NFR-REL-06, #431), filled as host.ts fills them at log level
     * trace: every line of the logger, and each server line redacted; OpenCode logs at `DEBUG`.
     */
    rings?: { extension: LogRing; server: LogRing };
    /** Added to the settings of the mock provider in the user config (the bug report, #431). */
    providerSettings?: Record<string, unknown>;
    /** The workspace folder under the sandbox root instead of `work` (a name with a space, #431). */
    workFolder?: string;
  } = {},
): Promise<Setup> {
  const { mock, sandbox } = await prepare({
    ...(options.config ? { config: options.config } : {}),
    ...(options.providerSettings ? { providerSettings: options.providerSettings } : {}),
  });
  if (options.workFolder !== undefined) {
    sandbox.work = join(sandbox.root, options.workFolder);
    mkdirSync(sandbox.work, { recursive: true });
  }
  const env: Record<string, string | undefined> = {
    ...cliEnvironment(sandbox),
    ...options.env?.(sandbox),
  };
  if (options.mockKey === false) delete env[KEY_VARIABLE];
  if (options.userConfig) {
    mkdirSync(join(sandbox.config, 'opencode'), { recursive: true });
    writeFileSync(
      join(sandbox.config, 'opencode', 'opencode.json'),
      JSON.stringify(options.userConfig(mock.url)),
    );
  }
  options.beforeStart?.(sandbox);
  // The checks of the harness's own starts, before this one, so a refused start sends nothing.
  assertBackstop(env);
  if (!options.withoutMock) assertMockOnly(sandbox, env);
  const lines: string[] = [];
  const sink: LogSink = {
    trace: (m) => lines.push(`trace ${m}`),
    debug: (m) => lines.push(`debug ${m}`),
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
  const { rings } = options;
  const logger = new Logger(rings ? teeSink(sink, rings.extension, () => 1) : sink);
  const db = join(sandbox.root, 'storage', 'opencode.db');
  mkdirSync(join(db, '..'), { recursive: true });
  // As host.ts: the recovery comes after the manager and the connection, which call it.
  const late: { recovery?: SessionRecovery; connection?: Connection } = {};
  const manager = new InstanceManager({
    beforeStop: async (instance) => {
      await late.recovery?.prepareStop(async (sessionID) => {
        const client = late.connection?.client;
        if (!client) throw new Error('not connected');
        await client.interrupt(sessionID);
      }, instance.exited);
    },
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
        logLevel: rings ? 'DEBUG' : 'INFO',
        password,
        signal,
        ...(rings
          ? {
              onLine: (line: string) =>
                rings.server.push(serverLineLevel(line), logger.redact(line)),
            }
          : {}),
      });
    },
    log: logger,
  });
  const store = new SessionStore(logger);
  guards.push(stackGuard(store, mock, options.withoutMock === true));
  const network = new Network();
  const connected = new Connection({
    source: manager,
    store,
    log: logger,
    fetch: network.fetch,
    afterSnapshot: (newInstance) => late.recovery?.afterSnapshot(newInstance),
  });
  // A new recovery with empty stored sets: a window whose last writes were lost.
  const newRecovery = () =>
    new SessionRecovery({
      store,
      source: manager,
      running: new Memory<string[]>(),
      stopped: new Memory<Record<string, number>>(),
      interrupted: new Memory<Record<string, number>>(),
      log: logger,
    });
  late.connection = connected;
  late.recovery = newRecovery();
  const revertGate = new RevertGate({ store, log: logger });
  const actions = new ChatActionRunner({
    store,
    client: () => (connected.state === 'connected' ? connected.client : undefined),
    log: logger,
    t: format,
    revertGate,
    ...(options.revertWaitMs === undefined ? {} : { revertWaitMs: options.revertWaitMs }),
    ...(options.restore ? { restore: options.restore } : {}),
    ...(options.context ? { context: options.context } : {}),
  });
  const states: ConnectionState[] = [];
  const transitions: { state: ConnectionState; at: number }[] = [];
  connected.onDidChangeState((status) => {
    if (states.at(-1) === status.state) return;
    states.push(status.state);
    transitions.push({ state: status.state, at: Date.now() });
  });
  const providers = new ProviderCheck({
    connection: connected,
    store,
    directory: () => sandbox.work,
    log: logger,
    // As the instance host does: the context windows of the models, for the usage indicator.
    onCatalog: (catalog) => store.setModelLimits(modelLimits(catalog.models)),
  });
  closers.push(async () => {
    providers.dispose();
    actions.dispose();
    connected.dispose();
    await late.recovery?.dispose();
    await manager.dispose();
  });
  await manager.start();
  await until('the connection is connected', () => connected.state === 'connected');
  return {
    manager,
    store,
    connection: connected,
    providers,
    network,
    mock,
    sandbox,
    lines,
    states,
    transitions,
    get recovery() {
      if (!late.recovery) throw new Error('no recovery');
      return late.recovery;
    },
    forgetStoredSets: () => {
      void late.recovery?.dispose();
      late.recovery = newRecovery();
    },
    revertGate,
    actions,
    redact: (text) => logger.redact(text),
    second: () => {
      const instance = manager.instance;
      if (!instance) throw new Error('no instance');
      return new ApiClient({ origin: instance.url, authorization: instance.authorization });
    },
  };
}

/** A session through the connection's own client. */
export async function newSession(setup: Setup): Promise<string> {
  const created = await setup.connection.client?.createSession({
    location: { directory: setup.sandbox.work },
  });
  const id = created?.id;
  if (typeof id !== 'string') throw new Error('no session created');
  await until('the store knows the session', () => setup.store.session(id) !== undefined);
  return id;
}

export const idle = (setup: Setup, id: string) => () =>
  setup.store.serverStatus(id) === 'idle' && setup.store.session(id)?.outcome !== undefined;

export const lastAssistant = (setup: Setup, id: string): AssistantMessage => {
  const message = setup.store.messages(id).findLast((entry) => entry.kind === 'assistant');
  if (message?.kind !== 'assistant') throw new Error('no answer');
  return message;
};
