// Starts a released OpenCode binary the way the extension does (SPEC-INST-03): one private
// `serve --stdio --port 0` per test, a random password, its own database, isolated HOME and XDG
// directories, and the mock LLM as the only configured provider. Stopped by closing stdin.
//
// No test reaches a real provider (#404). Three layers: `assertMockOnly` refuses a start whose
// config does not pin the mock; the backstop (`BACKSTOP`) sends every request to a host other
// than the loopback names to a closed local port; a guard (`StepGuard`) fails the test when a
// step ended that the mock LLM did not serve. The pinned ripgrep of the run comes first on
// OpenCode's PATH (`openCodePath`), so OpenCode never needs to download one.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { inject } from 'vitest';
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
/** The mock LLM whose URL the sandbox's user config has (`prepare`, `writeUserConfig`). */
const mockOfSandbox = new WeakMap<Sandbox, MockLlm>();
/** The mock LLM of each instance the harness started: its turns must go there. */
const mockOfInstance = new WeakMap<Instance, MockLlm>();
/**
 * Steps a provider other than the mock may have served (#404): what the guard of each instance
 * found. `cleanUp` fails the test for them; the event streams of the instance reject at once.
 */
const violations: string[] = [];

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
  mockOfSandbox.set(sandbox, mock);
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

/**
 * The backstop against requests to real providers (#404): every OpenCode the tests start sends its
 * HTTP and HTTPS requests through this proxy, except those to the loopback names of `NO_PROXY` (the
 * mock LLM, the instance itself). Nothing listens on it, so a request to any other host fails with
 * a refused connection and does not leave the machine, even when a test misses the mock provider.
 * Defence in depth on top of the mock pin: it covers clients that honour these variables (OpenCode's
 * provider requests, tools that use them), not raw sockets. Port 2 is below 1024: no test server can get it (they listen on port 0, which takes a port of the
 * ephemeral range).
 */
export const BACKSTOP: Readonly<Record<string, string>> = Object.freeze({
  HTTP_PROXY: 'http://127.0.0.1:2',
  HTTPS_PROXY: 'http://127.0.0.1:2',
  http_proxy: 'http://127.0.0.1:2',
  https_proxy: 'http://127.0.0.1:2',
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
});

/** Throws unless OpenCode's environment `env` has the backstop of `BACKSTOP` unchanged. */
export function assertBackstop(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(BACKSTOP)) {
    if (env[key] !== value) {
      throw new Error(
        `refusing to start OpenCode: ${key} is ${JSON.stringify(env[key])}, not the backstop ${value} (#404)`,
      );
    }
  }
}

/**
 * OpenCode's PATH: the ripgrep of this run first (contract tests, `setup.ts`), so OpenCode does not
 * download one, which the backstop would block (#404); then the PATH of the test process.
 */
export function openCodePath(): string | undefined {
  const ripgrep: string | undefined = inject('ripgrep');
  const path = process.env.PATH;
  if (ripgrep === undefined) return path;
  return path ? `${ripgrep}${delimiter}${path}` : ripgrep;
}

