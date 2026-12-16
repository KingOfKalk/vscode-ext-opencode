// The guard of the integration run against real providers (#411, the checks of #404), in the
// extension host: it reads the environment the OpenCode the extension started really has (Linux:
// `/proc/<pid>/environ`), and refuses to go on unless it has the backstop and pins the mock LLM.
// Then it watches the instance's event stream with the step guard of #404: a step on another
// provider, or a step that ended without a model request at the mock, is a violation. The password
// for the stream is the instance's own, from that environment; it stays in memory.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiClient } from '../../src/api/client';
import { SseParser } from '../../src/api/sse';
import { basicAuthorization } from '../../src/instance/process';
import { assertBackstop, assertMockOnly, type ConfigHome, StepGuard } from '../contract/guard';
import { FILES } from './shared.mjs';

/** An instance the "OpenCode" log names: "OpenCode X runs at <url> (pid N)" per start. */
export interface InstanceStart {
  url: string;
  pid: number;
}

/** The starts of the instance in an "OpenCode" log, each once, in order (SPEC-INST-03). */
export function instanceStarts(log: string): InstanceStart[] {
  const starts = new Map<number, InstanceStart>();
  for (const match of log.matchAll(
    / runs at (http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+) \(pid (\d+)\)/g,
  )) {
    const pid = Number(match[2]);
    if (!starts.has(pid)) starts.set(pid, { url: match[1]!, pid });
  }
  return [...starts.values()];
}

/** The variables of `/proc/<pid>/environ`: `NAME=value` entries, each ended by a NUL. */
export function parseEnviron(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of text.split('\0')) {
    const at = entry.indexOf('=');
    if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return env;
}

/**
 * Windows has one environment variable per name, whatever its case: the dump of the launcher has
 * each name as the process holds it (`Http_Proxy`), the backstop is checked by the names it sets.
 * Every variable is also found under its upper and its lower case name, unless one has it.
 */
export function withCaseVariants(env: Record<string, string>): Record<string, string> {
  const all = { ...env };
  for (const [name, value] of Object.entries(env)) {
    for (const variant of [name.toUpperCase(), name.toLowerCase()]) all[variant] ??= value;
  }
  return all;
}

/**
 * The environment the instance with `pid` got. From the file the launcher (hold.mjs) wrote into
 * the run directory `dir` before it started OpenCode, if there is one (macOS, Windows): the
 * environment of the launcher, which OpenCode inherits unchanged. Otherwise, on Linux, the
 * environment of the process itself (`/proc/<pid>/environ`). Throws where there is neither.
 */
export function instanceEnvironment(
  dir: string,
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const dump = join(dir, FILES.environ(pid));
  if (existsSync(dump)) {
    const env = JSON.parse(readFileSync(dump, 'utf8')) as Record<string, string>;
    return platform === 'win32' ? withCaseVariants(env) : env;
  }
  if (platform === 'linux')
    return parseEnviron(readFileSync(`/proc/${String(pid)}/environ`, 'utf8'));
  throw new Error(
    `no record of the environment of pid ${String(pid)} (${dump}): hold.mjs writes it`,
  );
}

/** An event of the stream, as far as the suite reads it. */
export interface StreamEvent {
  type: string;
  data?: {
    sessionID?: unknown;
    error?: { type?: unknown; message?: unknown };
  };
}

export interface GuardedInstance extends InstanceStart {
  /** The instance's API, with its password. */
  client: ApiClient;
  guard: StepGuard;
  /** Every event of the stream so far. */
  events: StreamEvent[];
}

/**
 * Checks the environment of a running instance and starts its guard. Throws, before anything is
 * sent to the instance, if the environment lacks the backstop (`assertBackstop`) or its config does
 * not pin the mock LLM (`assertMockOnly`; `home`: the isolated HOME of the run). `served`: the
 * model requests the mock has served so far. `environment`: the environment of the instance with
 * a PID (default: Linux's `/proc`; the suite passes `instanceEnvironment`).
 */
export async function guardInstance(
  start: InstanceStart,
  home: ConfigHome,
  served: () => number,
  environment: (pid: number) => Record<string, string> = (pid) =>
    parseEnviron(readFileSync(`/proc/${String(pid)}/environ`, 'utf8')),
): Promise<GuardedInstance> {
  const env = environment(start.pid);
  try {
    assertBackstop(env);
    assertMockOnly(home, env);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(`OpenCode (pid ${String(start.pid)}) gets nothing from the suite: ${why}`, {
      cause: error,
    });
  }
  const password = env.OPENCODE_PASSWORD;
  if (!password) throw new Error(`OpenCode (pid ${String(start.pid)}) has no OPENCODE_PASSWORD`);
  const client = new ApiClient({ origin: start.url, authorization: basicAuthorization(password) });
  const guard = new StepGuard({ served });
  const events: StreamEvent[] = [];
  // Resolves once the stream is open: every step from now on reaches the guard. It ends with the
  // instance.
  const body = await client.openEventStream(new AbortController().signal);
  void (async () => {
    const parser = new SseParser();
    const decoder = new TextDecoder();
    try {
      for await (const chunk of body) {
        for (const message of parser.push(decoder.decode(chunk, { stream: true }))) {
          let event: StreamEvent;
          try {
            event = JSON.parse(message.data) as StreamEvent;
          } catch {
            continue;
          }
          guard.see(event);
          events.push(event);
        }
      }
    } catch {
      // Closed, or the instance ended with VS Code.
    }
  })();
  return { ...start, client, guard, events };
}
