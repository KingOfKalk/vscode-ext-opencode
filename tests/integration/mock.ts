// The mock LLM of the Integration job, in the runner process (outside VS Code): the one of the
// contract tests (SPEC-DIST-04), scripted for the session of suite.ts, behind a small proxy that
// sees when an answer went out to its end, and OpenCode's config that pins it as the model (#411).
// It writes its turn log to the run directory, where the suite reads it: the test observes no
// state of the extension but logs, tabs, commands and this log (decision 7 of #14).
import { renameSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { KEY_VARIABLE, MODEL, PROVIDER } from '../contract/guard';
import {
  afterTool,
  both,
  fromUser,
  type LoggedRequest,
  notAfterTool,
  type Reply,
  startMockLlm,
} from '../contract/mock-llm';
import {
  EDIT,
  EDITED,
  FILES,
  HANGING,
  MCP_LOGIN,
  MCP_SERVERS,
  type MockLog,
  type MockTurn,
  PROMPTS,
  STRAY,
} from './shared.mjs';

// For run.mjs, which loads this bundle: the backstop and the start checks of #404.
export { assertBackstop, assertMockOnly, BACKSTOP, KEY_VARIABLE } from '../contract/guard';
// The loopback HTTP MCP fixture of the contract tests, for the server of `MCP_LOGIN` (#429).
export { startMcpHttp } from '../contract/fixtures/mcp-http';

const KEYS = Object.keys(PROMPTS) as (keyof typeof PROMPTS)[];

/**
 * OpenCode's `OPENCODE_CONFIG_CONTENT`, the highest config layer, which the extension passes on
 * with its own keys added (SPEC-CFG-01): the mock as provider and default model, and the stray
 * provider of the backstop's proof at `strayUrl` (`STRAY`) as the only other provider OpenCode may
 * use (#411). With `mcp`, the MCP servers of phase 1 (`MCP_SERVERS` and `MCP_LOGIN` at
 * `mcp.loginUrl`); without it none, as in phase 2.
 */
export function opencodeConfig(
  url: string,
  strayUrl: string,
  mcp?: { node: string; script: string; loginUrl: string },
): string {
  const provider = (name: string, baseURL: string, model: string) => ({
    name,
    env: [KEY_VARIABLE],
    package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL },
    models: {
      [model]: {
        name: `${name} model`,
        cost: { input: 1, output: 10 },
        limit: { context: 100_000, output: 4096 },
      },
    },
  });
  return JSON.stringify({
    providers: {
      [PROVIDER]: provider('Mock', url, MODEL),
      [STRAY.provider]: provider('Stray', strayUrl, STRAY.model),
    },
    enabled_providers: [PROVIDER, STRAY.provider],
    // The MCP servers the Status view lists (SPEC-CFG-08): the stdio fixture and the loopback HTTP
    // fixture, which need no network.
    ...(mcp === undefined
      ? {}
      : {
          mcp: {
            servers: {
              ...Object.fromEntries(
                Object.values(MCP_SERVERS).map(({ name, mode }) => [
                  name,
                  { type: 'local', command: [mcp.node, mcp.script, mode] },
                ]),
              ),
              [MCP_LOGIN.name]: { type: 'remote', url: mcp.loginUrl },
            },
          },
        }),
    model: `${PROVIDER}/${MODEL}`,
  });
}

export interface IntegrationMock {
  url: string;
  close(): Promise<void>;
}

/**
 * Starts the mock LLM. The answer to each prompt of `PROMPTS` waits until all of them have
 * arrived, then all stream at once, in small pieces (SPEC-CHAT-01 AC-2: two sessions stream at the
 * same time). `HANGING` gets no answer at all. Every other request gets the mock's default answer. OpenCode talks to a proxy in
 * front of it, which marks a turn `finished` once its answer went out to the end.
 * @param dir the run directory: the turn log goes there
 */
export async function startIntegrationMock(dir: string): Promise<IntegrationMock> {
  const mock = await startMockLlm();
  const upstream = new URL(mock.url);
  let release = () => {};
  const all = new Promise<void>((resolve) => {
    release = resolve;
  });
  mock.script(
    ...KEYS.map((key): Reply => ({
      kind: 'text',
      text: `Answer ${key.toUpperCase()}: ${'a streamed answer '.repeat(12).trim()}.`,
      chunk: 12,
      when: fromUser(PROMPTS[key]),
      after: all,
    })),
    // SPEC-INST-07: never answered; VS Code quits while this turn works.
    { kind: 'hang', when: fromUser(HANGING) },
    // SPEC-CHG-08: the agent writes both files of EDITED, then answers.
    {
      kind: 'tools',
      when: both(fromUser(EDIT), notAfterTool),
      calls: Object.values(EDITED).map(({ name, after }) => ({
        name: 'write',
        args: { path: name, content: after },
      })),
    },
    { kind: 'text', when: both(fromUser(EDIT), afterTool), text: 'Done.' },
  );

  const finished = new Set<LoggedRequest>();
  /** The logged request of a body whose answer went out to its end. */
  const markFinished = (raw: string) => {
    let body: string;
    try {
      body = JSON.stringify(JSON.parse(raw));
    } catch {
      return;
    }
    const found = mock.requests.find(
      (logged) => !finished.has(logged) && JSON.stringify(logged.body) === body,
    );
    if (found) finished.add(found);
  };
  const proxy = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const raw = Buffer.concat(chunks);
      const forward = request(
        new URL(incoming.url ?? '/', upstream.origin),
        { method: incoming.method, headers: incoming.headers },
        (answer) => {
          // The turn log has the request before OpenCode gets a byte of its answer, so before a step
          // it serves can end: the guard of the suite compares with its count (#411).
          write();
          outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(outgoing);
        },
      );
      forward.on('error', () => outgoing.destroy());
      outgoing.on('finish', () => markFinished(raw.toString('utf8')));
      // OpenCode gave up: the mock sees the abort too.
      outgoing.on('close', () => {
        if (!outgoing.writableFinished) forward.destroy();
      });
      forward.end(raw);
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port } = proxy.address() as AddressInfo;

  const turn = (logged: LoggedRequest): MockTurn => ({
    title: logged.title,
    prompts: KEYS.filter((key) => fromUser(PROMPTS[key])(logged)),
    hanging: fromUser(HANGING)(logged),
    edit: fromUser(EDIT)(logged),
    aborted: logged.aborted,
    finished: finished.has(logged),
  });
  let released = false;
  let written = '';
  const file = join(dir, FILES.mockLog);
  const write = () => {
    const turns = mock.requests.map(turn);
    if (!released && KEYS.every((key) => turns.some((entry) => entry.prompts.includes(key)))) {
      released = true;
      release();
    }
    const log: MockLog = { turns, released, served: mock.served() };
    const text = JSON.stringify(log);
    if (text === written) return;
    // Renamed: the suite never reads half a file.
    writeFileSync(`${file}.part`, text);
    renameSync(`${file}.part`, file);
    written = text;
  };
  write();
  const timer = setInterval(write, 100);
  return {
    url: `http://127.0.0.1:${String(port)}${upstream.pathname}`,
    close: async () => {
      clearInterval(timer);
      release();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await mock.close();
    },
  };
}
