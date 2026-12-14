// Helpers of the probes of the instance configuration for v0.8.0 (#389): the instruction files
// (probes-instructions.test.ts) and the todo tool (probes-todo.test.ts).
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import {
  createSession,
  type EventStream,
  type Instance,
  MODEL,
  prepare,
  PROVIDER,
  runTurn,
  type Sandbox,
  startOpencode,
} from './harness';
import type { LoggedRequest, MockLlm } from './mock-llm';

/** `OPENCODE_CONFIG_CONTENT` with `value` as JSON, the way #391 passes the extension's layer. */
export const configContent = (value: unknown) => ({
  OPENCODE_CONFIG_CONTENT: JSON.stringify(value),
});

/**
 * The mock provider and model of the sandbox's user config, for OPENCODE_CONFIG_CONTENT: a test
 * that hides the user config pins them in the highest layer (the harness refuses the start
 * otherwise).
 */
export function mockLayer(sandbox: Sandbox): { providers: unknown; model: string } {
  const user = JSON.parse(readFileSync(join(sandbox.config, 'opencode', 'opencode.json'), 'utf8'));
  return { providers: user.providers, model: user.model };
}

export const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : JSON.stringify(content ?? '');

/** The system prompt of a model request. */
export const systemOf = (request: LoggedRequest | undefined): string => {
  const first = request?.body.messages?.[0];
  return first?.role === 'system' ? textOf(first.content) : '';
};

const PAGE = 100;

/** The session's messages, oldest first: every page of `GET .../message` (newest first). */
export async function history(instance: Instance, id: string): Promise<any[]> {
  const messages: any[] = [];
  let cursor: string | undefined;
  // A hard cap far above any probe's history, so a cursor that never ends fails the test.
  for (let page = 0; page < 100; page += 1) {
    const query = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`;
    const result = await instance.api(
      'GET',
      `/api/session/${id}/message?limit=${String(PAGE)}${query}`,
    );
    expect(result.status).toBe(200);
    const data = result.body.data as any[];
    messages.push(...data);
    cursor = (result.body.cursor?.next ?? undefined) as string | undefined;
    if (data.length < PAGE || cursor === undefined) return messages.toReversed();
  }
  throw new Error(`the history of ${id} has more than 100 pages`);
}

/** Sets the mock model's context to 100 M tokens: a file of 10 MB fits, no compaction starts. */
export function bigContext(sandbox: Sandbox): void {
  const path = join(sandbox.config, 'opencode', 'opencode.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  config.providers[PROVIDER].models[MODEL].limit.context = 100_000_000;
  writeFileSync(path, JSON.stringify(config, null, 2));
}

export interface World {
  instance: Instance;
  stream: EventStream;
  mock: MockLlm;
}

/** An instance with the extension's layer `content`, a session and its first turn. */
export async function startWith(
  binary: string,
  setup: (sandbox: Sandbox) => Record<string, unknown> | undefined,
  options: { env?: Record<string, string | undefined>; big?: boolean } = {},
) {
  const { mock, sandbox } = await prepare();
  if (options.big) bigContext(sandbox);
  const content = setup(sandbox);
  const instance = await startOpencode({
    binary,
    sandbox,
    env: { ...(content === undefined ? {} : configContent(content)), ...options.env },
  });
  const stream = await instance.events();
  const id = (await createSession(instance, sandbox.work)).id as string;
  const first = await runTurn(instance, stream, id, 'FIRST');
  const world: World = { instance, stream, mock };
  return { mock, sandbox, instance, stream, id, first, world };
}

/** An atomic write: a temporary file in the same folder, renamed over the target. */
export function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}
