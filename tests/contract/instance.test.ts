// The extension's own spawn code (src/instance/process.ts) against the released OpenCode binaries
// (SPEC-INST-03, -04, -05, -13, FR-CFG-03): the same environment, flags and readiness check as in
// VS Code, with HOME and the XDG directories isolated in a sandbox.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBinary } from '../../src/instance/binary';
import {
  instanceEnvironment,
  type RunningInstance,
  type SpawnOptions,
  spawnInstance,
} from '../../src/instance/process';
import { databasePath } from '../../src/instance/workspace';
import {
  assertBackstop,
  assertMockOnly,
  cleanUp,
  cliEnvironment,
  eventually,
  MODEL,
  prepare,
  PROVIDER,
  type Sandbox,
} from './harness';
import { afterTool, both, fromUser, type MockLlm, notAfterTool } from './mock-llm';
import { isAlive as alive, processesWith } from './processes';
import { TARGETS } from './versions';

const running = new Set<RunningInstance>();
afterEach(async () => {
  await Promise.all([...running].map((instance) => instance.stop()));
  running.clear();
  await cleanUp();
});

/** The spawn options the extension builds, for a workspace folder of the sandbox. */
function options(binary: string, sandbox: Sandbox, work = sandbox.work): SpawnOptions {
  return {
    binary: { path: binary, shell: false },
    cwd: work,
    // The workspace storage of VS Code, as in host.ts.
    db: databasePath(
      join(sandbox.root, 'storage', work.split('/').at(-1) ?? ''),
      join(sandbox.root, 'global'),
    ),
    env: cliEnvironment(sandbox),
    logLevel: 'INFO',
  };
}

/**
 * The start checks of the contract harness (#404) on the environment the spawn code builds from
 * `spawnOptions`: the backstop is on and the mock is the model. Before every spawn, so a refused
 * start sends nothing.
 */
function assertStart(sandbox: Sandbox, spawnOptions: SpawnOptions): void {
  const env = instanceEnvironment(spawnOptions.env, {
    password: '',
    db: spawnOptions.db,
    logLevel: spawnOptions.logLevel,
    configContent: spawnOptions.configContent,
  });
  assertBackstop(env);
  assertMockOnly(sandbox, env);
}

async function start(sandbox: Sandbox, spawnOptions: SpawnOptions): Promise<RunningInstance> {
  assertStart(sandbox, spawnOptions);
  mkdirSync(join(spawnOptions.db, '..'), { recursive: true });
  const instance = await spawnInstance(spawnOptions);
  running.add(instance);
  return instance;
}

