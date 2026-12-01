// Probes for the instance settings and the open item OS-5 (overview §7; SPEC-INST-03,
// SPEC-INST-13, SPEC-CFG-09, SPEC-PERM): logging, auto-update, default permissions, and where
// credentials live, including what two instances on one database do.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanUp,
  cliEnvironment,
  createSession,
  eventually,
  eventsOf,
  executionEnd,
  type Instance,
  KEY_VARIABLE,
  prepare,
  prompt,
  runTurn,
  type Sandbox,
  sleep,
  startOpencode,
} from './harness';
import { afterTool, both, fromUser, notAfterTool } from './mock-llm';
import { TARGETS } from './versions';

afterEach(cleanUp);

/** Starts an instance, runs one turn and stops it; returns the `level=` values on stderr. */
async function logLevels(
  binary: string,
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ levels: Set<string>; lines: string[] }> {
  const { sandbox } = await prepare();
  const instance = await startOpencode({ binary, sandbox, args, env });
  const stream = await instance.events();
  const session = await createSession(instance, sandbox.work);
  await runTurn(instance, stream, session.id, 'LOG');
  await instance.stop();
  const lines = instance
    .stderr()
    .split('\n')
    .filter((line) => line !== '');
  const levels = new Set(lines.map((line) => /\blevel=(\w+)/.exec(line)?.[1] ?? '(none)'));
  return { levels, lines };
}

