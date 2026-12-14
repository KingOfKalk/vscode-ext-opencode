// No test reaches a real provider (#404): the checks every start of OpenCode in the tests shares,
// without Vitest, so that the integration suite in the extension host bundles them too (#411).
// `assertMockOnly` refuses a start whose config does not pin the mock; the backstop (`BACKSTOP`)
// sends every request to a host other than the loopback names to a closed local port; a guard
// (`StepGuard`) fails when a step ended that the mock LLM did not serve.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROVIDER = 'mock';
export const MODEL = 'mock-model';
/** The variable the mock provider reads its API key from; the mock ignores the value. */
export const KEY_VARIABLE = 'MOCK_LLM_API_KEY';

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
export function jsonObject(text: string | undefined): Record<string, any> | undefined {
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

/** The isolated HOME of a start and its config directory (`XDG_CONFIG_HOME`). */
export interface ConfigHome {
  home: string;
  config: string;
}

/**
 * Throws unless the mock LLM is the model of the start: no test may reach another model (#389: a
 * probe that set OPENCODE_CONFIG_DIR hid the user config, and OpenCode's keyless default provider
 * answered). Either OPENCODE_CONFIG_CONTENT, the highest layer, pins the mock provider and a mock
 * model, or the sandbox's user config does and nothing hides it or ranks above it with a model:
 * no OPENCODE_CONFIG_DIR, no OPENCODE_CONFIG, HOME and XDG_CONFIG_HOME of the sandbox, and an
 * OPENCODE_CONFIG_CONTENT without `model` or providers. Runs before the spawn, so a refused start
 * sends nothing.
 */
export function assertMockOnly(sandbox: ConfigHome, env: Record<string, string | undefined>): void {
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

/** An event of OpenCode's event stream, as far as the guard reads it. */
export interface GuardedEvent {
  type: string;
  data?: any;
}

/**
 * Checks the steps of one instance against its mock LLM (#404), on the events as they arrive: a
 * step must run on the mock provider, and every step that ended must have had a model request of
 * its own at the mock (`served` counts them when they arrive, before the answer, so before the step
 * can end). A step another provider served breaks one of the two. The first violation is kept in
 * `violation` and handed to `report`; the guard checks nothing more until `take` clears it.
 */
export class StepGuard {
  violation: string | undefined;
  private ended = 0;
  private readonly wakers = new Set<() => void>();

  constructor(
    private readonly mock: { served(): number } | undefined,
    private readonly report: (violation: string) => void = () => {},
  ) {}

  onViolation(wake: () => void): void {
    this.wakers.add(wake);
  }

  see(event: GuardedEvent): void {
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

  /**
   * The violation found, cleared, so the guard checks the next steps again: for a test that makes
   * one on purpose (the proof of the backstop in the integration suite, #411).
   */
  take(): string | undefined {
    const found = this.violation;
    this.violation = undefined;
    return found;
  }

  private fail(why: string): void {
    this.violation = `#404 guard: ${why}`;
    this.report(this.violation);
    for (const wake of this.wakers) wake();
  }
}