async function api(
  instance: { url: string; authorization: string },
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const response = await fetch(instance.url + path, {
    method,
    headers: {
      authorization: instance.authorization,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

async function session(instance: RunningInstance, directory: string): Promise<string> {
  const created = await api(instance, 'POST', '/api/session', { location: { directory } });
  expect(created.status).toBe(200);
  return created.body.data.id as string;
}

async function promptText(instance: RunningInstance, sessionID: string, text: string) {
  const sent = await api(instance, 'POST', `/api/session/${sessionID}/prompt`, { text });
  expect(sent.status).toBe(200);
}

/** The request the mock LLM got after the tool of `marker` ran: it carries the tool output. */
const toolResult = (mock: MockLlm, marker: string) =>
  eventually(`the tool result of ${marker} reached the model`, () =>
    mock.turns().find(both(fromUser(marker), afterTool)),
  );

describe.each(TARGETS)('OpenCode $version', ({ binary, version }) => {
  it('passes the version check (SPEC-INST-01)', async () => {
    const { sandbox } = await prepare();
    expect(
      await checkBinary({ configured: binary, envPath: '', env: cliEnvironment(sandbox) }),
    ).toEqual({ ok: true, path: binary, shell: false, version, verdict: 'supported' });
  });

  it('refuses a start that changes the backstop or hides the mock, before the spawn (#404)', async () => {
    const { sandbox } = await prepare();
    const base = options(binary, sandbox);
    await expect(
      start(sandbox, { ...base, env: { ...base.env, HTTP_PROXY: 'http://127.0.0.1:3128' } }),
    ).rejects.toThrow('refusing to start OpenCode: HTTP_PROXY is "http://127.0.0.1:3128"');
    await expect(
      start(sandbox, { ...base, env: { ...base.env, OPENCODE_CONFIG_DIR: sandbox.root } }),
    ).rejects.toThrow('refusing to start OpenCode');
    expect(running.size).toBe(0);
  });

  it('SPEC-INST-03 AC-1: answers 401 without and 200 with the password; /api/info has the checked version', async () => {
    const { sandbox } = await prepare();
    const instance = await start(sandbox, options(binary, sandbox));
    expect(new URL(instance.url).hostname).toBe('127.0.0.1');
    expect(instance.version).toBe(version);
    expect((await fetch(`${instance.url}/api/info`)).status).toBe(401);
    expect((await api(instance, 'GET', '/api/info')).status).toBe(200);
  });

  it('SPEC-INST-03 AC-2: keeps its database under the extension storage only', async () => {
    const { sandbox } = await prepare();
    const spawnOptions = options(binary, sandbox);
    const instance = await start(sandbox, spawnOptions);
    await session(instance, sandbox.work);
    expect(spawnOptions.db.startsWith(join(sandbox.root, 'storage'))).toBe(true);
    expect(statSync(spawnOptions.db).size).toBeGreaterThan(0);
    expect(existsSync(join(sandbox.data, 'opencode', 'opencode.db'))).toBe(false);
  });

  it('SPEC-INST-03 AC-3: a shell tool running `env` sees no password', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await start(sandbox, options(binary, sandbox));
    const id = await session(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('ENV'), notAfterTool),
        calls: [{ name: 'shell', args: { command: 'env' } }],
      },
      { kind: 'text', when: both(fromUser('ENV'), afterTool), text: 'Done.' },
    );
    await promptText(instance, id, 'ENV');
    const result = await toolResult(mock, 'ENV');
    expect(result.text).toContain(`HOME=${sandbox.home}`);
    expect(result.text).toContain('OPENCODE_DISABLE_AUTOUPDATE=1');
    expect(result.text).not.toContain('OPENCODE_PASSWORD');
    expect(result.text).not.toContain(instance.password);
  });

  it('SPEC-INST-05 AC-1: SIGKILL of the parent ends OpenCode and its shell children within 1 s', async () => {
    const { mock, sandbox } = await prepare();
    const spawnOptions = options(binary, sandbox);
    assertStart(sandbox, spawnOptions);
    mkdirSync(join(spawnOptions.db, '..'), { recursive: true });
    const script = join(sandbox.root, 'parent.mjs');
    await build({
      entryPoints: [join(import.meta.dirname, 'fixtures', 'parent.ts')],
      outfile: script,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'warning',
    });
    const parent = spawn(process.execPath, [script, JSON.stringify(spawnOptions)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    parent.stderr.on('data', (chunk: Buffer) => (stderr += String(chunk)));
    const line = await new Promise<string>((resolve, reject) => {
      createInterface({ input: parent.stdout }).once('line', resolve);
      parent.once('exit', (code) =>
        reject(new Error(`parent exited with ${String(code)}: ${stderr}`)),
      );
    });
    const started = JSON.parse(line) as { url: string; password: string; pid: number };
    const instance = {
      url: started.url,
      authorization: `Basic ${Buffer.from(`opencode:${started.password}`).toString('base64')}`,
    };
    try {
      const created = await api(instance, 'POST', '/api/session', {
        location: { directory: sandbox.work },
      });
      const marker = `sleep 47.${String(process.pid % 1000)}`;
      mock.script({
        kind: 'tools',
        when: both(fromUser('SLEEP'), notAfterTool),
        calls: [{ name: 'shell', args: { command: marker } }],
      });
      await api(instance, 'POST', `/api/session/${created.body.data.id as string}/prompt`, {
        text: 'SLEEP',
      });
      const children = await eventually('the shell tool runs', async () => {
        const pids = (await processesWith(marker)).map((entry) => entry.pid);
        return pids.length > 0 ? pids : undefined;
      });
      expect(alive(started.pid)).toBe(true);

      parent.kill('SIGKILL');
      const killed = Date.now();
      await eventually(
        'OpenCode and its shell children are gone',
        async () =>
          !alive(started.pid) && (await processesWith(marker)).length === 0 ? true : undefined,
        1000,
      );
      expect(Date.now() - killed).toBeLessThanOrEqual(1000);
      expect(children.some((pid) => alive(pid))).toBe(false);
    } finally {
      parent.kill('SIGKILL');
      if (alive(started.pid)) process.kill(started.pid, 'SIGKILL');
    }
  });

  it('SPEC-INST-04 AC-1: two windows run two instances side by side; stopping one leaves the other', async () => {
    const { sandbox } = await prepare();
    const other = join(sandbox.root, 'other');
    mkdirSync(other);
    const first = options(binary, sandbox);
    const second = options(binary, sandbox, other);
    expect(second.db).not.toBe(first.db);
    const a = await start(sandbox, first);
    const b = await start(sandbox, second);
    expect(new URL(a.url).port).not.toBe(new URL(b.url).port);
    expect(a.password).not.toBe(b.password);
    expect((await api(b, 'GET', '/api/info')).status).toBe(200);
    // Each password opens only its own instance.
    expect(
      (await api({ url: a.url, authorization: b.authorization }, 'GET', '/api/info')).status,
    ).toBe(401);
    expect(await a.stop()).toEqual({ code: 0, signal: null });
    expect((await api(b, 'GET', '/api/info')).status).toBe(200);
    expect(existsSync(first.db) && existsSync(second.db)).toBe(true);
  });

  it("FR-CFG-03: uses the provider of the user's OpenCode config", async () => {
    const { mock, sandbox } = await prepare();
    const instance = await start(sandbox, options(binary, sandbox));
    const at = `?location[directory]=${encodeURIComponent(sandbox.work)}`;
    const provider = await eventually('the configured provider is listed', async () => {
      const providers = await api(instance, 'GET', `/api/provider${at}`);
      return (providers.body.data as any[]).find((entry) => entry.id === PROVIDER);
    });
    expect(provider).toMatchObject({ id: PROVIDER, settings: { baseURL: mock.url } });
    const model = await api(instance, 'GET', `/api/model/default${at}`);
    expect(JSON.stringify(model.body)).toContain(MODEL);
    mock.script({ kind: 'text', when: fromUser('HELLO'), text: 'Hi.' });
    const id = await session(instance, sandbox.work);
    await promptText(instance, id, 'HELLO');
    await eventually('the model got the prompt', () =>
      mock.turns().some(fromUser('HELLO')) ? true : undefined,
    );
  });

  it('SPEC-INST-13 AC-1: OpenCode log lines reach the server log', async () => {
    const { sandbox } = await prepare();
    const lines: string[] = [];
    const instance = await start(sandbox, {
      ...options(binary, sandbox),
      onLine: (line) => lines.push(line),
    });
    await session(instance, sandbox.work);
    await eventually('a log line arrived', () => (lines.length > 0 ? true : undefined));
    expect(lines.every((line) => /^timestamp=\S+ level=\w+ /.test(line))).toBe(true);
    expect(lines.join('\n')).not.toContain(instance.password);
  });
});
