// NFR-REL-06, SPEC-PLAT-04 (#431): the bug report against the released OpenCode binaries and the
// mock LLM, with the log tails filled as host.ts fills them, at log level trace (OpenCode at
// `DEBUG`): a prompt, a tool call's input and output, the model's answer and a form answer reach
// neither tail nor the report.
import { afterEach, describe, expect, it } from 'vitest';
import { pathShortener } from '../../src/diagnostics/paths';
import { buildReport, type ReportFacts } from '../../src/diagnostics/report';
import { TESTED_RANGE } from '../../src/instance/opencodeVersion';
import { LogRing } from '../../src/log/ring';
import { FormBroker } from '../../src/permissions/forms';
import { format } from '../unit/l10n-format';
import { cleanUp } from './harness';
import { afterTool, both, fromUser, notAfterTool, TITLE } from './mock-llm';
import { closeStacks, connect, idle, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

/** User content, each with a marker the redaction cannot touch. */
const PROMPT = 'REPORT secret plan 7f3c';
const INPUT = 'secret input 91d2';
const ANSWER = 'secret answer 4b8e';
const FORM_ANSWER = 'secret form answer c06a';
/** The session title the model wrote: in real use it sums up the prompt. */
const MARKERS = [
  'secret plan',
  '7f3c',
  'secret input',
  '91d2',
  'secret answer',
  '4b8e',
  'c06a',
  TITLE,
];

/** The report of the stack as it is now, as collectReport of src/diagnostics/command.ts builds it. */
function reportOf(setup: Setup, rings: { extension: LogRing; server: LogRing }, version: string) {
  const { store, manager, connection, providers, sandbox } = setup;
  const roots = store.rootSessions().length;
  const facts: ReportFacts = {
    extension: { version: '0.0.0', commit: undefined, dev: false },
    opencode: {
      info: manager.instance?.version,
      binary: { version, verdict: 'supported' },
      testedRange: TESTED_RANGE,
    },
    vscode: { version: 'contract', appName: undefined },
    environment: {
      remoteName: undefined,
      uiKind: 1,
      appHost: 'desktop',
      platform: process.platform,
      release: 'contract',
      arch: process.arch,
      folders: 1,
      trusted: true,
      language: 'en',
      logLevel: 1,
      serverLogLevel: 1,
    },
    settings: [],
    state: {
      instance: manager.state,
      failure: manager.failure?.kind,
      lastExit: undefined,
      connection: connection.status.state,
      providers: providers.state,
      sessions: {
        main: roots,
        subagents: store.sessions().length - roots,
        running: store.workingSessions().length,
        waiting: store.waitingSessions().length,
        heldChanges: 0,
      },
    },
    logs: {
      extension: { lines: rings.extension.lines(), dropped: rings.extension.dropped },
      server: { lines: rings.server.lines(), dropped: rings.server.dropped },
    },
  };
  return buildReport(facts, {
    reviewLine: 'Review this before you share it.',
    shorten: pathShortener([
      { path: sandbox.root, label: '~' },
      { path: sandbox.work, label: '<workspace>' },
    ]),
    redact: setup.redact,
  });
}

describe.each(TARGETS)('OpenCode $version: bug report', ({ binary, version }) => {
  it('SPEC-PLAT-04 AC-1, NFR-REL-06: at trace, no prompt, tool input or output, answer, form answer or session title in the log tails or the report', async () => {
    const rings = { extension: new LogRing(), server: new LogRing() };
    const setup = await connect(binary, version, { rings });
    const { store, mock, connection } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const deps = {
      store,
      client: () => (connection.state === 'connected' ? connection.client : undefined),
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      t: format,
    };
    const broker = new FormBroker(deps);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('REPORT'), notAfterTool),
        calls: [{ name: 'bash', args: { command: `echo "${INPUT}"`, description: 'Echo' } }],
      },
      { kind: 'text', when: both(fromUser('REPORT'), afterTool), text: ANSWER },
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
                  options: [{ label: 'A', description: 'Option A' }],
                },
              ],
            },
          },
        ],
      },
      { kind: 'text', when: both(fromUser('ASK'), afterTool), text: 'Thanks.' },
    );

    expect(await setup.actions.send(id, PROMPT)).toEqual({ ok: true });
    await until('the first turn ended', idle(setup, id));
    // The tool ran and the model got its output: the content existed on the way.
    expect(mock.turns().find(both(fromUser('REPORT'), afterTool))?.text).toContain(INPUT);

    expect(await setup.actions.send(id, 'ASK')).toEqual({ ok: true });
    await until('a form is pending', () => store.forms().length === 1);
    const [form] = store.forms();
    if (!form) throw new Error('no form');
    expect(await broker.submit(id, form.id, { q0: FORM_ANSWER })).toEqual({ ok: true });
    await until('the second turn ended', idle(setup, id));
    expect(mock.turns().find(both(fromUser('ASK'), afterTool))?.text).toContain(FORM_ANSWER);

    // The tails are not empty: OpenCode logged at DEBUG and the extension at trace.
    expect(rings.server.lines().length).toBeGreaterThan(0);
    expect(rings.server.lines().some((line) => line.level === 'debug')).toBe(true);
    expect(rings.extension.lines().some((line) => line.level === 'trace')).toBe(true);

    const report = reportOf(setup, rings, version);
    const tails = [...rings.extension.lines(), ...rings.server.lines()].map((line) => line.text);
    for (const marker of MARKERS) {
      expect(
        tails.filter((line) => line.includes(marker)),
        marker,
      ).toEqual([]);
      expect(report.text.includes(marker), marker).toBe(false);
    }
    expect(report.text).toContain('- Sessions: 1 main session, 0 subagents');
    expect(report.text).toContain('## Log: OpenCode Server (');
    expect(report.bytes).toBeLessThan(1_000_000);
    broker.dispose();
  });
});
