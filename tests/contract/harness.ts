// Starts a released OpenCode binary the way the extension does (SPEC-INST-03): one private
// `serve --stdio --port 0` per test, a random password, its own database, isolated HOME and XDG
// directories, and the mock LLM as the only configured provider. Stopped by closing stdin.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { type MockLlm, startMockLlm } from './mock-llm';

export const PROVIDER = 'mock';
export const MODEL = 'mock-model';
/** The variable the mock provider reads its API key from; the mock ignores the value. */
export const KEY_VARIABLE = 'MOCK_LLM_API_KEY';

/** A directory with the isolated HOME, XDG directories and workspace of one or more instances. */
export interface Sandbox {
  root: string;
  home: string;
  /** The workspace folder the instances start in. */
  work: string;
  config: string;
  data: string;
  state: string;
  cache: string;
}

const sandboxes = new Set<Sandbox>();
const instances = new Set<Instance>();
const mocks = new Set<MockLlm>();

export function createSandbox(): Sandbox {
  // The real path: macOS links /var to /private/var, the Windows runner's temp has 8.3 short names.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'opencode-contract-')));
  const home = join(root, 'home');
  const sandbox = {
    root,
    home,
    work: join(root, 'work'),
    config: join(home, '.config'),
    data: join(home, '.local', 'share'),
    state: join(home, '.local', 'state'),
    cache: join(home, '.cache'),
  };
  for (const dir of [sandbox.work, sandbox.config, sandbox.data, sandbox.state, sandbox.cache]) {
    mkdirSync(dir, { recursive: true });
  }
  // TMPDIR (TEMP and TMP on Windows) of the environment below.
  mkdirSync(join(root, 'tmp'));
  if (process.platform === 'win32') {
    mkdirSync(join(home, 'AppData', 'Roaming'), { recursive: true });
    mkdirSync(join(home, 'AppData', 'Local'), { recursive: true });
  }
  sandboxes.add(sandbox);
  return sandbox;
}

/** The user config with the mock LLM as provider and default model, plus `extra` on top. */
export function writeUserConfig(
  sandbox: Sandbox,
  mock: MockLlm,
  extra: Record<string, unknown> = {},
  providerSettings: Record<string, unknown> = {},
): void {
  const dir = join(sandbox.config, 'opencode');
  mkdirSync(dir, { recursive: true });
  const config = {
    providers: {
      [PROVIDER]: {
        name: 'Mock LLM',
        env: [KEY_VARIABLE],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: mock.url, ...providerSettings },
        models: {
          [MODEL]: {
            name: 'Mock model',
            cost: { input: 1, output: 10 },
            limit: { context: 100_000, output: 4096 },
          },
        },
      },
    },
    model: `${PROVIDER}/${MODEL}`,
    ...extra,
  };
  writeFileSync(join(dir, 'opencode.json'), JSON.stringify(config, null, 2));
}

export interface StartOptions {
  binary: string;
  sandbox: Sandbox;
  /** Default: `ext.db` in the sandbox root, like the extension's own DB (SPEC-INST-03). */
  db?: string | null;
  /** Replaces variables of the default environment; `undefined` removes one. */
  env?: Record<string, string | undefined>;
  /** Added after `serve --stdio --port 0`. */
  args?: string[];
  cwd?: string;
}

export interface ApiResult<T = unknown> {
  status: number;
  body: T;
}

export interface Instance {
  url: string;
  password: string;
  db: string | null;
  child: ChildProcessWithoutNullStreams;
  /** Everything on stderr so far. */
  stderr: () => string;
  /** Stdout after the URL line. */
  stdout: () => string;
  api: <T = any>(method: string, path: string, body?: unknown) => Promise<ApiResult<T>>;
  events: () => Promise<EventStream>;
  /** Closes stdin (the lease) and waits for the exit; SIGKILL after `ms`. Resolves the exit code. */
  stop: (ms?: number) => Promise<number | null>;
  exited: Promise<number | null>;
}

export interface OpenCodeEvent {
  id?: string;
  type: string;
  data: any;
  [key: string]: unknown;
}

export interface EventStream {
  events: OpenCodeEvent[];
  /** The index of the next event, for `waitFor` and `since`. */
  mark: () => number;
  /**
   * Resolves the first event at or after index `from` (default 0, so also one already received)
   * that matches; rejects after `ms` (default 20 s).
   */
  waitFor: (
    what: string,
    match: (event: OpenCodeEvent) => boolean,
    options?: { ms?: number; from?: number },
  ) => Promise<OpenCodeEvent>;
  close: () => void;
}

