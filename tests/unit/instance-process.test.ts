// SPEC-INST-03 and SPEC-INST-05 against a fake `opencode`: spawn, readiness, loopback check, end.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { failureMessage } from '../../src/instance/messages';
import {
  basicAuthorization,
  loopbackOrigin,
  parseUrlLine,
  type RunningInstance,
  type SpawnOptions,
  spawnInstance,
  StartError,
  type StartFailure,
} from '../../src/instance/process';
import { format } from './l10n-format';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-opencode.mjs');
const WRAPPER = join(import.meta.dirname, 'fixtures', 'fake-wrapper.mjs');
const dir = mkdtempSync(join(tmpdir(), 'opencode-process-'));
const started = new Set<RunningInstance>();
afterEach(async () => {
  await Promise.all([...started].map((instance) => instance.stop()));
  started.clear();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function start(
  env: Record<string, string> = {},
  options: Partial<SpawnOptions> = {},
): Promise<RunningInstance> {
  const instance = await spawnInstance({
    binary: { path: FAKE, shell: false },
    cwd: dir,
    db: join(dir, 'storage', 'opencode', 'opencode.db'),
    env: { ...process.env, ...env },
    logLevel: 'INFO',
    ...options,
  });
  started.add(instance);
  return instance;
}

async function failure(
  env: Record<string, string>,
  options: Partial<SpawnOptions> = {},
): Promise<StartFailure> {
  try {
    await start(env, options);
  } catch (error) {
    if (error instanceof StartError) return error.failure;
    throw error;
  }
  throw new Error('started');
}

/** Whether a process exists and is no zombie (an orphan in a container may stay one). */
const alive = (pid: number | undefined) => {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
};

/** The PID the fake recorded in `file`, once it has written it. */
async function recordedPid(file: string): Promise<number> {
  await until(() => existsSync(file));
  return (JSON.parse(readFileSync(file, 'utf8')) as { pid: number }).pid;
}

async function until(condition: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`not within ${String(ms)} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('spawnInstance', () => {
  it('runs `serve --stdio --port 0 --print-logs` in the session root with the SPEC-INST-03 environment', async () => {
    const record = join(dir, 'record.json');
    const instance = await start(
      { FAKE_RECORD: record, OPENCODE_PASSWORD: 'from-the-host', OPENCODE_DB: '/elsewhere.db' },
      { logLevel: 'DEBUG' },
    );
    const seen = JSON.parse(readFileSync(record, 'utf8')) as {
      args: string[];
      cwd: string;
      env: Record<string, string>;
    };
    expect(seen.args).toEqual(['serve', '--stdio', '--port', '0', '--print-logs']);
    expect(seen.cwd).toBe(dir);
    expect(seen.env).toMatchObject({
      OPENCODE_PASSWORD: instance.password,
      OPENCODE_DB: join(dir, 'storage', 'opencode', 'opencode.db'),
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_LOG_LEVEL: 'DEBUG',
    });
  });

  it('uses a new random password per spawn and Basic auth (SPEC-INST-03)', async () => {
    const a = await start();
    const b = await start();
    expect(a.password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.password).not.toBe(b.password);
    expect(a.url).not.toBe(b.url);
    expect((await fetch(`${a.url}/api/info`)).status).toBe(401);
    const info = await fetch(`${a.url}/api/info`, { headers: { authorization: a.authorization } });
    expect(info.status).toBe(200);
    expect(a.authorization).toBe(basicAuthorization(a.password));
    expect(a.version).toBe('2.4.2');
    expect(a.pid).toBeGreaterThan(0);
  });

  it('forwards stderr lines and stdout lines after the URL line', async () => {
    const lines: [string, string][] = [];
    const instance = await start({}, { onLine: (line, stream) => lines.push([stream, line]) });
    await fetch(`${instance.url}/api/info`, { headers: { authorization: instance.authorization } });
    await instance.stop();
    expect(lines).toContainEqual(['stdout', 'after the url line']);
    expect(lines.filter(([stream]) => stream === 'stderr').length).toBeGreaterThanOrEqual(25);
    expect(lines.some(([, line]) => line.includes('GET /api/info'))).toBe(true);
    expect(lines.some(([, line]) => line.includes('"url"'))).toBe(false);
  });

  it('SPEC-INST-03 AC-4: without a URL line in time it kills the process and reports the last 20 stderr lines', async () => {
    const record = join(dir, 'silent.json');
    const result = await failure(
      { FAKE_SERVE_MODE: 'silent', FAKE_RECORD: record },
      { readyTimeoutMs: 1500 },
    );
    expect(result.kind).toBe('startTimeout');
    if (result.kind !== 'startTimeout') return;
    expect(result.stderrTail).toHaveLength(20);
    expect(result.stderrTail[0]).toMatch(/starting line 6"$/);
    expect(result.stderrTail[19]).toMatch(/starting line 25"$/);
    const message = failureMessage(result, format);
    expect(message.split('\n')).toHaveLength(22);
    expect(message).toMatch(/^OpenCode did not start within 15 s\.\nLast lines of its log:\n/);
    // The process is gone.
    const { pid } = JSON.parse(readFileSync(record, 'utf8')) as { pid: number };
    await until(() => !alive(pid));
  });

  it('kills a process that reports a non-loopback URL (SPEC-INST-03)', async () => {
    const result = await failure({ FAKE_SERVE_MODE: 'remote' });
    expect(result).toMatchObject({ kind: 'notLoopback' });
    expect(result.kind === 'notLoopback' && result.url).toMatch(/^http:\/\/0\.0\.0\.0:\d+$/);
  });

  it('reports an exit before the URL line with the exit code and stderr', async () => {
    const result = await failure({ FAKE_SERVE_MODE: 'exit' });
    expect(result).toMatchObject({ kind: 'exitedEarly', code: 3, signal: null });
    expect(result.kind === 'exitedEarly' && result.stderrTail.at(-1)).toMatch(/database is locked/);
  });

  it('rejects a first line that is no URL JSON', async () => {
    expect(await failure({ FAKE_SERVE_MODE: 'garbage' })).toMatchObject({ kind: 'badUrlLine' });
  });

  it('fails when /api/info does not answer with 200', async () => {
    expect(await failure({ FAKE_SERVE_MODE: 'noinfo' })).toEqual({
      kind: 'infoFailed',
      detail: 'GET /api/info: HTTP 503',
    });
  });

  it('reports a binary that cannot be spawned', async () => {
    const result = await failure({}, { binary: { path: join(dir, 'missing'), shell: false } });
    expect(result.kind).toBe('spawnFailed');
  });
});

describe('stop (SPEC-INST-05)', () => {
  it('closes stdin, and the instance ends with exit code 0', async () => {
    const instance = await start();
    expect(await instance.stop()).toEqual({ code: 0, signal: null });
    expect(alive(instance.pid)).toBe(false);
  });

  it('sends SIGTERM after the grace time if stdin EOF does not end it', async () => {
    const instance = await start({ FAKE_IGNORE_STDIN: '1' }, { graceMs: 200 });
    const begin = Date.now();
    expect(await instance.stop()).toEqual({ code: null, signal: 'SIGTERM' });
    expect(Date.now() - begin).toBeGreaterThanOrEqual(190);
  });

  it('sends SIGKILL after twice the grace time if SIGTERM does not end it', async () => {
    const instance = await start(
      { FAKE_IGNORE_STDIN: '1', FAKE_IGNORE_TERM: '1' },
      { graceMs: 200 },
    );
    const begin = Date.now();
    expect(await instance.stop()).toEqual({ code: null, signal: 'SIGKILL' });
    expect(Date.now() - begin).toBeGreaterThanOrEqual(390);
  });

  it('resolves `exited` when the process ends on its own', async () => {
    const instance = await start();
    process.kill(instance.pid ?? 0, 'SIGKILL');
    expect(await instance.exited).toEqual({ code: null, signal: 'SIGKILL' });
    expect(await instance.stop()).toEqual({ code: null, signal: 'SIGKILL' });
  });
});

describe('loopbackOrigin (SPEC-INST-03)', () => {
  it('accepts http with 127.0.0.1 or [::1] and a port, as its origin', () => {
    expect(loopbackOrigin('http://127.0.0.1:4096')).toBe('http://127.0.0.1:4096');
    expect(loopbackOrigin('http://127.0.0.1:4096/')).toBe('http://127.0.0.1:4096');
    expect(loopbackOrigin('http://[::1]:4096')).toBe('http://[::1]:4096');
  });

  it.each([
    ['localhost', 'http://localhost:4096'],
    ['0.0.0.0', 'http://0.0.0.0:4096'],
    ['a LAN address', 'http://192.168.1.2:4096'],
    ['a name that starts like loopback', 'http://127.0.0.1.example.com:4096'],
    ['user info', 'http://user:pass@127.0.0.1:4096'],
    ['user info without password', 'http://evil.example@127.0.0.1:4096'],
    ['a path', 'http://127.0.0.1:4096/api'],
    ['a query', 'http://127.0.0.1:4096?x=1'],
    ['an empty query', 'http://127.0.0.1:4096/?'],
    ['a fragment', 'http://127.0.0.1:4096#x'],
    ['no port', 'http://127.0.0.1'],
    ['https', 'https://127.0.0.1:4096'],
    ['no URL', 'not a url'],
  ])('rejects %s', (_, url) => {
    expect(loopbackOrigin(url)).toBeUndefined();
  });
});

describe('process tree (SPEC-INST-05)', () => {
  it('a failed start leaves no process behind, also behind a wrapper that ignores signals and stdin EOF', async () => {
    const record = join(dir, 'wrapped-remote.json');
    const result = await failure(
      {
        FAKE_SERVE_MODE: 'remote',
        FAKE_IGNORE_STDIN: '1',
        FAKE_IGNORE_TERM: '1',
        FAKE_RECORD: record,
      },
      { binary: { path: WRAPPER, shell: false } },
    );
    expect(result.kind).toBe('notLoopback');
    const inner = await recordedPid(record);
    await until(() => !alive(inner));
  });

  it('a start timeout behind a wrapper leaves no process behind', async () => {
    const record = join(dir, 'wrapped-silent.json');
    const result = await failure(
      {
        FAKE_SERVE_MODE: 'silent',
        FAKE_IGNORE_STDIN: '1',
        FAKE_IGNORE_TERM: '1',
        FAKE_RECORD: record,
      },
      { binary: { path: WRAPPER, shell: false }, readyTimeoutMs: 1000 },
    );
    expect(result.kind).toBe('startTimeout');
    const inner = await recordedPid(record);
    await until(() => !alive(inner));
  });

  it('stop ends a wrapper and its child that ignore stdin EOF and SIGTERM', async () => {
    const record = join(dir, 'wrapped-stop.json');
    const instance = await start(
      { FAKE_IGNORE_STDIN: '1', FAKE_IGNORE_TERM: '1', FAKE_RECORD: record },
      { binary: { path: WRAPPER, shell: false }, graceMs: 200 },
    );
    const inner = await recordedPid(record);
    expect(await instance.stop()).toEqual({ code: null, signal: 'SIGKILL' });
    await until(() => !alive(inner));
  });

  it('ends the rest of the group when the instance exits on stdin EOF without its child', async () => {
    const record = join(dir, 'wrapped-eof.json');
    const instance = await start(
      {
        FAKE_WRAPPER_EXIT_ON_EOF: '1',
        FAKE_IGNORE_STDIN: '1',
        FAKE_IGNORE_TERM: '1',
        FAKE_RECORD: record,
      },
      { binary: { path: WRAPPER, shell: false } },
    );
    const inner = await recordedPid(record);
    expect(await instance.stop()).toEqual({ code: 0, signal: null });
    await until(() => !alive(inner));
  });

  it('an abort while starting ends the process and reports `aborted`', async () => {
    const record = join(dir, 'aborted.json');
    const controller = new AbortController();
    const pending = failure(
      { FAKE_SERVE_MODE: 'silent', FAKE_RECORD: record },
      { signal: controller.signal },
    );
    const pid = await recordedPid(record);
    const begin = Date.now();
    controller.abort();
    expect(await pending).toEqual({ kind: 'aborted' });
    expect(Date.now() - begin).toBeLessThan(2000);
    await until(() => !alive(pid));
  });

  it('does not start with a signal that is already aborted', async () => {
    expect(await failure({}, { signal: AbortSignal.abort() })).toEqual({ kind: 'aborted' });
  });

  it('rejects a Windows .cmd path with % or " before spawning', async () => {
    const result = await failure(
      {},
      { binary: { path: 'C:\\Tools\\%PATH%\\opencode.cmd', shell: true } },
    );
    expect(result.kind).toBe('spawnFailed');
  });
});

describe('parseUrlLine', () => {
  it('reads the url of the JSON line', () => {
    expect(parseUrlLine('{"url":"http://127.0.0.1:1234"}')).toBe('http://127.0.0.1:1234');
    expect(parseUrlLine('{"url":5}')).toBeUndefined();
    expect(parseUrlLine('null')).toBeUndefined();
    expect(parseUrlLine('Listening')).toBeUndefined();
  });
});
