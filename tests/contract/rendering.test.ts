// What the chat editor renders (SPEC-CHAT-03, SPEC-CHAT-04, SPEC-API-10) against the released
// binaries and the mock LLM: the history pages, and the events of a full turn, recorded into the
// fixture the webview tests replay (tests/webview/fixtures). `RECORD_FIXTURES=1` writes the
// fixture anew (OpenCode 2.4.2); without it, the test checks that the recorded events still have
// the shape OpenCode sends.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanUp,
  createSession,
  eventsOf,
  type OpenCodeEvent,
  prepare,
  runTurn,
  type Sandbox,
  startOpencode,
} from './harness';
import { afterTool, both, fromUser, notAfterTool } from './mock-llm';
import { TARGETS } from './versions';

afterEach(cleanUp);

/** The version the fixture is recorded from. */
const FIXTURE_VERSION = '2.4.2';
const FIXTURE = join(import.meta.dirname, '..', 'webview', 'fixtures', 'render-turn.json');

/** The answer of the recorded turn: every Markdown element of SPEC-CHAT-03, and an XSS string. */
const ANSWER = [
  '## Result',
  '',
  'The file says **contract**, the shell printed `hello` and *nothing* ~~else~~.',
  '',
  '- [x] read `notes.txt`',
  '- [ ] run the tests',
  '',
  '1. first',
  '2. second',
  '',
  '> quoted',
  '',
  '| Tool | Status |',
  '| :--- | ---: |',
  '| read | done |',
  '',
  '```ts',
  'const answer: number = 42;',
  'console.log(`<b>${answer}</b>`);',
  '```',
  '',
  '---',
  '',
  'See [the docs](https://opencode.ai/docs), [this](javascript:alert(1)) and',
  '![a picture](https://opencode.ai/logo.png).  ',
  '<img src=x onerror=alert(1)>',
].join('\n');

const REASONING = 'The file was read and the command ran.\nNow the **answer**.';

/**
 * The recorded events without what differs from run to run or names this machine: IDs become
 * `<prefix>_<n>` in the order they appear, times count from the first event, and the sandbox
 * paths become `/workspace` and `/sandbox`.
 */
function normalize(value: unknown, sandbox: Sandbox, start: number): unknown {
  let text = JSON.stringify(value)
    .replaceAll(sandbox.work, '/workspace')
    .replaceAll(sandbox.root, '/sandbox');
  const ids = new Map<string, string>();
  const counts = new Map<string, number>();
  text = text.replace(
    /\b(ses|msg|prt|inb|evt|call|per|frm|sh)_[A-Za-z0-9_]+/g,
    (id, prefix: string) => {
      let mapped = ids.get(id);
      if (!mapped) {
        const n = (counts.get(prefix) ?? 0) + 1;
        counts.set(prefix, n);
        mapped = `${prefix}_${String(n)}`;
        ids.set(id, mapped);
      }
      return mapped;
    },
  );
  // Epoch milliseconds (2001 to 2286) count from 1.8e12 plus the time since the first event.
  return JSON.parse(text, (_key, entry: unknown) =>
    typeof entry === 'number' && entry > 1e12 && entry < 1e13 ? 1.8e12 + (entry - start) : entry,
  );
}

/** Event types with the fields of their payload: what the fixture must keep in step with. */
function shape(events: readonly OpenCodeEvent[]): string[] {
  return [
    ...new Set(
      events.map(
        (event) =>
          `${event.type}: ${Object.keys(event.data ?? {})
            .sort()
            .join(',')}`,
      ),
    ),
  ].sort();
}

const fixtureTarget = TARGETS.find((target) => target.version === FIXTURE_VERSION);