/** Runs the OpenCode CLI against the sandbox. */
function cli(binary: string, sandbox: Sandbox, args: string[], env: Record<string, string> = {}) {
  const run = spawnSync(binary, args, {
    cwd: sandbox.work,
    env: { ...cliEnvironment(sandbox), ...env },
    encoding: 'utf8',
    input: '',
    timeout: 30_000,
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** The integration catalog loads in the background on first use; waits until it lists `id`. */
const integration = (instance: Instance, id: string) =>
  eventually(`integration ${id} is listed`, async () => {
    const found = await instance.api('GET', `/api/integration/${id}`);
    return found.status === 200 ? found.body : undefined;
  });

const credentials = async (instance: Instance) =>
  ((await instance.api('GET', '/api/credential')).body.data as any[]).map((entry) => ({
    integrationID: entry.integrationID,
    label: entry.label,
  }));

describe.each(TARGETS)('OpenCode $version', ({ binary, version }) => {
  describe('SPEC-INST-13: server logs', () => {
    it('writes nothing to stderr without --print-logs', async () => {
      const { lines } = await logLevels(binary, []);
      expect(lines).toEqual([]);
    });

    it('writes logfmt lines at INFO to stderr with --print-logs', async () => {
      const { levels, lines } = await logLevels(binary, ['--print-logs']);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((line) => /^timestamp=\S+ level=\w+ /.test(line))).toBe(true);
      expect([...levels]).toEqual(['INFO']);
    });

    it.each([
      ['DEBUG', ['DEBUG', 'INFO']],
      ['debug', ['DEBUG', 'INFO']],
      ['INFO', ['INFO']],
      ['WARN', []],
      ['ERROR', []],
      // Unknown values fall back to INFO.
      ['TRACE', ['INFO']],
      ['warning', ['INFO']],
    ])('OPENCODE_LOG_LEVEL=%s logs %j in a normal turn', async (value, expected) => {
      const { levels } = await logLevels(binary, ['--print-logs'], { OPENCODE_LOG_LEVEL: value });
      expect([...levels].sort()).toEqual(expected);
    });

    it('takes --log-level debug like OPENCODE_LOG_LEVEL=DEBUG', async () => {
      const { levels } = await logLevels(binary, ['--print-logs', '--log-level', 'debug']);
      expect([...levels].sort()).toEqual(['DEBUG', 'INFO']);
    });
  });

  it('SPEC-INST-03: serve runs no update check, with or without OPENCODE_DISABLE_AUTOUPDATE', async () => {
    for (const setting of ['1', undefined]) {
      const { lines } = await logLevels(binary, ['--print-logs'], {
        OPENCODE_LOG_LEVEL: 'DEBUG',
        OPENCODE_DISABLE_AUTOUPDATE: setting,
      });
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.filter((line) => /update check|update available|upgrade/i.test(line))).toEqual(
        [],
      );
    }
  });

  it('SPEC-PERM: by default only reads of .env files ask; shell, edits, writes, other reads and subagents run', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    writeFileSync(join(sandbox.work, 'a.txt'), 'alpha\n');
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    writeFileSync(join(sandbox.work, '.env.example'), 'TOKEN=\n');
    mkdirSync(join(sandbox.work, 'out'));
    const session = await createSession(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('TOOLS'), notAfterTool),
        calls: [
          { name: 'shell', args: { command: 'echo shell-ran' } },
          { name: 'read', args: { path: 'a.txt' } },
          { name: 'read', args: { path: '.env.example' } },
          { name: 'write', args: { path: 'out/new.txt', content: 'new\n' } },
          { name: 'edit', args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' } },
          { name: 'glob', args: { pattern: '*.txt' } },
          { name: 'grep', args: { pattern: 'alpha' } },
          { name: 'read', args: { path: '.env' } },
        ],
      },
      { kind: 'text', when: both(fromUser('TOOLS'), afterTool), text: 'Done.' },
    );
    await prompt(instance, session.id, { text: 'TOOLS' });
    const asked = await stream.waitFor(
      'permission.asked',
      (event) => event.type === 'permission.asked',
    );
    await sleep(1000);
    const requests = eventsOf(stream, session.id).filter(
      (event) => event.type === 'permission.asked',
    );
    expect(requests.map((event) => [event.data.action, event.data.resources])).toEqual([
      ['read', ['.env']],
    ]);
    await instance.api(
      'POST',
      `/api/session/${session.id as string}/permission/${asked.data.id as string}/reply`,
      { decision: 'reject' },
    );
    // A reject without a message declines the call and ends the turn as interrupted.
    expect((await executionEnd(stream, session.id)).type).toBe('session.execution.interrupted');
    const declined = eventsOf(stream, session.id).find(
      (event) => event.type === 'session.tool.failed' && event.data.id === asked.data.source.id,
    );
    expect(declined?.data.error).toEqual({
      type: 'aborted',
      message: 'The user declined this tool call',
    });
    const succeeded = eventsOf(stream, session.id).filter(
      (event) => event.type === 'session.tool.success',
    );
    // Every tool call except the read of .env ran without a request.
    expect(succeeded).toHaveLength(7);
    expect(mock.turns().some(both(fromUser('TOOLS'), afterTool))).toBe(false);
  });

  // The user guide ("Tools that ask for permission") tells users to decide .env reads up front
  // until v0.3.0 answers permission requests.
  it.each(['allow', 'deny'])(
    'SPEC-DIST-03: a user config rule with effect %s decides reads of .env files without a request',
    async (effect) => {
      const rules = ['*.env', '*.env.*'].map((resource) => ({ action: 'read', resource, effect }));
      const { mock, sandbox } = await prepare({ config: { permissions: rules } });
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
      const session = await createSession(instance, sandbox.work);
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('ENVREAD'), notAfterTool),
          calls: [{ name: 'read', args: { path: '.env' } }],
        },
        { kind: 'text', when: both(fromUser('ENVREAD'), afterTool), text: 'Done.' },
      );
      expect((await runTurn(instance, stream, session.id, 'ENVREAD')).type).toBe(
        'session.execution.succeeded',
      );
      const types = eventsOf(stream, session.id).map((event) => event.type);
      expect(types).not.toContain('permission.asked');
      expect(types).toContain(effect === 'allow' ? 'session.tool.success' : 'session.tool.failed');
      const result = mock.turns().find(both(fromUser('ENVREAD'), afterTool));
      if (effect === 'allow') expect(result?.text).toContain('TOKEN=contract');
      else expect(result?.text).not.toContain('TOKEN=contract');
    },
  );

  it('SPEC-PERM: /api/agent entries carry `permissions` without the rules of the user config', async () => {
    const rule = { action: 'edit', resource: 'secret/*', effect: 'deny' };
    const { sandbox } = await prepare({ config: { permissions: [rule] } });
    const instance = await startOpencode({ binary, sandbox });
    const agents = await eventually('agents are listed', async () => {
      const listed = await instance.api('GET', '/api/agent');
      return (listed.body.data as unknown[]).length > 0 ? (listed.body.data as any[]) : undefined;
    });
    const build = agents.find((agent) => agent.id === 'build');
    // The base policy first; the only rules that ask are for .env files (2.4.3 adds one for skills
    // pinned by digest). Plugins may append more rules (browser) once they have loaded.
    expect((build.permissions as unknown[])[0]).toEqual({
      action: '*',
      resource: '*',
      effect: 'allow',
    });
    const asking = (build.permissions as any[]).filter((entry) => entry.effect === 'ask');
    expect(asking.filter((entry) => entry.action !== 'skill')).toEqual([
      { action: 'read', resource: '*.env', effect: 'ask' },
      { action: 'read', resource: '*.env.*', effect: 'ask' },
    ]);
    expect(asking.filter((entry) => entry.action === 'skill')).toEqual(
      version === '2.4.1' || version === '2.4.2'
        ? []
        : [{ action: 'skill', resource: '*@sha256:*', effect: 'ask' }],
    );
    expect(build.permissions).not.toContainEqual(rule);
    // The config rules are only in /api/config, as the config documents that were loaded.
    const config = await instance.api('GET', '/api/config');
    expect(JSON.stringify(config.body)).toContain('secret/*');
  });

  describe('OS-5: credentials', () => {
    it('keeps provider credentials in the database: another OPENCODE_DB does not see a login', async () => {
      const { sandbox } = await prepare();
      const first = join(sandbox.root, 'first.db');
      const other = join(sandbox.root, 'other.db');
      const a = await startOpencode({ binary, sandbox, db: first });
      await integration(a, 'anthropic');
      const connected = await a.api('POST', '/api/integration/anthropic/connect/key', {
        key: 'contract-test-not-a-key',
        label: 'contract',
      });
      expect(connected.status).toBe(204);
      expect(await credentials(a)).toEqual([{ integrationID: 'anthropic', label: 'contract' }]);
      // The secret comes back in clear text: never log this route.
      expect(JSON.stringify((await a.api('GET', '/api/credential')).body)).toContain(
        'contract-test-not-a-key',
      );
      await a.stop();

      const b = await startOpencode({ binary, sandbox, db: other });
      expect(await credentials(b)).toEqual([]);
      await b.stop();
      const again = await startOpencode({ binary, sandbox, db: first });
      expect(await credentials(again)).toEqual([{ integrationID: 'anthropic', label: 'contract' }]);
      await again.stop();

      // The CLI login targets a database through OPENCODE_DB and --standalone.
      const listed = cli(binary, sandbox, ['auth', 'list', '--standalone'], { OPENCODE_DB: first });
      expect(listed.status).toBe(0);
      expect(listed.stdout).toMatch(/Anthropic\s+contract\s+stored/);
      const empty = cli(binary, sandbox, ['auth', 'list', '--standalone'], { OPENCODE_DB: other });
      expect(empty.stdout).not.toContain('Anthropic');
    });

    it('imports a legacy auth.json into a new database only', async () => {
      const { sandbox } = await prepare();
      const existing = join(sandbox.root, 'existing.db');
      await (await startOpencode({ binary, sandbox, db: existing })).stop();
      mkdirSync(join(sandbox.data, 'opencode'), { recursive: true });
      writeFileSync(
        join(sandbox.data, 'opencode', 'auth.json'),
        JSON.stringify({ openai: { type: 'api', key: 'contract-test-not-a-key' } }),
      );
      const fresh = await startOpencode({ binary, sandbox, db: join(sandbox.root, 'fresh.db') });
      expect(await credentials(fresh)).toEqual([{ integrationID: 'openai', label: 'API key' }]);
      const old = await startOpencode({ binary, sandbox, db: existing });
      expect(await credentials(old)).toEqual([]);
    });

    it('uses provider keys from the environment with any database, without storing them', async () => {
      const { sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      expect(await credentials(instance)).toEqual([]);
      const mock = await integration(instance, 'mock');
      expect(mock.data ?? mock).toMatchObject({
        connections: [{ type: 'env', name: KEY_VARIABLE }],
      });
      // `auth login`/`auth list` reach a running instance with --server and its password.
      const listed = cli(binary, sandbox, ['auth', 'list', '--server', instance.url], {
        OPENCODE_PASSWORD: instance.password,
      });
      expect(listed.status).toBe(0);
      expect(listed.stdout).toMatch(new RegExp(`Mock LLM\\s+${KEY_VARIABLE}\\s+environment`));
    });

    it('names the login command `opencode auth login` (SPEC-CFG-09)', async () => {
      const { sandbox } = await prepare();
      const help = cli(binary, sandbox, ['auth', 'login', '--help']);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('opencode auth login [flags] [<target>]');
      expect(help.stdout).toContain('--server');
      expect(help.stdout).toContain('--standalone');
    });
  });

  describe('OS-5: two --stdio instances on one database', () => {
    it('share sessions and take parallel writes', async () => {
      const { sandbox } = await prepare();
      const db = join(sandbox.root, 'shared.db');
      const a = await startOpencode({ binary, sandbox, db });
      const b = await startOpencode({ binary, sandbox, db });
      const created = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          (index % 2 ? a : b).api('POST', '/api/session', {
            location: { directory: sandbox.work },
            title: `parallel ${String(index)}`,
          }),
        ),
      );
      expect(created.map((result) => result.status)).toEqual(Array(20).fill(200));
      for (const instance of [a, b]) {
        const listed = await instance.api('GET', '/api/session?limit=50');
        expect(listed.body.data).toHaveLength(20);
      }
    });

    it("do not see, stop or resume each other's turns, and both can run the same session", async () => {
      const { mock, sandbox } = await prepare();
      const db = join(sandbox.root, 'shared.db');
      const a = await startOpencode({ binary, sandbox, db });
      const b = await startOpencode({ binary, sandbox, db });
      const streamA = await a.events();
      const streamB = await b.events();
      const session = await createSession(a, sandbox.work);
      mock.script({ kind: 'hang', when: fromUser('IN A') });
      await prompt(a, session.id, { text: 'IN A' });
      await eventually('A asked the model', () =>
        mock.turns().some(fromUser('IN A')) ? true : undefined,
      );

      // B sees neither the running turn nor its events.
      expect((await a.api('GET', '/api/session/active')).body.data).toEqual({
        [session.id]: { type: 'running' },
      });
      expect((await b.api('GET', '/api/session/active')).body.data).toEqual({});
      expect(eventsOf(streamB, session.id)).toEqual([]);
      // B cannot stop it.
      expect((await b.api('POST', `/api/session/${session.id as string}/interrupt`)).body).toEqual({
        interrupted: false,
      });
      // A third instance on the database does not resume it.
      const before = mock.turns().length;
      await startOpencode({ binary, sandbox, db });
      await sleep(1500);
      expect(mock.turns().length).toBe(before);

      // A prompt through B runs the session a second time, while A's turn still runs.
      mock.script({ kind: 'text', when: fromUser('IN B'), text: 'From B.' });
      const end = await runTurn(b, streamB, session.id, 'IN B');
      expect(end.type).toBe('session.execution.succeeded');
      expect((await a.api('GET', '/api/session/active')).body.data).toEqual({
        [session.id]: { type: 'running' },
      });
      expect(eventsOf(streamA, session.id).map((event) => event.type)).not.toContain(
        'session.execution.succeeded',
      );
      mock.release();
    });
  });
});
