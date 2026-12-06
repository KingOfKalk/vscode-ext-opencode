// TEMPORARY probe for issue #124 (removed before the PR is ready): does OpenCode and its shell
// tool work when a long workspace is started through a workaround. It only logs.
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { type RunningInstance, spawnInstance } from '../../src/instance/process';
import { cleanUp, cliEnvironment, eventually, prepare } from '../contract/harness';
import { both, fromUser, notAfterTool } from '../contract/mock-llm';
import { processesWith } from '../contract/processes';
import { target } from './target';

const { binary } = target();
const WINDOWS = process.platform === 'win32';
const instances = new Set<RunningInstance>();

afterEach(async () => {
  await Promise.all([...instances].map((instance) => instance.stop()));
  instances.clear();
  await cleanUp();
});

function deepFolder(root: string, length: number): string {
  let path = root;
  while (path.length + 27 <= length) path = join(path, 'segment-of-24-characters');
  path = join(path, 'x'.repeat(length - path.length - 1));
  return path;
}

function log(message: string): void {
  console.log(`PROBE ${message}`);
}

describe.runIf(WINDOWS)('probe: workarounds for a long working directory (#124)', () => {
  const cases: [string, (work: string, root: string) => string][] = [
    ['prefixed \\\\?\\', (work) => `\\\\?\\${work}`],
    [
      'junction',
      (work, root) => {
        const link = join(root, 'ws');
        symlinkSync(work, link, 'junction');
        return link;
      },
    ],
  ];
  for (const [label, cwdOf] of cases) {
    for (const length of [259, 400]) {
      it(`${label}, folder of ${String(length)} characters`, async () => {
        const { mock, sandbox } = await prepare();
        const work = deepFolder(sandbox.root, length);
        mkdirSync(work, { recursive: true });
        const tag = `${label} ${String(length)}`;
        let cwd: string;
        try {
          cwd = cwdOf(work, sandbox.root);
        } catch (error) {
          log(`${tag}: cwd failed ${String(error)}`);
          return;
        }
        const db = join(sandbox.root, 'storage', 'probe', 'opencode.db');
        mkdirSync(join(db, '..'), { recursive: true });
        let instance: RunningInstance;
        try {
          instance = await spawnInstance({
            binary: { path: binary, shell: false },
            cwd,
            db,
            env: cliEnvironment(sandbox),
            logLevel: 'INFO',
          });
        } catch (error) {
          const failure = (error as { failure?: unknown }).failure;
          log(`${tag}: OpenCode failed ${JSON.stringify(failure ?? String(error))}`);
          return;
        }
        instances.add(instance);
        const headers = {
          authorization: instance.authorization,
          'content-type': 'application/json',
        };
        const created = await fetch(`${instance.url}/api/session`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ location: { directory: work } }),
        });
        const body = (await created.json()) as { data?: { id?: string; directory?: string } };
        log(`${tag}: started; session HTTP ${String(created.status)}`);
        const seconds = String(7000 + length);
        mock.script({
          kind: 'tools',
          when: both(fromUser(`RUN ${seconds}`), notAfterTool),
          calls: [{ name: 'shell', args: { command: `ping -n ${seconds} 127.0.0.1` } }],
        });
        const sent = await fetch(`${instance.url}/api/session/${String(body.data?.id)}/prompt`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ text: `RUN ${seconds}` }),
        });
        log(`${tag}: prompt HTTP ${String(sent.status)}`);
        try {
          await eventually(
            'the shell tool runs',
            async () =>
              (await processesWith(`-n ${seconds} 127.0.0.1`)).length >= 1 ? true : undefined,
            20_000,
          );
          log(`${tag}: the shell tool RAN in the long folder`);
        } catch {
          log(`${tag}: the shell tool did NOT run within 20 s`);
        }
        await instance.stop();
        instances.delete(instance);
      });
    }
  }
});
