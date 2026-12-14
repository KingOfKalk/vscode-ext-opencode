// Probes for the instance settings and the open item OS-5 (overview §7; SPEC-INST-03,
// SPEC-INST-13, SPEC-CFG-09, SPEC-PERM): logging, auto-update, default permissions, and where
// credentials live, including what two instances on one database do.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertBackstop,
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
  const merged = { ...cliEnvironment(sandbox), ...env };
  // These commands ask no model; the backstop stays on all the same (#404).
  assertBackstop(merged);
  const run = spawnSync(binary, args, {
    cwd: sandbox.work,
    env: merged,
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

  it('SPEC-PERM: /api/agent entries carry `permissions` with the rules of the user config once the catalog has loaded (`agent.updated`); an answer before that may lack them (#357)', async () => {
    const rule = { action: 'edit', resource: 'secret/*', effect: 'deny' };
    const { sandbox } = await prepare({ config: { permissions: [rule] } });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    // The catalog loads in the background once asked for, and `agent.updated` announces it.
    await eventually('agents are listed', async () => {
      const listed = await instance.api('GET', '/api/agent');
      return (listed.body.data as unknown[]).length > 0 ? true : undefined;
    });
    await stream.waitFor('agent.updated', (event) => event.type === 'agent.updated');
    const loaded = await instance.api(
      'GET',
      `/api/agent?location[directory]=${encodeURIComponent(sandbox.work)}`,
    );
    const build = (loaded.body.data as any[]).find((agent) => agent.id === 'build');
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
    // The config's top-level rules come after the built-in ones (probes-per-change P3).
    expect(build.permissions).toContainEqual(rule);
    expect(
      (build.permissions as any[]).findIndex(
        (entry) => entry.action === 'edit' && entry.resource === 'secret/*',
      ),
    ).toBeGreaterThan(0);
    // /api/config has them too, as the config documents that were loaded.
    const config = await instance.api('GET', '/api/config');
    expect(JSON.stringify(config.body)).toContain('secret/*');
    stream.close();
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

    it('a CLI call that changes the backstop is refused before it runs (#404)', async () => {
      const { sandbox } = await prepare();
      expect(() => cli(binary, sandbox, ['auth', 'list'], { NO_PROXY: '*' })).toThrow(
        'refusing to start OpenCode: NO_PROXY is "*", not the backstop 127.0.0.1,localhost (#404)',
      );
      expect(() =>
        cli(binary, sandbox, ['auth', 'list'], { HTTPS_PROXY: 'http://127.0.0.1:3128' }),
      ).toThrow('refusing to start OpenCode: HTTPS_PROXY is "http://127.0.0.1:3128"');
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

  // v0.4.0 probes P8 and P9 (#163): the model and agent switch, and the file finder.
  describe('SPEC-CFG-07 (P8): switching the model and the agent', () => {
    const at = (directory: string) => `?location[directory]=${encodeURIComponent(directory)}`;

    /** An instance with a second model on the mock provider and the project agents `files`. */
    async function withPickers(agentFiles: Record<string, string> = {}) {
      const { mock, sandbox } = await prepare();
      const configFile = join(sandbox.config, 'opencode', 'opencode.json');
      const config = JSON.parse(readFileSync(configFile, 'utf8'));
      config.providers.mock.models['mock-model-2'] = {
        name: 'Second mock model',
        limit: { context: 50_000, output: 2048 },
      };
      writeFileSync(configFile, JSON.stringify(config));
      const dir = join(sandbox.work, '.opencode', 'agents');
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(agentFiles))
        writeFileSync(join(dir, `${name}.md`), text);
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const wanted = Object.keys(agentFiles);
      const agents = await eventually('agents are listed', async () => {
        const listed = await instance.api('GET', `/api/agent${at(sandbox.work)}`);
        const ids = (listed.body.data as { id: string }[]).map((agent) => agent.id);
        return wanted.every((name) => ids.includes(name)) && ids.includes('build')
          ? (listed.body.data as any[])
          : undefined;
      });
      const id = (await createSession(instance, sandbox.work)).id as string;
      return { mock, sandbox, instance, stream, id, agents };
    }
    const waitIdle = async (instance: Instance, id: string) =>
      expect((await instance.api('POST', `/api/experimental/session/${id}/wait`)).status).toBe(204);

    it('POST .../model takes any `{providerID, id}` (204, also one that is not listed); the record has it at once, `session.model.selected` follows with the new and the previous model; the next model request uses it; a model that is not available fails the turn with `provider.no-route` and no request', async () => {
      const { mock, sandbox, instance, stream, id } = await withPickers();
      // The catalog lists the models of providers that are set up only.
      const models = await eventually('the mock models are listed', async () => {
        const found = await instance.api('GET', `/api/model${at(sandbox.work)}`);
        const listed = (found.body.data as any[]).filter((model) => model.providerID === 'mock');
        return listed.length === 2 ? (found.body.data as any[]) : undefined;
      });
      expect(models.map((model) => model.providerID)).not.toContain('anthropic');
      const record = async () => (await instance.api('GET', `/api/session/${id}`)).body.data.model;
      expect(await record()).toBeUndefined();

      const model = (providerID: string, modelID: string) => ({ providerID, id: modelID });
      let from = stream.mark();
      expect(
        (
          await instance.api('POST', `/api/session/${id}/model`, {
            model: model('mock', 'mock-model-2'),
          })
        ).status,
      ).toBe(204);
      // Read-your-write; the event may come later (#41).
      expect(await record()).toMatchObject({ providerID: 'mock', id: 'mock-model-2' });
      const selected = await stream.waitFor(
        'session.model.selected',
        (event) => event.type === 'session.model.selected',
        { from },
      );
      expect(selected.data).toEqual({ sessionID: id, model: model('mock', 'mock-model-2') });
      await runTurn(instance, stream, id, 'TWO');
      expect(mock.turns().find(fromUser('TWO'))?.body.model).toBe('mock-model-2');

      // Back to the first one: the event names the one it replaces.
      from = stream.mark();
      await instance.api('POST', `/api/session/${id}/model`, {
        model: model('mock', 'mock-model'),
      });
      const back = await stream.waitFor(
        'the switch back',
        (event) => event.type === 'session.model.selected',
        {
          from,
        },
      );
      expect(back.data.model).toEqual(model('mock', 'mock-model'));
      expect(back.data.previous).toMatchObject(model('mock', 'mock-model-2'));
      await runTurn(instance, stream, id, 'ONE');
      expect(mock.turns().find(fromUser('ONE'))?.body.model).toBe('mock-model');

      // Not set up (a provider without a login), not in the catalog, or not there at all: the same
      // 204, and the turn fails for it, without any request to the provider.
      for (const [providerID, modelID] of [
        ['anthropic', 'claude-not-logged-in'],
        ['mock', 'no-such-model'],
        ['no-such-provider', 'x'],
      ] as const) {
        const requests = mock.turns().length;
        expect(
          (
            await instance.api('POST', `/api/session/${id}/model`, {
              model: model(providerID, modelID),
            })
          ).status,
        ).toBe(204);
        const start = stream.mark();
        await prompt(instance, id, { text: `NOROUTE ${providerID}` });
        const end = await executionEnd(stream, id, { from: start });
        expect(end.type).toBe('session.execution.failed');
        expect(end.data.error).toEqual({
          type: 'provider.no-route',
          message: `Model unavailable: ${providerID}/${modelID}`,
        });
        expect(mock.turns().length).toBe(requests);
      }
    });

    it('POST .../agent takes any name (204): a primary, a subagent-only, a hidden or an internal agent, even an unknown one; `session.agent.selected` follows in the order of the calls, after `session.model.selected` of an earlier model switch; only an unknown name fails the turn (`Agent not found`)', async () => {
      const { mock, instance, stream, id } = await withPickers({
        visible: '---\ndescription: Visible one\nmode: primary\n---\nYou are visible.\n',
        hid: '---\ndescription: Hidden one\nmode: primary\nhidden: true\n---\nYou are hid.\n',
        sub: '---\ndescription: Sub only\nmode: subagent\n---\nYou are sub.\n',
        both: '---\ndescription: Both\nmode: all\n---\nYou are both.\n',
      });
      const from = stream.mark();
      await instance.api('POST', `/api/session/${id}/model`, {
        model: { providerID: 'mock', id: 'mock-model' },
      });
      const names = ['plan', 'sub', 'hid', 'both', 'compaction', 'nope'];
      for (const agent of names) {
        expect((await instance.api('POST', `/api/session/${id}/agent`, { agent })).status).toBe(
          204,
        );
        expect((await instance.api('GET', `/api/session/${id}`)).body.data.agent).toBe(agent);
      }
      await stream.waitFor(
        'the last agent switch',
        (event) => event.type === 'session.agent.selected' && event.data.agent === 'nope',
        { from },
      );
      const selected = eventsOf(stream, id, from)
        .filter((event) => event.type.endsWith('.selected'))
        .map((event) => [event.type, event.data.agent]);
      expect(selected).toEqual([
        ['session.model.selected', undefined],
        ...names.map((agent) => ['session.agent.selected', agent]),
      ]);
      // Any of them but the unknown one runs a turn.
      for (const agent of ['plan', 'sub', 'hid', 'both']) {
        await instance.api('POST', `/api/session/${id}/agent`, { agent });
        const end = await runTurn(instance, stream, id, `AS-${agent}`);
        expect(end.type).toBe('session.execution.succeeded');
        expect(mock.turns().some(fromUser(`AS-${agent}`))).toBe(true);
      }
      await instance.api('POST', `/api/session/${id}/agent`, { agent: 'nope' });
      const requests = mock.turns().length;
      const end = await runTurn(instance, stream, id, 'AS-nope');
      expect(end.type).toBe('session.execution.failed');
      expect(end.data.error).toEqual({ type: 'unknown', message: 'Agent not found: "nope"' });
      expect(mock.turns().length).toBe(requests);
      await waitIdle(instance, id);
    });

    it('GET /api/agent: `mode` and `hidden` tell the pickers apart: primary or all and not hidden for the agent picker, subagent or all and not hidden for @-mentions; the internal agents (compaction, title, summary) are hidden', async () => {
      const { agents } = await withPickers({
        visible: '---\ndescription: Visible one\nmode: primary\n---\nYou are visible.\n',
        hid: '---\ndescription: Hidden one\nmode: primary\nhidden: true\n---\nYou are hid.\n',
        sub: '---\ndescription: Sub only\nmode: subagent\n---\nYou are sub.\n',
        both: '---\ndescription: Both\nmode: all\n---\nYou are both.\n',
      });
      const byId = new Map(agents.map((agent) => [agent.id as string, agent]));
      for (const id of ['compaction', 'title', 'summary']) {
        expect(byId.get(id)).toMatchObject({ mode: 'primary', hidden: true });
      }
      const picker = agents
        .filter((agent) => (agent.mode === 'primary' || agent.mode === 'all') && !agent.hidden)
        .map((agent) => agent.id as string)
        .sort();
      const mentions = agents
        .filter((agent) => (agent.mode === 'subagent' || agent.mode === 'all') && !agent.hidden)
        .map((agent) => agent.id as string)
        .sort();
      expect(picker).toEqual(['both', 'build', 'plan', 'visible']);
      expect(mentions).toEqual(['both', 'explore', 'general', 'sub']);
      expect(byId.get('visible')).toMatchObject({ description: 'Visible one', mode: 'primary' });
      expect(byId.get('hid')).toMatchObject({ mode: 'primary', hidden: true });
    });
  });

  describe('SPEC-CHAT-09 (P9): GET /api/fs/find', () => {
    /** A workspace with files for the finder; `.gitignore` names `ignored.txt` and `build/`. */
    async function withTree() {
      const { sandbox } = await prepare();
      const put = (path: string, content = 'x\n') => {
        mkdirSync(join(sandbox.work, path, '..'), { recursive: true });
        writeFileSync(join(sandbox.work, path), content);
      };
      for (const path of [
        'src/app.ts',
        'src/application.ts',
        'src/Zapp.ts',
        'src/main.ts',
        'lib/app/main.ts',
        'README.md',
        'docs/App Guide.md',
        'ignored.txt',
        'build/out.js',
        'node_modules/pkg/app.js',
        '.hidden/app.txt',
        '.env',
        'a/b/c/d/e/deep-app.ts',
      ]) {
        put(path);
      }
      put('.gitignore', 'ignored.txt\nbuild/\n');
      mkdirSync(join(sandbox.work, 'emptydir'));
      mkdirSync(join(sandbox.work, 'appdir'));
      const instance = await startOpencode({ binary, sandbox });
      const find = async (query: string, extra = '') =>
        instance.api('GET', `/api/fs/find?query=${encodeURIComponent(query)}${extra}`);
      const paths = async (query: string, extra = '') =>
        ((await find(query, extra)).body.data as { path: string; type: string }[]).map(
          (entry) => entry.path,
        );
      return { sandbox, instance, find, paths, put };
    }

    it('finds by a case-insensitive fuzzy match on the path, best match first; entries are `{path, type}` with a trailing slash on directories, relative to the folder; no match, an empty query or a query that is only `../` give []', async () => {
      const { sandbox, find, paths } = await withTree();
      const found = await eventually('the finder answers', async () => {
        const listed = await paths('app');
        return listed.length > 0 ? listed : undefined;
      });
      const entries = (await find('app')).body.data as { path: string; type: string }[];
      expect((await find('app')).body.location).toEqual({ directory: sandbox.work });
      for (const entry of entries) {
        expect(Object.keys(entry).sort()).toEqual(['path', 'type']);
        expect(entry.type === 'directory').toBe(entry.path.endsWith('/'));
        expect(entry.path.startsWith('/')).toBe(false);
      }
      // Ranking: the exact name before the prefix before a match inside a word.
      expect(found).toEqual(
        expect.arrayContaining(['src/app.ts', 'src/application.ts', 'src/Zapp.ts']),
      );
      expect(found.indexOf('src/app.ts')).toBeLessThan(found.indexOf('src/application.ts'));
      expect(found.indexOf('src/application.ts')).toBeLessThan(found.indexOf('src/Zapp.ts'));
      // Case-insensitive; a space and a path work; a glob does not.
      expect(await paths('APP')).toEqual(found);
      expect(await paths('App Guide')).toEqual(['docs/App Guide.md']);
      expect((await paths('src/app')).slice(0, 2)).toEqual(['src/app.ts', 'src/application.ts']);
      expect(await paths('*.md')).toEqual([]);
      // A fuzzy match is a subsequence: "deep" also finds `node_modules/pkg/`.
      expect(await paths('deep')).toEqual(
        expect.arrayContaining(['a/b/c/d/e/deep-app.ts', 'node_modules/pkg/']),
      );
      // 0: nothing found, an empty query, a path that leaves the folder.
      expect(await paths('zzzqqq')).toEqual([]);
      expect(await paths('')).toEqual([]);
      expect(await paths('../')).toEqual([]);
    });

    it('does not apply `.gitignore`, hidden or `node_modules`: ignored files, `build/`, dot folders, `.env` and `node_modules` are found like any other; a directory is found only while a file below it is (an empty folder is not)', async () => {
      const { paths } = await withTree();
      await eventually('the finder answers', async () =>
        (await paths('app')).length > 0 ? true : undefined,
      );
      expect(await paths('ignored')).toEqual(['ignored.txt']);
      expect(await paths('out')).toEqual(['build/out.js']);
      expect(await paths('hidden')).toEqual(
        expect.arrayContaining(['.hidden/', '.hidden/app.txt']),
      );
      expect(await paths('env')).toEqual(['.env']);
      expect(await paths('pkg')).toEqual(
        expect.arrayContaining(['node_modules/pkg/', 'node_modules/pkg/app.js']),
      );
      expect(await paths('emptydir')).toEqual([]);
      expect(await paths('appdir')).toEqual([]);
      expect(await paths('lib')).toEqual(expect.arrayContaining(['lib/', 'lib/app/']));
    });

    it('`type` keeps files or directories only; an unknown type, a missing `query` and a `limit` that is not a positive integer are 400; the default `limit` is 50 and nothing caps it; `location[directory]` moves the search, an unknown folder is 404', async () => {
      const { sandbox, instance, find, paths, put } = await withTree();
      await eventually('the finder answers', async () =>
        (await paths('app')).length > 0 ? true : undefined,
      );
      expect(await paths('app', '&type=directory')).toEqual(['lib/app/']);
      const files = await paths('app', '&type=file');
      expect(files.every((path) => !path.endsWith('/'))).toBe(true);
      expect(files).toEqual((await paths('app')).filter((path) => !path.endsWith('/')));

      expect((await find('app', '&type=symlink')).status).toBe(400);
      expect((await instance.api('GET', '/api/fs/find')).status).toBe(400);
      for (const limit of ['0', '-1', 'abc', '1.5', '']) {
        expect((await find('app', `&limit=${limit}`)).status).toBe(400);
      }
      expect(await paths('app', '&limit=1')).toHaveLength(1);
      expect(await paths('app', '&limit=2')).toEqual((await paths('app')).slice(0, 2));
      expect((await find('app', '&limit=1000000')).status).toBe(200);

      // A very large folder: 1,200 files; 50 by default, as many as asked for up to all of them.
      for (let index = 0; index < 1200; index += 1) put(`many/file-${String(index)}.txt`);
      await eventually('the large folder is found', async () =>
        (await paths('file-', '&limit=2000')).length === 1200 ? true : undefined,
      );
      expect(await paths('file-')).toHaveLength(50);
      expect(await paths('file-', '&limit=1000')).toHaveLength(1000);
      expect(await paths('file-', '&limit=5000')).toHaveLength(1200);

      const other = join(sandbox.root, 'other');
      mkdirSync(other);
      writeFileSync(join(other, 'app-other.ts'), 'x');
      const moved = await instance.api(
        'GET',
        `/api/fs/find?query=app&location[directory]=${encodeURIComponent(other)}`,
      );
      expect(moved.body.data).toEqual([{ path: 'app-other.ts', type: 'file' }]);
      expect(
        (
          await instance.api(
            'GET',
            `/api/fs/find?query=app&location[directory]=${encodeURIComponent('/nonexistent-folder')}`,
          )
        ).status,
      ).toBe(404);
    });

    it('a query of 1,000 characters is answered (200, nothing found); one of 100,000 is refused by the server with 431 before it is handled', async () => {
      const { find, paths } = await withTree();
      await eventually('the finder answers', async () =>
        (await paths('app')).length > 0 ? true : undefined,
      );
      const long = await find('a'.repeat(1000));
      expect(long.status).toBe(200);
      expect(long.body.data).toEqual([]);
      expect((await find('a'.repeat(100_000))).status).toBe(431);
    });
  });
});