describe.skipIf(!fixtureTarget)(`OpenCode ${FIXTURE_VERSION}: rendering fixture`, () => {
  it('records a turn with reasoning, Markdown, code and read, shell and failing tool calls', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary: fixtureTarget?.binary ?? '', sandbox });
    const stream = await instance.events();
    writeFileSync(join(sandbox.work, 'notes.txt'), 'contract\nsecond line\n');
    const from = stream.mark();
    const session = await createSession(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('RENDER'), notAfterTool),
        calls: [{ name: 'read', args: { path: 'notes.txt' } }],
      },
      {
        kind: 'tools',
        when: both(fromUser('RENDER'), (request) => {
          const results = request.body.messages?.filter((message) => message.role === 'tool');
          return afterTool(request) && results?.length === 1;
        }),
        calls: [
          { name: 'shell', args: { command: 'echo hello' } },
          { name: 'read', args: { path: 'missing.txt' } },
        ],
      },
      {
        kind: 'text',
        when: both(fromUser('RENDER'), afterTool),
        reasoning: REASONING,
        text: ANSWER,
        chunk: 9,
      },
    );
    expect((await runTurn(instance, stream, session.id, 'RENDER')).type).toBe(
      'session.execution.succeeded',
    );
    const events = eventsOf(stream, session.id, from);
    const history = await instance.api(
      'GET',
      `/api/session/${session.id as string}/message?limit=50`,
    );
    expect(history.status).toBe(200);

    const types = events.map((event) => event.type);
    for (const type of [
      'session.created',
      'session.reasoning.delta',
      'session.text.delta',
      'session.tool.success',
      'session.tool.failed',
      'session.step.ended',
    ]) {
      expect(types, type).toContain(type);
    }
    expect(types.filter((type) => type === 'session.text.delta').length).toBeGreaterThan(2);
    const start = Number(events[0]?.created ?? Date.now());
    // One pass, so that events and history name the same message with the same ID. The cursors
    // are opaque: the webview tests do not page.
    const recorded = normalize(
      {
        opencode: FIXTURE_VERSION,
        answer: ANSWER,
        events,
        history: { data: history.body.data, cursor: {} },
      },
      sandbox,
      start,
    ) as { events: OpenCodeEvent[] };
    if (process.env.RECORD_FIXTURES === '1') {
      writeFileSync(FIXTURE, `${JSON.stringify(recorded, null, 2)}\n`);
    } else {
      const committed = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { events: OpenCodeEvent[] };
      expect(shape(committed.events)).toEqual(shape(recorded.events));
    }
  });
});

describe.each(TARGETS)('OpenCode $version: history pages (SPEC-API-10)', ({ binary }) => {
  it('lists the history newest first; `cursor.next` gives the next older page, also after the last one', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const session = await createSession(instance, sandbox.work);
    for (const marker of ['ONE', 'TWO', 'THREE']) {
      mock.script({ kind: 'text', when: fromUser(marker), text: `Answer ${marker}` });
      await runTurn(instance, stream, session.id, marker);
    }
    const path = `/api/session/${session.id as string}/message`;
    const page = async (limit: number, cursor?: string) => {
      const query = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const answer = await instance.api('GET', `${path}?limit=${String(limit)}${query}`);
      expect(answer.status).toBe(200);
      return {
        ids: (answer.body.data as { id: string }[]).map((message) => message.id),
        created: (answer.body.data as { time: { created: number } }[]).map(
          (message) => message.time.created,
        ),
        next: (answer.body.cursor?.next ?? undefined) as string | undefined,
      };
    };
    const all = await page(50);
    expect(all.ids.length).toBeGreaterThan(4);
    expect(all.created).toEqual([...all.created].sort((a, b) => b - a));
    // A page shorter than the limit is the last; its `next` cursor gives an empty page.
    expect(all.next).toBeDefined();
    expect((await page(50, all.next)).ids).toEqual([]);

    const paged: string[] = [];
    let cursor: string | undefined;
    for (let round = 0; round < 20; round++) {
      const next = await page(2, cursor);
      paged.push(...next.ids);
      cursor = next.next;
      if (next.ids.length < 2 || cursor === undefined) break;
    }
    expect(paged).toEqual(all.ids);
  });
});
