// Contract baseline (SPEC-DIST-04 AC-1): the routes and events v0.2.0 uses, with the fields the
// extension reads, in every tested OpenCode version. A missing route or field fails here.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SESSION_ID } from '../../src/chat/checks';
import {
  cleanUp,
  createSession,
  eventually,
  eventsOf,
  executionEnd,
  MODEL,
  prepare,
  prompt,
  PROVIDER,
  runTurn,
  startOpencode,
  typesOf,
} from './harness';
import { afterTool, both, fromUser, type MockLlm, notAfterTool, TITLE, USAGE } from './mock-llm';
import { TARGETS } from './versions';

afterEach(cleanUp);

const STEP_TOKENS = {
  input: USAGE.prompt_tokens,
  output: USAGE.completion_tokens,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};
// The mock model costs $1 per million input and $10 per million output tokens.
const STEP_COST = (USAGE.prompt_tokens * 1 + USAGE.completion_tokens * 10) / 1e6;

/** The `location` query of the catalog routes (deepObject style). */
const location = (directory: string) => `?location[directory]=${encodeURIComponent(directory)}`;

/** Waits until the mock LLM got the request of a prompt (a hanging answer sends no event). */
const asked = (mock: MockLlm, marker: string) =>
  eventually(`the model got ${marker}`, () =>
    mock.turns().some(fromUser(marker)) ? true : undefined,
  );

/** The routes of the API baseline (overview §4), as in the OpenAPI document. */
const ROUTES = [
  'GET /api/info',
  'GET /api/event',
  'GET /api/session',
  'POST /api/session',
  'GET /api/session/{sessionID}',
  'PATCH /api/session/{sessionID}',
  'DELETE /api/session/{sessionID}',
  'GET /api/session/active',
  'GET /api/session/{sessionID}/message',
  'POST /api/session/{sessionID}/prompt',
  'GET /api/session/{sessionID}/inbox',
  'PATCH /api/session/{sessionID}/inbox/{inboxID}',
  'DELETE /api/session/{sessionID}/inbox/{inboxID}',
  'POST /api/session/{sessionID}/interrupt',
  'POST /api/session/{sessionID}/command',
  'GET /api/command',
  'POST /api/session/{sessionID}/compact',
  'POST /api/session/{sessionID}/agent',
  'POST /api/session/{sessionID}/model',
  'GET /api/session/{sessionID}/diff',
  'POST /api/session/{sessionID}/revert/stage',
  'POST /api/session/{sessionID}/revert/commit',
  'DELETE /api/session/{sessionID}/revert',
  'POST /api/session/{sessionID}/synthetic',
  'POST /api/experimental/fs/watch',
  'DELETE /api/experimental/fs/watch',
  'GET /api/permission/request',
  'GET /api/session/{sessionID}/permission',
  'POST /api/session/{sessionID}/permission/{requestID}/reply',
  'GET /api/permission/saved',
  'DELETE /api/permission/saved/{id}',
  'GET /api/form',
  'GET /api/session/{sessionID}/form',
  'GET /api/session/{sessionID}/form/{formID}',
  'POST /api/session/{sessionID}/form/{formID}/reply',
  'POST /api/session/{sessionID}/fork',
  'GET /api/agent',
  'GET /api/config',
  'GET /api/model',
  'GET /api/model/default',
  'GET /api/provider',
  'GET /api/mcp',
  'GET /api/integration',
  'GET /api/credential',
  'GET /api/fs/find',
];

