// The mock LLM of the Integration job, in the runner process (outside VS Code): the one of the
// contract tests (SPEC-DIST-04), scripted for the session of suite.ts, and the user config that
// makes it OpenCode's only provider. It writes its turn log to the run directory, where the suite
// reads it: the test observes no state of the extension but logs, tabs, commands and this log
// (decision 7 of #14).
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromUser, type LoggedRequest, type Reply, startMockLlm } from '../contract/mock-llm';
import { FILES, type MockLog, type MockTurn, PROMPTS } from './shared.mjs';

const PROVIDER = 'mock';
const MODEL = 'mock-model';
/** The variable the mock provider reads its API key from; the mock ignores the value. */
export const KEY_VARIABLE = 'MOCK_LLM_API_KEY';

const KEYS = Object.keys(PROMPTS) as (keyof typeof PROMPTS)[];

/** The user config of OpenCode in the isolated HOME: the mock as provider and default model. */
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
    model: `${PROVIDER}/${MODEL}`,
  };
  writeFileSync(join(dir, 'opencode.json'), JSON.stringify(config, null, 2));
}

function turn(request: LoggedRequest): MockTurn {
  return {
    title: request.title,
    prompts: KEYS.filter((key) => fromUser(PROMPTS[key])(request)),
    aborted: request.aborted,
  };
}

export interface IntegrationMock {
  url: string;
  close(): Promise<void>;
}

/**
 * Starts the mock LLM. The answer to each prompt of `PROMPTS` waits until all of them have
 * arrived, then all stream at once, in small pieces (SPEC-CHAT-01 AC-2: two sessions stream at the
 * same time). Every other request gets the mock's default answer.
 * @param dir the run directory: the turn log goes there
 */
export async function startIntegrationMock(dir: string): Promise<IntegrationMock> {
  const mock = await startMockLlm();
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
  );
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
    url: mock.url,
    close: async () => {
      clearInterval(timer);
      release();
      await mock.close();
    },
  };
}
