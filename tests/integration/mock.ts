// The mock LLM of the Integration job, in the runner process (outside VS Code): the one of the
// contract tests (SPEC-DIST-04), scripted for the session of suite.ts, behind a small proxy that
// sees when an answer went out to its end, and the user config that makes it OpenCode's only
// provider. It writes its turn log to the run directory, where the suite reads it: the test
// observes no state of the extension but logs, tabs, commands and this log (decision 7 of #14).
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  afterTool,
  both,
  fromUser,
  type LoggedRequest,
  notAfterTool,
  type Reply,
  startMockLlm,
} from '../contract/mock-llm';
import { EDIT, EDITED, FILES, HANGING, type MockLog, type MockTurn, PROMPTS } from './shared.mjs';

const PROVIDER = 'mock';
const MODEL = 'mock-model';
/** The variable the mock provider reads its API key from; the mock ignores the value. */
export const KEY_VARIABLE = 'MOCK_LLM_API_KEY';

const KEYS = Object.keys(PROMPTS) as (keyof typeof PROMPTS)[];

/**
 * The user config of OpenCode in the isolated HOME: the mock as provider and default model, and
 * the only provider OpenCode may use.
 */
export function writeOpencodeConfig(home: string, url: string): void {
  const dir = join(home, '.config', 'opencode');
  mkdirSync(dir, { recursive: true });
  const config = {
    providers: {
      [PROVIDER]: {
        name: 'Mock LLM',
        env: [KEY_VARIABLE],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: url },
        models: {
          [MODEL]: {
            name: 'Mock model',
            cost: { input: 1, output: 10 },
            limit: { context: 100_000, output: 4096 },
          },
        },
      },
    },
    enabled_providers: [PROVIDER],
    model: `${PROVIDER}/${MODEL}`,
  };
  writeFileSync(join(dir, 'opencode.json'), JSON.stringify(config, null, 2));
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
    const log: MockLog = { turns, released };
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
