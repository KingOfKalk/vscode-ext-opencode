// The guard of the integration run against real providers (#411, the checks of #404), in the
// extension host: it reads the environment the OpenCode the extension started really has (Linux:
// `/proc/<pid>/environ`), and refuses to go on unless it has the backstop and pins the mock LLM.
// Then it watches the instance's event stream with the step guard of #404: a step on another
// provider, or a step that ended without a model request at the mock, is a violation. The password
// for the stream is the instance's own, from that environment; it stays in memory.
import { readFileSync } from 'node:fs';
import { ApiClient } from '../../src/api/client';
import { SseParser } from '../../src/api/sse';
import { basicAuthorization } from '../../src/instance/process';
import { assertBackstop, assertMockOnly, type ConfigHome, StepGuard } from '../contract/guard';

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
 * model requests the mock has served so far.
 */
export async function guardInstance(
  start: InstanceStart,
  home: ConfigHome,
  served: () => number,
): Promise<GuardedInstance> {
  const env = parseEnviron(readFileSync(`/proc/${String(start.pid)}/environ`, 'utf8'));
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