/** The environment of the extension's spawn (SPEC-INST-03), isolated to the sandbox. */
function environment(sandbox: Sandbox, password: string, db: string | null) {
  const env: Record<string, string | undefined> = {
    PATH: openCodePath(),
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
    ...BACKSTOP,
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

const isObject = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** JSONC as JSON: comments outside strings removed, then commas before `}` or `]`. */
function withoutComments(text: string): string {
  let out = '';
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    if (char === '"') {
      // A string, escapes included, as it is.
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out += text.slice(at, end + 1);
      at = end;
    } else if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && text[at] !== '\n') at += 1;
      out += '\n';
    } else if (char === '/' && text[at + 1] === '*') {
      at = text.indexOf('*/', at + 2);
      if (at < 0) return '';
      at += 1;
    } else {
      out += char;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** The JSON (or JSONC) object of `text`, or undefined for anything else. */
function jsonObject(text: string | undefined): Record<string, any> | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(withoutComments(text));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A config layer that sets the mock as provider (on this machine) and a mock model as default. */
const pinsMock = (config: Record<string, any> | undefined): boolean =>
  typeof config?.model === 'string' &&
  config.model.startsWith(`${PROVIDER}/`) &&
  /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(
    String(config.providers?.[PROVIDER]?.settings?.baseURL ?? ''),
  );

/**
 * Throws unless the mock LLM is the model of the start: no test may reach another model (#389: a
 * probe that set OPENCODE_CONFIG_DIR hid the user config, and OpenCode's keyless default provider
 * answered). Either OPENCODE_CONFIG_CONTENT, the highest layer, pins the mock provider and a mock
 * model, or the sandbox's user config does and nothing hides it or ranks above it with a model:
 * no OPENCODE_CONFIG_DIR, no OPENCODE_CONFIG, HOME and XDG_CONFIG_HOME of the sandbox, and an
 * OPENCODE_CONFIG_CONTENT without `model` or providers. Runs before the spawn, so a refused start
 * sends nothing.
 */
export function assertMockOnly(sandbox: Sandbox, env: Record<string, string | undefined>): void {
  const content = jsonObject(env.OPENCODE_CONFIG_CONTENT);
  if (pinsMock(content)) return;
  const refuse = (why: string) => {
    throw new Error(
      `refusing to start OpenCode: ${why}; pin the mock provider and model in OPENCODE_CONFIG_CONTENT`,
    );
  };
  // A CONTENT that is no object OpenCode drops (P4 of probes-instructions.test.ts).
  for (const key of ['model', 'providers', 'disabled_providers', 'enabled_providers']) {
    if (content?.[key] !== undefined) refuse(`OPENCODE_CONFIG_CONTENT sets \`${key}\``);
  }
  for (const key of ['OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG']) {
    if (env[key] !== undefined) refuse(`${key} hides or outranks the user config`);
  }
  if (env.HOME !== sandbox.home) refuse('HOME is not the sandbox home');
  if (env.XDG_CONFIG_HOME !== sandbox.config) refuse('XDG_CONFIG_HOME is not the sandbox config');
  let user: Record<string, any> | undefined;
  try {
    user = jsonObject(readFileSync(join(sandbox.config, 'opencode', 'opencode.json'), 'utf8'));
  } catch {
    user = undefined;
  }
  if (!pinsMock(user)) refuse('the user config has no mock provider and mock model');
}

const LOOPBACK = /^https?:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?(\/|$)/;

/**
 * Throws unless OpenCode can reach no model but providers on this machine: the check of
 * `startWithoutMock`. OPENCODE_CONFIG_CONTENT, the highest layer, enables only providers it defines
 * itself, each with a loopback `baseURL`, and sets a model of one of them; no user or project config
 * and no OPENCODE_CONFIG_DIR or OPENCODE_CONFIG adds to it.
 */
export function assertLocalProvidersOnly(
  sandbox: Sandbox,
  env: Record<string, string | undefined>,
  cwd: string,
): void {
  const refuse = (why: string) => {
    throw new Error(`refusing to start OpenCode without the mock: ${why}`);
  };
  const content = jsonObject(env.OPENCODE_CONFIG_CONTENT);
  const enabled: unknown = content?.enabled_providers;
  if (!Array.isArray(enabled) || enabled.length === 0) {
    refuse('OPENCODE_CONFIG_CONTENT enables no list of providers (`enabled_providers`)');
  }
  for (const id of enabled as unknown[]) {
    const provider = content?.providers?.[String(id)];
    const baseURL = String(provider?.settings?.baseURL ?? provider?.options?.baseURL ?? '');
    if (!LOOPBACK.test(baseURL)) {
      refuse(`the enabled provider ${JSON.stringify(id)} has no loopback baseURL`);
    }
  }
  const model = String(content?.model ?? '');
  if (!(enabled as unknown[]).some((id) => model.startsWith(`${String(id)}/`))) {
    refuse('OPENCODE_CONFIG_CONTENT sets no model of an enabled provider');
  }
  for (const key of ['OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG']) {
    if (env[key] !== undefined) refuse(`${key} adds a config layer`);
  }
  if (env.HOME !== sandbox.home) refuse('HOME is not the sandbox home');
  if (env.XDG_CONFIG_HOME !== sandbox.config) refuse('XDG_CONFIG_HOME is not the sandbox config');
  for (const file of [
    join(sandbox.config, 'opencode', 'opencode.json'),
    join(sandbox.config, 'opencode', 'opencode.jsonc'),
    join(cwd, 'opencode.json'),
    join(cwd, 'opencode.jsonc'),
  ]) {
    if (existsSync(file)) refuse(`${file} adds a config layer`);
  }
}

export async function startOpencode(options: StartOptions): Promise<Instance> {
  return launch(options, (env) => assertMockOnly(options.sandbox, env));
}

/**
 * Starts OpenCode without the mock LLM, for the proof of the backstop (#404) only: every provider
 * it can use must be on this machine (`assertLocalProvidersOnly`), and the backstop stays on. Its
 * turns are guarded like those of `startOpencode`: none may end a step.
 */
export async function startWithoutMock(options: StartOptions): Promise<Instance> {
  return launch(options, (env) =>
    assertLocalProvidersOnly(options.sandbox, env, options.cwd ?? options.sandbox.work),
  );
}

async function launch(
  options: StartOptions,
  check: (env: Record<string, string | undefined>) => void,
): Promise<Instance> {
  const { binary, sandbox } = options;
  const password = randomBytes(32).toString('base64url');
  const db = options.db === undefined ? join(sandbox.root, 'ext.db') : options.db;
  mkdirSync(join(sandbox.root, 'tmp'), { recursive: true });
  const env = { ...environment(sandbox, password, db), ...options.env };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  // Both before the spawn, so a refused start sends nothing.
  assertBackstop(env);
  check(env);
  const mock = mockOfSandbox.get(sandbox);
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
  const guard = new StepGuard(mock);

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
      const stream = await connectEvents(url, authorization, guard);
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
  // Registered before the guard connects, so `cleanUp` stops it also when that fails.
  instances.add(instance);
  if (mock) mockOfInstance.set(instance, mock);
  // A stream of its own that checks every step against the mock, also when the test opens none.
  try {
    streams.add(await connectEvents(url, authorization, guard, true));
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  return instance;
}

/**
 * Checks the steps of one instance against its mock LLM (#404), on the events as they arrive: a
 * step must run on the mock provider, and every step that ended must have had a model request of
 * its own at the mock (`served` counts them when they arrive, before the answer, so before the step
 * can end). A step another provider served breaks one of the two. The first violation fails every
 * wait on the instance's event streams at once, and `cleanUp` fails the test.
 */
class StepGuard {
  violation: string | undefined;
  private ended = 0;
  private readonly wakers = new Set<() => void>();

  constructor(private readonly mock: MockLlm | undefined) {}

  onViolation(wake: () => void): void {
    this.wakers.add(wake);
  }

  see(event: OpenCodeEvent): void {
    if (this.violation !== undefined) return;
    const session = String(event.data?.sessionID ?? '?');
    if (event.type === 'session.step.started' && this.mock) {
      const provider: unknown = event.data?.model?.providerID;
      const name = typeof provider === 'string' ? provider : JSON.stringify(provider);
      if (provider !== undefined && provider !== PROVIDER) {
        this.fail(`a step of ${session} started on the provider ${name}, not the mock`);
      }
    } else if (event.type === 'session.step.ended') {
      this.ended += 1;
      const served = this.mock?.served() ?? 0;
      if (served < this.ended) {
        this.fail(
          `step ${String(this.ended)} of the instance ended (${session}), but the mock LLM served ` +
            `${String(served)} model requests: another provider answered`,
        );
      }
    }
  }

  private fail(why: string): void {
    this.violation = `#404 guard: ${why}`;
    violations.push(this.violation);
    for (const wake of this.wakers) wake();
  }
}

/**
 * A test-only switch: `CONTRACT_STREAM_DELAY_MS=300` hands every event to the test that many
 * milliseconds after it arrived, in order. The stream then reaches the test late, as it can on a
 * loaded machine (#41), so a check that counts from a stream position taken after an API call
 * fails every time instead of now and then. Run the contract tests with 300 and 1000 after a
 * change to them that touches the stream.
 */
const STREAM_DELAY_MS = Number(process.env.CONTRACT_STREAM_DELAY_MS) || 0;

/**
 * An event stream of the instance. The `guard` sees every event as it arrives; `guarding` marks
 * the instance's own stream that feeds it (the streams of the test only read its verdict).
 */
async function connectEvents(
  url: string,
  authorization: string,
  guard: StepGuard,
  guarding = false,
): Promise<EventStream> {
  const controller = new AbortController();
  // Only the answer has a deadline; the stream itself stays open.
  const timer = setTimeout(() => {
    controller.abort(new Error(`GET /api/event: no answer within ${String(READY_MS)} ms`));
  }, READY_MS);
  let response: Response;
  try {
    response = await fetch(`${url}/api/event`, {
      headers: { authorization, accept: 'text/event-stream' },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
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
          // As it arrives, never delayed: the guard compares it with the mock's count of now.
          if (guarding) guard.see(event);
          const deliver = () => {
            events.push(event);
            for (const wake of waiters) wake();
          };
          // Timers of one delay fire in the order they were set, so the order stays.
          if (STREAM_DELAY_MS > 0 && !guarding) setTimeout(deliver, STREAM_DELAY_MS);
          else deliver();
        }
      }
    } catch {
      // Aborted by close() or the server ended.
    }
  })();
  guard.onViolation(() => {
    for (const wake of waiters) wake();
  });
  return {
    events,
    close: () => controller.abort(),
    mark: () => events.length,
    waitFor: (what, match, { ms = 20_000, from = 0 } = {}) =>
      new Promise((resolve, reject) => {
        const check = () => {
          if (guard.violation !== undefined) {
            waiters.delete(check);
            clearTimeout(timer);
            reject(new Error(`${guard.violation}; while waiting for: ${what}`));
            return true;
          }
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

/**
 * Stops every instance and removes every sandbox of the test; call it in `afterEach`. Then fails
 * the test if a guard found a step that the mock LLM did not serve (#404).
 */
export async function cleanUp(): Promise<void> {
  await Promise.all([...instances].map((instance) => instance.stop(2000)));
  await Promise.all([...mocks].map((mock) => mock.close()));
  mocks.clear();
  for (const sandbox of sandboxes) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  sandboxes.clear();
  const found = violations.splice(0);
  if (found.length > 0) throw new Error(found.join('\n'));
}

/** What the guards found so far, emptied: for the test of the guard itself (backstop.test.ts). */
export function takeViolations(): string[] {
  return violations.splice(0);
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

/**
 * Sends a prompt and waits until the execution it starts has ended. A turn that succeeded with a
 * step that ended while the mock LLM served no request fails: another provider answered (#404).
 */
export async function runTurn(
  instance: Instance,
  stream: EventStream,
  sessionID: string,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<OpenCodeEvent> {
  const mock = mockOfInstance.get(instance);
  const served = mock?.served() ?? 0;
  const from = stream.mark();
  await prompt(instance, sessionID, { text, ...extra });
  const end = await executionEnd(stream, sessionID, { from });
  const steps = eventsOf(stream, sessionID, from).filter(
    (event) => event.type === 'session.step.ended',
  ).length;
  if (end.type === 'session.execution.succeeded' && steps > 0 && (mock?.served() ?? 0) === served) {
    throw new Error(
      `#404 guard: the turn of ${sessionID} ended ${String(steps)} steps, but the mock LLM served no request`,
    );
  }
  return end;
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