const READY_MS = 15_000;

/** The environment of the extension's spawn (SPEC-INST-03), isolated to the sandbox. */
function environment(sandbox: Sandbox, password: string, db: string | null) {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: sandbox.home,
    XDG_CONFIG_HOME: sandbox.config,
    XDG_DATA_HOME: sandbox.data,
    XDG_STATE_HOME: sandbox.state,
    XDG_CACHE_HOME: sandbox.cache,
    TMPDIR: join(sandbox.root, 'tmp'),
    OPENCODE_PASSWORD: password,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    // No network: the model catalog bundled with the binary is enough for the mock provider.
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    [KEY_VARIABLE]: 'mock-key',
    ...(process.platform === 'win32' ? windowsEnvironment(sandbox) : {}),
  };
  if (db !== null) env.OPENCODE_DB = db;
  return env;
}

/**
 * What a Windows process needs besides PATH (sockets fail without `SystemRoot`, a `.cmd` needs
 * `ComSpec`), and the profile and temporary directories in the sandbox.
 */
function windowsEnvironment(sandbox: Sandbox): Record<string, string | undefined> {
  const tmp = join(sandbox.root, 'tmp');
  return {
    SystemRoot: process.env.SystemRoot,
    SystemDrive: process.env.SystemDrive,
    windir: process.env.windir,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE,
    NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS,
    USERPROFILE: sandbox.home,
    APPDATA: join(sandbox.home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(sandbox.home, 'AppData', 'Local'),
    TEMP: tmp,
    TMP: tmp,
  };
}

export async function startOpencode(options: StartOptions): Promise<Instance> {
  const { binary, sandbox } = options;
  const password = randomBytes(32).toString('base64url');
  const db = options.db === undefined ? join(sandbox.root, 'ext.db') : options.db;
  mkdirSync(join(sandbox.root, 'tmp'), { recursive: true });
  const env = { ...environment(sandbox, password, db), ...options.env };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const child = spawn(binary, ['serve', '--stdio', '--port', '0', ...(options.args ?? [])], {
    cwd: options.cwd ?? sandbox.work,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let stdout = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
  const lines = createInterface({ input: child.stdout });
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`no URL line within ${String(READY_MS)} ms; stderr:\n${stderr}`));
    }, READY_MS);
    lines.once('line', (line) => {
      clearTimeout(timer);
      try {
        resolve((JSON.parse(line) as { url: string }).url);
      } catch {
        reject(new Error(`first stdout line is no JSON: ${line}`));
      }
      lines.on('line', (rest) => {
        stdout += `${rest}\n`;
      });
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`exited with ${String(code)} before the URL line; stderr:\n${stderr}`));
    });
  });
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const streams = new Set<EventStream>();

  const instance: Instance = {
    url,
    password,
    db,
    child,
    stderr: () => stderr,
    stdout: () => stdout,
    exited,
    api: async (method, path, body) => {
      const response = await fetch(url + path, {
        method,
        headers: {
          authorization,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // Not JSON: the raw text.
      }
      return { status: response.status, body: parsed as any };
    },
    events: async () => {
      const stream = await connectEvents(url, authorization);
      streams.add(stream);
      return stream;
    },
    stop: async (ms = 5000) => {
      for (const stream of streams) stream.close();
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), ms);
      const code = await exited;
      clearTimeout(timer);
      instances.delete(instance);
      return code;
    },
  };
  instances.add(instance);
  return instance;
}

/**
 * A test-only switch: `CONTRACT_STREAM_DELAY_MS=300` hands every event to the test that many
 * milliseconds after it arrived, in order. The stream then reaches the test late, as it can on a
 * loaded machine (#41), so a check that counts from a stream position taken after an API call
 * fails every time instead of now and then. Run the contract tests with 300 and 1000 after a
 * change to them that touches the stream.
 */
const STREAM_DELAY_MS = Number(process.env.CONTRACT_STREAM_DELAY_MS) || 0;