/** The event types of the event mapping (SPEC-API-03). */
const EVENTS = [
  'session.created',
  'session.renamed',
  'session.deleted',
  'session.archived',
  'session.forked',
  'session.moved',
  'session.metadata.updated',
  'session.permissions',
  'session.retry.scheduled',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.step.started',
  'session.step.first-token',
  'session.step.streamed',
  'session.step.ended',
  'session.step.failed',
  'session.text.started',
  'session.text.delta',
  'session.text.ended',
  'session.reasoning.started',
  'session.reasoning.delta',
  'session.reasoning.ended',
  'session.tool.input.started',
  'session.tool.input.delta',
  'session.tool.input.ended',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
  'session.usage.updated',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.inbox.cancelled',
  'session.inbox.delivery.changed',
  'session.compaction.started',
  'session.compaction.delta',
  'session.compaction.ended',
  'session.compaction.failed',
  'session.agent.selected',
  'session.model.selected',
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
  'mcp.status.changed',
  'filesystem.changed',
  'agent.updated',
  'model.updated',
  'provider.updated',
  'integration.updated',
  'credential.updated',
  'credential.switched',
  'models-dev.refreshed',
];

describe.each(TARGETS)('OpenCode $version', ({ binary, version }) => {
  it('documents every route of the API baseline and every mapped event type in /openapi.json', async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const document = await instance.api('GET', '/openapi.json');
    expect(document.status).toBe(200);
    const paths = document.body.paths as Record<string, Record<string, unknown>>;
    const routes = Object.entries(paths).flatMap(([path, operations]) =>
      Object.keys(operations).map((method) => `${method.toUpperCase()} ${path}`),
    );
    expect(routes).toEqual(expect.arrayContaining(ROUTES));
    const union = document.body.components.schemas.V2Event.anyOf as { $ref: string }[];
    const events = union.map((entry) => entry.$ref.replace('#/components/schemas/', ''));
    expect(events).toEqual(expect.arrayContaining(EVENTS));
    // Named in earlier drafts of SPEC-API-03, absent in 2.4.x.
    for (const absent of [
      'session.updated',
      'session.message',
      'session.message.content.updated',
      'session.usage.recorded',
      'permission.rejected',
    ]) {
      expect(events).not.toContain(absent);
    }
  });

  it('serves /api/info with Basic auth only, on loopback (SPEC-INST-03 AC-1)', async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    expect(new URL(instance.url).hostname).toBe('127.0.0.1');
    expect((await fetch(`${instance.url}/api/info`)).status).toBe(401);
    const wrong = await fetch(`${instance.url}/api/info`, {
      headers: { authorization: `Basic ${Buffer.from('opencode:wrong').toString('base64')}` },
    });
    expect(wrong.status).toBe(401);
    const info = await instance.api('GET', '/api/info');
    expect(info.status).toBe(200);
    expect(info.body).toMatchObject({ version, pid: instance.child.pid });
  });

  it('writes only its own database (SPEC-INST-03 AC-2)', async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    await createSession(instance, sandbox.work);
    expect(instance.db && existsSync(instance.db)).toBe(true);
    expect(existsSync(join(sandbox.data, 'opencode', 'opencode.db'))).toBe(false);
  });

  it('ends with exit code 0 when stdin closes (SPEC-INST-05)', async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    expect(await instance.stop()).toBe(0);
  });

  it('keeps OPENCODE_PASSWORD out of tool environments (SPEC-INST-03 AC-3)', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const session = await createSession(instance, sandbox.work);
    mock.script({
      kind: 'tools',
      when: both(fromUser('ENV'), notAfterTool),
      calls: [{ name: 'shell', args: { command: 'env' } }],
    });
    expect((await runTurn(instance, stream, session.id, 'ENV')).type).toBe(
      'session.execution.succeeded',
    );
    const result = eventsOf(stream, session.id).find(
      (event) => event.type === 'session.tool.success',
    );
    const output = JSON.stringify(result?.data.content);
    expect(output).toContain(`HOME=${sandbox.home}`);
    expect(output).not.toContain('OPENCODE_PASSWORD');
    expect(output).not.toContain(instance.password);
  });

  it('lists the configured provider and model in /api/provider, /api/model and /api/model/default', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const at = location(sandbox.work);
    // The catalog of a location loads in the background on its first use: the lists are empty
    // until then (`provider.updated`, `model.updated`).
    const provider = await eventually('the mock provider is listed', async () => {
      const providers = await instance.api('GET', `/api/provider${at}`);
      return (providers.body.data as any[]).find((entry) => entry.id === PROVIDER);
    });
    expect(provider).toMatchObject({
      id: PROVIDER,
      name: 'Mock LLM',
      settings: { baseURL: mock.url },
    });
    // The provider can be listed before its model: wait for the model too.
    const models = await eventually('the mock model is listed', async () => {
      const found = await instance.api('GET', `/api/model${at}`);
      const listed = (found.body.data as any[] | undefined)?.some(
        (entry) => entry.providerID === PROVIDER,
      );
      return listed ? found : undefined;
    });
    expect(models.status).toBe(200);
    const model = (models.body.data as any[]).find((entry) => entry.providerID === PROVIDER);
    expect(model).toMatchObject({
      id: MODEL,
      providerID: PROVIDER,
      name: 'Mock model',
      limit: { context: 100_000, output: 4096 },
      cost: [{ input: 1, output: 10 }],
    });
    const fallback = await instance.api('GET', `/api/model/default${at}`);
    expect(fallback.body.data).toMatchObject({ id: MODEL, providerID: PROVIDER });
  });

  it('lists agents with mode and permissions in /api/agent', async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const agents = await eventually('agents are listed', async () => {
      const listed = await instance.api('GET', `/api/agent${location(sandbox.work)}`);
      return (listed.body.data as unknown[]).length > 0 ? listed : undefined;
    });
    expect(agents.status).toBe(200);
    const byId = new Map((agents.body.data as any[]).map((agent) => [agent.id, agent]));
    expect(byId.get('build')).toMatchObject({ mode: 'primary', hidden: false });
    expect(byId.get('general')).toMatchObject({ mode: 'subagent' });
    for (const agent of byId.values()) {
      expect(agent.permissions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ action: expect.any(String), resource: expect.any(String) }),
        ]),
      );
    }
  });

  // #356: the session rules review mode "per change" writes (SPEC-PERM-06).
  it('replaces the session rules with PATCH {permissions}: session.permissions and GET carry the new list; GET /api/config lists the config documents', async () => {
    const { sandbox } = await prepare({
      config: { permissions: [{ action: 'shell', resource: '*', effect: 'ask' }] },
    });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const session = await createSession(instance, sandbox.work);
    const rules = [
      { action: 'edit', resource: '*', effect: 'ask' },
      { action: 'edit', resource: 'secret/*', effect: 'deny' },
    ];
    for (const permissions of [rules, rules.slice(1), []]) {
      const from = stream.mark();
      const patched = await instance.api('PATCH', `/api/session/${session.id}`, { permissions });
      expect(patched.status).toBe(204);
      const event = await stream.waitFor(
        'session.permissions',
        (e) => e.type === 'session.permissions' && e.data.sessionID === session.id,
        { from },
      );
      expect(event.data).toEqual({ sessionID: session.id, permissions });
      const fetched = await instance.api('GET', `/api/session/${session.id}`);
      expect(fetched.body.data.permissions).toEqual(permissions);
    }
    const config = await instance.api('GET', '/api/config');
    expect(config.status).toBe(200);
    expect(config.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'document',
          info: expect.objectContaining({
            permissions: [{ action: 'shell', resource: '*', effect: 'ask' }],
          }),
        }),
      ]),
    );
  });

  it('creates, gets, lists, renames, updates metadata of and deletes sessions', async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const session = await createSession(instance, sandbox.work, {
      title: 'First',
      metadata: { vscodeExt: { reviewMode: 'perTask' } },
    });
    // The chat editor accepts session IDs of these characters only (src/chat/checks.ts).
    expect(session.id).toMatch(SESSION_ID);
    expect(session).toMatchObject({
      id: expect.stringMatching(/^ses_/),
      title: 'First',
      location: { directory: sandbox.work },
      metadata: { vscodeExt: { reviewMode: 'perTask' } },
      cost: 0,
      tokens: { input: 0, output: 0 },
      time: { created: expect.any(Number), updated: expect.any(Number) },
    });
    await stream.waitFor('session.created', (event) => event.type === 'session.created');
    expect(eventsOf(stream, session.id)[0]?.data).toMatchObject({
      sessionID: session.id,
      location: { directory: sandbox.work },
      metadata: { vscodeExt: { reviewMode: 'perTask' } },
    });

    const fetched = await instance.api('GET', `/api/session/${session.id}`);
    expect(fetched.body.data).toMatchObject({ id: session.id, title: 'First' });

    const renamed = await instance.api('PATCH', `/api/session/${session.id}`, { title: 'Second' });
    expect(renamed.status).toBe(204);
    await stream.waitFor('session.renamed', (event) => event.type === 'session.renamed');
    const updated = await instance.api('PATCH', `/api/session/${session.id}`, {
      metadata: { vscodeExt: { reviewMode: 'perChange' } },
    });
    expect(updated.status).toBe(204);
    const metadata = await stream.waitFor(
      'session.metadata.updated',
      (event) => event.type === 'session.metadata.updated',
    );
    expect(metadata.data).toEqual({
      sessionID: session.id,
      metadata: { vscodeExt: { reviewMode: 'perChange' } },
    });

    const listed = await instance.api('GET', '/api/session');
    expect(listed.status).toBe(200);
    expect(listed.body.data).toEqual([
      expect.objectContaining({ id: session.id, title: 'Second' }),
    ]);
    expect(listed.body.cursor).toBeDefined();

    expect((await instance.api('DELETE', `/api/session/${session.id}`)).status).toBe(204);
    await stream.waitFor('session.deleted', (event) => event.type === 'session.deleted');
    expect((await instance.api('GET', `/api/session/${session.id}`)).status).toBe(404);
  });

  it('streams a turn with reasoning, text, usage and a durable history', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    await stream.waitFor('server.connected', (event) => event.type === 'server.connected');
    const session = await createSession(instance, sandbox.work);
    mock.script({
      kind: 'text',
      when: fromUser('HELLO'),
      reasoning: 'Thinking.',
      text: 'Hello there.',
    });
    const user = await prompt(instance, session.id, { text: 'HELLO' });
    expect(user).toMatchObject({
      id: expect.stringMatching(/^msg_/),
      sessionID: session.id,
      type: 'user',
    });
    expect((await executionEnd(stream, session.id)).type).toBe('session.execution.succeeded');

    const types = typesOf(stream, session.id);
    for (const type of [
      'session.inbox.enqueued',
      'session.execution.started',
      'session.inbox.delivered',
      'session.step.started',
      'session.step.first-token',
      'session.reasoning.started',
      'session.reasoning.delta',
      'session.reasoning.ended',
      'session.text.started',
      'session.text.delta',
      'session.text.ended',
      'session.step.ended',
      'session.usage.updated',
      'session.renamed',
      'session.execution.succeeded',
    ]) {
      expect(types, type).toContain(type);
    }
    // In the event schema, but not sent: busy and idle come from session.execution.* (SPEC-API-03).
    expect(types).not.toContain('session.status');
    expect(types).not.toContain('session.idle');
    const events = eventsOf(stream, session.id);
    const of = (type: string) => events.find((event) => event.type === type)?.data;
    const started = of('session.step.started');
    expect(started).toMatchObject({
      assistantMessageID: expect.stringMatching(/^msg_/),
      agent: 'build',
      model: { id: MODEL, providerID: PROVIDER },
    });
    const message = started.assistantMessageID as string;
    expect(of('session.text.delta')).toMatchObject({
      assistantMessageID: message,
      delta: expect.any(String),
    });
    expect(of('session.text.ended')).toMatchObject({
      assistantMessageID: message,
      text: 'Hello there.',
    });
    expect(of('session.reasoning.ended')).toMatchObject({
      assistantMessageID: message,
      text: 'Thinking.',
    });
    expect(of('session.step.ended')).toMatchObject({
      assistantMessageID: message,
      finish: 'stop',
      tokens: STEP_TOKENS,
      cost: STEP_COST,
    });
    expect(of('session.renamed')).toMatchObject({ title: TITLE });
    expect(of('session.inbox.delivered')).toMatchObject({ inboxID: user.id });

    const history = await instance.api('GET', `/api/session/${session.id}/message`);
    expect(history.status).toBe(200);
    expect(history.body.cursor).toBeDefined();
    // Newest first: the end-of-turn marker, the answer, the prompt.
    expect(history.body.data).toEqual([
      expect.objectContaining({ type: 'idle', outcome: 'succeeded' }),
      expect.objectContaining({
        id: message,
        type: 'assistant',
        agent: 'build',
        model: { id: MODEL, providerID: PROVIDER },
        finish: 'stop',
        tokens: STEP_TOKENS,
        cost: STEP_COST,
        time: expect.objectContaining({
          created: expect.any(Number),
          completed: expect.any(Number),
        }),
        content: [
          expect.objectContaining({ type: 'reasoning', text: 'Thinking.' }),
          expect.objectContaining({ type: 'text', text: 'Hello there.' }),
        ],
      }),
      expect.objectContaining({ id: user.id, type: 'user', text: 'HELLO' }),
    ]);
    const after = await instance.api('GET', `/api/session/${session.id}`);
    // The title request is billed to the session too (spike F4).
    expect(after.body.data).toMatchObject({
      outcome: 'succeeded',
      title: TITLE,
      tokens: { input: 2 * USAGE.prompt_tokens, output: 2 * USAGE.completion_tokens },
      time: { busy: expect.any(Number), idle: expect.any(Number) },
    });
  });

  it('reports running sessions in /api/session/active', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const session = await createSession(instance, sandbox.work);
    mock.script({ kind: 'hang', when: fromUser('WAIT') });
    await prompt(instance, session.id, { text: 'WAIT' });
    await asked(mock, 'WAIT');
    const active = await instance.api('GET', '/api/session/active');
    expect(active.body).toEqual({ data: { [session.id]: { type: 'running' } } });
    mock.release();
    await executionEnd(stream, session.id);
    await eventually('no session is active', async () => {
      const after = await instance.api('GET', '/api/session/active');
      return Object.keys(after.body.data as object).length === 0 ? true : undefined;
    });
  });

  it('streams tool calls with input, call, result and a tool part', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    writeFileSync(join(sandbox.work, 'notes.txt'), 'contract\n');
    const session = await createSession(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('TOOLS'), notAfterTool),
        calls: [{ name: 'read', args: { path: 'notes.txt' } }],
      },
      { kind: 'text', when: both(fromUser('TOOLS'), afterTool), text: 'Read it.' },
    );
    expect((await runTurn(instance, stream, session.id, 'TOOLS')).type).toBe(
      'session.execution.succeeded',
    );
    const events = eventsOf(stream, session.id);
    const of = (type: string) => events.find((event) => event.type === type)?.data;
    expect(of('session.tool.input.started')).toMatchObject({
      assistantMessageID: expect.stringMatching(/^msg_/),
      id: expect.any(String),
      name: 'read',
    });
    const id = of('session.tool.input.started').id as string;
    expect(of('session.tool.input.ended')).toMatchObject({
      id,
      text: JSON.stringify({ path: 'notes.txt' }),
    });
    expect(of('session.tool.called')).toMatchObject({ id, input: { path: 'notes.txt' } });
    expect(of('session.tool.success')).toMatchObject({ id, content: expect.any(Array) });
    expect(JSON.stringify(of('session.tool.success').content)).toContain('contract');
    expect(of('session.step.ended')).toMatchObject({ finish: 'tool-calls' });
    // The tool result went back to the model.
    expect(mock.turns().at(-1)?.body.messages?.at(-1)?.role).toBe('tool');

    const history = await instance.api('GET', `/api/session/${session.id}/message`);
    const part = (history.body.data as any[])
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((entry) => entry.type === 'tool');
    expect(part).toMatchObject({
      type: 'tool',
      id,
      name: 'read',
      state: { status: 'completed', input: { path: 'notes.txt' } },
    });
  });

  it('queues, edits and removes inbox messages and interrupts a turn', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const session = await createSession(instance, sandbox.work);
    mock.script({ kind: 'hang', when: fromUser('BUSY') });
    await prompt(instance, session.id, { text: 'BUSY' });
    await asked(mock, 'BUSY');

    const first = await prompt(instance, session.id, { text: 'LATER 1', delivery: 'queue' });
    const second = await prompt(instance, session.id, { text: 'LATER 2', delivery: 'queue' });
    expect(first).toMatchObject({ delivery: 'queue', payload: { text: 'LATER 1' } });
    const inbox = await instance.api('GET', `/api/session/${session.id}/inbox`);
    expect(inbox.body.data).toEqual([
      expect.objectContaining({
        id: first.id,
        type: 'user',
        delivery: 'queue',
        payload: { text: 'LATER 1' },
      }),
      expect.objectContaining({ id: second.id, delivery: 'queue' }),
    ]);
    const patched = await instance.api('PATCH', `/api/session/${session.id}/inbox/${first.id}`, {
      delivery: 'steer',
    });
    expect(patched.status).toBeLessThan(300);
    await stream.waitFor(
      'session.inbox.delivery.changed',
      (event) => event.type === 'session.inbox.delivery.changed',
    );
    const removed = await instance.api('DELETE', `/api/session/${session.id}/inbox/${second.id}`);
    expect(removed.status).toBeLessThan(300);
    await stream.waitFor(
      'session.inbox.cancelled',
      (event) => event.type === 'session.inbox.cancelled',
    );

    const from = stream.mark();
    const interrupted = await instance.api('POST', `/api/session/${session.id}/interrupt`);
    expect(interrupted.body).toEqual({ interrupted: true });
    const end = await executionEnd(stream, session.id, { from });
    expect(end.data).toEqual({ sessionID: session.id, reason: 'user' });
    const failed = eventsOf(stream, session.id, from).find(
      (event) => event.type === 'session.step.failed',
    );
    expect(failed?.data.error).toEqual({ type: 'aborted', message: 'Step interrupted' });
  });

  it('asks for permissions and takes replies (SPEC-PERM)', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    const session = await createSession(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('SECRET'), notAfterTool),
        calls: [{ name: 'read', args: { path: '.env' } }],
      },
      { kind: 'text', when: both(fromUser('SECRET'), afterTool), text: 'Done.' },
    );
    await prompt(instance, session.id, { text: 'SECRET' });
    const asked = await stream.waitFor(
      'permission.asked',
      (event) => event.type === 'permission.asked',
    );
    expect(asked.data).toMatchObject({
      id: expect.stringMatching(/^per_/),
      sessionID: session.id,
      action: 'read',
      resources: ['.env'],
      save: expect.any(Array),
      source: { type: 'tool', messageID: expect.stringMatching(/^msg_/), id: expect.any(String) },
    });
    const request = asked.data;
    const all = await instance.api('GET', '/api/permission/request');
    expect(all.status).toBe(200);
    expect(all.body).toEqual({ location: { directory: sandbox.work }, data: [request] });
    const own = await instance.api('GET', `/api/session/${session.id}/permission`);
    expect(own.body).toEqual({ data: [request] });

    const replied = await instance.api(
      'POST',
      `/api/session/${session.id}/permission/${request.id as string}/reply`,
      { decision: 'once' },
    );
    expect(replied.status).toBe(204);
    const event = await stream.waitFor(
      'permission.replied',
      (e) => e.type === 'permission.replied',
    );
    expect(event.data).toEqual({ sessionID: session.id, requestID: request.id, reply: 'once' });
    expect((await executionEnd(stream, session.id)).type).toBe('session.execution.succeeded');
    expect(
      JSON.stringify(
        eventsOf(stream, session.id).find((e) => e.type === 'session.tool.success')?.data,
      ),
    ).toContain('TOKEN=contract');
    const after = await instance.api('GET', '/api/permission/request');
    expect(after.body.data).toEqual([]);
  });

  it('creates forms for questions and takes answers (SPEC-PERM)', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const session = await createSession(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('ASK'), notAfterTool),
        calls: [
          {
            name: 'question',
            args: {
              questions: [
                {
                  question: 'Which one?',
                  header: 'Pick',
                  options: [
                    { label: 'A', description: 'first' },
                    { label: 'B', description: 'second' },
                  ],
                },
              ],
            },
          },
        ],
      },
      { kind: 'text', when: both(fromUser('ASK'), afterTool), text: 'Thanks.' },
    );
    await prompt(instance, session.id, { text: 'ASK' });
    const created = await stream.waitFor('form.created', (event) => event.type === 'form.created');
    const form = created.data.form;
    expect(form).toMatchObject({
      id: expect.stringMatching(/^frm_/),
      sessionID: session.id,
      metadata: { kind: 'question', tool: { messageID: expect.stringMatching(/^msg_/) } },
      fields: [
        expect.objectContaining({
          key: expect.any(String),
          title: 'Pick',
          description: 'Which one?',
          options: [
            expect.objectContaining({ value: 'A', label: 'A' }),
            expect.objectContaining({ value: 'B', label: 'B' }),
          ],
        }),
      ],
    });
    const all = await instance.api('GET', '/api/form');
    expect(all.body).toEqual({ location: { directory: sandbox.work }, data: [form] });
    expect((await instance.api('GET', `/api/session/${session.id}/form`)).body).toEqual({
      data: [form],
    });
    const key = form.fields[0].key as string;
    const answered = await instance.api(
      'POST',
      `/api/session/${session.id}/form/${form.id as string}/reply`,
      { answer: { [key]: 'B' } },
    );
    expect(answered.status).toBeLessThan(300);
    const replied = await stream.waitFor('form.replied', (event) => event.type === 'form.replied');
    expect(replied.data).toMatchObject({
      id: form.id,
      sessionID: session.id,
      answer: { [key]: 'B' },
    });
    expect((await executionEnd(stream, session.id)).type).toBe('session.execution.succeeded');
    expect((await instance.api('GET', '/api/form')).body.data).toEqual([]);
  });

  it('runs subagents as child sessions and lists them by parentID', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = await createSession(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('DELEGATE'), notAfterTool),
        calls: [
          {
            name: 'subagent',
            args: { agent: 'general', description: 'Child task', prompt: 'CHILD TASK' },
          },
        ],
      },
      { kind: 'text', when: fromUser('CHILD TASK'), text: 'Child result.' },
    );
    await prompt(instance, parent.id, { text: 'DELEGATE' });
    const created = await stream.waitFor(
      'child session.created',
      (event) => event.type === 'session.created' && event.data.parentID === parent.id,
    );
    expect(created.data.sessionID).toMatch(SESSION_ID);
    expect(created.data).toMatchObject({
      sessionID: expect.stringMatching(/^ses_/),
      parentID: parent.id,
      agent: 'general',
      title: 'Child task',
    });
    const child = created.data.sessionID as string;
    expect((await executionEnd(stream, child)).type).toBe('session.execution.succeeded');
    const children = await instance.api('GET', `/api/session?parentID=${parent.id}`);
    expect((children.body.data as any[]).map((session) => session.id)).toEqual([child]);
    const roots = await instance.api('GET', '/api/session?parentID=null');
    expect((roots.body.data as any[]).map((session) => session.id)).toEqual([parent.id]);
    const all = await instance.api('GET', '/api/session');
    expect((all.body.data as any[]).find((session) => session.id === child)).toMatchObject({
      parentID: parent.id,
    });
  });
});
