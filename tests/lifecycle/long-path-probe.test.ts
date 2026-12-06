// TEMPORARY probe for issue #124 (removed before the PR is ready): what Windows does with a
// working directory around MAX_PATH, and whether a workaround starts. It only logs.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { cleanUp, cliEnvironment, prepare } from '../contract/harness';
import { type RunningInstance, spawnInstance } from '../../src/instance/process';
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

function tryCommand(file: string, args: string[]): string {
  try {
    return execFileSync(file, args, { encoding: 'utf8', timeout: 20_000 })
      .trim()
      .replace(/\s+/g, ' ');
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
  }
}

describe.runIf(WINDOWS)('probe: long working directory on Windows (#124)', () => {
  it('system facts', () => {
    log(
      `LongPathsEnabled: ${tryCommand('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem', '/v', 'LongPathsEnabled'])}`,
    );
    log(`disable8dot3: ${tryCommand('fsutil', ['behavior', 'query', 'disable8dot3'])}`);
    log(`node ${process.version}, libuv ${process.versions.uv}`);
  });

  it('node child in cwd of 258..262 and 400 characters, plain and with the \\\\?\\ prefix', async () => {
    const { sandbox } = await prepare();
    for (const length of [257, 258, 259, 260, 400]) {
      const work = deepFolder(sandbox.root, length);
      mkdirSync(work, { recursive: true });
      for (const [label, cwd] of [
        ['plain', work],
        ['trailing-backslash', `${work}\\`],
        ['prefixed', `\\\\?\\${work}`],
      ] as const) {
        const result = spawnSync(process.execPath, ['-e', 'console.log(process.cwd().length)'], {
          cwd,
          encoding: 'utf8',
          timeout: 20_000,
        });
        log(
          `node ${label} cwd ${String(length)} (${String(cwd.length)} chars): error=${result.error ? `${(result.error as NodeJS.ErrnoException).code ?? ''} ${result.error.message}`.slice(0, 120) : 'none'} status=${String(result.status)} stdout=${String(result.stdout ?? '').trim()} stderr=${String(
            result.stderr ?? '',
          )
            .trim()
            .slice(0, 150)}`,
        );
      }
    }
  });

  it('OpenCode in cwd of 259, 260, 261 characters', async () => {
    const { sandbox } = await prepare();
    for (const [length, trailing] of [
      [257, false],
      [258, false],
      [258, true],
      [259, true],
      [260, true],
    ] as const) {
      const work = deepFolder(sandbox.root, length);
      mkdirSync(work, { recursive: true });
      const db = join(sandbox.root, 'storage', `probe-${String(length)}`, 'opencode.db');
      mkdirSync(join(db, '..'), { recursive: true });
      try {
        const instance = await spawnInstance({
          binary: { path: binary, shell: false },
          cwd: trailing ? `${work}\\` : work,
          db,
          env: cliEnvironment(sandbox),
          logLevel: 'INFO',
        });
        instances.add(instance);
        log(
          `OpenCode cwd ${String(length)} trailing=${String(trailing)}: started, version ${String(instance.version)}`,
        );
        await instance.stop();
        instances.delete(instance);
      } catch (error) {
        const failure = (error as { failure?: unknown }).failure;
        log(
          `OpenCode cwd ${String(length)} trailing=${String(trailing)}: failed ${JSON.stringify(failure ?? String(error))}`,
        );
      }
    }
  });

  it('workaround: OpenCode started in a junction to a 400-character folder', async () => {
    const { sandbox } = await prepare();
    const work = deepFolder(sandbox.root, 400);
    mkdirSync(work, { recursive: true });
    const link = join(sandbox.root, 'ws');
    try {
      symlinkSync(work, link, 'junction');
      log(
        `junction created: ${link} (${String(link.length)} chars) -> ${String(work.length)} chars`,
      );
    } catch (error) {
      log(`junction failed: ${String(error)}`);
      return;
    }
    const node = spawnSync(process.execPath, ['-e', 'console.log(process.cwd())'], {
      cwd: link,
      encoding: 'utf8',
    });
    log(`node in junction: status=${String(node.status)} cwd=${node.stdout.trim()}`);
    const db = join(sandbox.root, 'storage', 'junction', 'opencode.db');
    mkdirSync(join(db, '..'), { recursive: true });
    try {
      const instance = await spawnInstance({
        binary: { path: binary, shell: false },
        cwd: link,
        db,
        env: cliEnvironment(sandbox),
        logLevel: 'INFO',
      });
      instances.add(instance);
      const response = await fetch(`${instance.url}/api/session`, {
        method: 'POST',
        headers: { authorization: instance.authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ location: { directory: work } }),
      });
      log(
        `OpenCode in junction: started; session in the long path: HTTP ${String(response.status)} ${(await response.text()).slice(0, 200)}`,
      );
      await instance.stop();
      instances.delete(instance);
    } catch (error) {
      const failure = (error as { failure?: unknown }).failure;
      log(`OpenCode in junction: failed ${JSON.stringify(failure ?? String(error))}`);
    }
  });
});