async function connectEvents(url: string, authorization: string): Promise<EventStream> {
  const controller = new AbortController();
  const response = await fetch(`${url}/api/event`, {
    headers: { authorization, accept: 'text/event-stream' },
    signal: controller.signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`GET /api/event: HTTP ${String(response.status)}`);
  }
  const events: OpenCodeEvent[] = [];
  const waiters = new Set<() => void>();
  const body = response.body;
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of body) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (!data) continue;
          let event: OpenCodeEvent;
          try {
            event = JSON.parse(data) as OpenCodeEvent;
          } catch {
            event = { type: '(unparsed)', data };
          }
          const deliver = () => {
            events.push(event);
            for (const wake of waiters) wake();
          };
          // Timers of one delay fire in the order they were set, so the order stays.
          if (STREAM_DELAY_MS > 0) setTimeout(deliver, STREAM_DELAY_MS);
          else deliver();
        }
      }
    } catch {
      // Aborted by close() or the server ended.
    }
  })();
  return {
    events,
    close: () => controller.abort(),
    mark: () => events.length,
    waitFor: (what, match, { ms = 20_000, from = 0 } = {}) =>
      new Promise((resolve, reject) => {
        const check = () => {
          const found = events.slice(from).find(match);
          if (!found) return false;
          waiters.delete(check);
          clearTimeout(timer);
          resolve(found);
          return true;
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          const seen = [...new Set(events.map((event) => event.type))].join(', ');
          reject(new Error(`no event within ${String(ms)} ms: ${what}; seen types: ${seen}`));
        }, ms);
        if (!check()) waiters.add(check);
      }),
  };
}

/** Stops every instance and removes every sandbox of the test; call it in `afterEach`. */
export async function cleanUp(): Promise<void> {
  await Promise.all([...instances].map((instance) => instance.stop(2000)));
  await Promise.all([...mocks].map((mock) => mock.close()));
  mocks.clear();
  for (const sandbox of sandboxes) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  sandboxes.clear();
}

/** Polls `check` until it returns a value other than undefined. */
export async function eventually<T>(
  what: string,
  check: () => Promise<T | undefined> | T | undefined,
  ms = 20_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > end)
      throw new Error(`waited ${String(ms)} ms, but this did not happen: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A mock LLM and a sandbox whose user config points at it; both are cleaned up by `cleanUp`. */
export async function prepare(
  options: { config?: Record<string, unknown>; providerSettings?: Record<string, unknown> } = {},
): Promise<{ mock: MockLlm; sandbox: Sandbox }> {
  const mock = await startMockLlm();
  mocks.add(mock);
  const sandbox = createSandbox();
  writeUserConfig(sandbox, mock, options.config, options.providerSettings);
  return { mock, sandbox };
}

/** `POST /api/session` in `directory`; returns the session record. */
export async function createSession(
  instance: Instance,
  directory: string,
  extra: Record<string, unknown> = {},
): Promise<any> {
  const created = await instance.api('POST', '/api/session', { location: { directory }, ...extra });
  if (created.status !== 200) {
    throw new Error(
      `POST /api/session: HTTP ${String(created.status)} ${JSON.stringify(created.body)}`,
    );
  }
  return created.body.data;
}

/** `POST /api/session/{sessionID}/prompt`; returns the inbox item. */
export async function prompt(
  instance: Instance,
  sessionID: string,
  body: Record<string, unknown>,
): Promise<any> {
  const sent = await instance.api('POST', `/api/session/${sessionID}/prompt`, body);
  if (sent.status !== 200) {
    throw new Error(`POST prompt: HTTP ${String(sent.status)} ${JSON.stringify(sent.body)}`);
  }
  return sent.body.data;
}

const TERMINAL = /^session\.execution\.(succeeded|failed|interrupted)$/;

/** The next terminal execution event (succeeded, failed, interrupted) of a session. */
export function executionEnd(
  stream: EventStream,
  sessionID: string,
  options: { ms?: number; from?: number } = {},
): Promise<OpenCodeEvent> {
  return stream.waitFor(
    `the execution of ${sessionID} ends`,
    (event) => TERMINAL.test(event.type) && event.data?.sessionID === sessionID,
    options,
  );
}

/** Sends a prompt and waits until the execution it starts has ended. */
export async function runTurn(
  instance: Instance,
  stream: EventStream,
  sessionID: string,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<OpenCodeEvent> {
  const from = stream.mark();
  await prompt(instance, sessionID, { text, ...extra });
  return executionEnd(stream, sessionID, { from });
}

/** Events of one session, optionally from an index on. */
export function eventsOf(stream: EventStream, sessionID: string, from = 0): OpenCodeEvent[] {
  return stream.events.slice(from).filter((event) => event.data?.sessionID === sessionID);
}

/** Types of the events of one session, in order. */
export function typesOf(stream: EventStream, sessionID: string, from = 0): string[] {
  return eventsOf(stream, sessionID, from).map((event) => event.type);
}

/** The environment for running the OpenCode CLI against the sandbox (no password, no DB). */
export function cliEnvironment(sandbox: Sandbox): Record<string, string> {
  const env = environment(sandbox, '', null);
  delete env.OPENCODE_PASSWORD;
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}
