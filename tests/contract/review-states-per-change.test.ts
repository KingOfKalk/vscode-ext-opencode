// The review states of review mode "per change" (SPEC-CHG-09, SPEC-CHG-10; #359), against the
// released OpenCode binaries and the mock LLM, on the extension's own stack (stack.ts), with nothing
// faked but the model, the review manager's writes and the gate `PER_CHANGE` on (off in production
// until #360): a held edit accepted on its card is `accepted` once its turn ended, read from the
// store while a chat editor holds the session and from the history while none does; a `patch` of 3
// files accepted on one card gives all 3; a shell call that wrote the accepted file after it leaves
// it unreviewed with "Changed after you accepted it"; a rejected edit gives no state.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatActionRunner } from '../../src/chat/actions';
import { viewPending } from '../../src/chat/view';
import { PermissionBroker } from '../../src/permissions/broker';
import { MetadataWriter, PER_CHANGE } from '../../src/permissions/modes';
import { PerChangeRules } from '../../src/permissions/perChange';
import { ReviewModes } from '../../src/permissions/reviewModes';
import type { FileNow } from '../../src/review/files';
import { HeldFiles } from '../../src/review/heldFiles';
import { PerChangeReview } from '../../src/review/perChangeReview';
import type { ReviewState } from '../../src/review/states';
import type { PermissionRequest } from '../../src/store/model';
import { format } from '../unit/l10n-format';
import { cleanUp, MODEL, PROVIDER } from './harness';
import {
  afterTool,
  both,
  fromUser,
  type LoggedRequest,
  notAfterTool,
  type ToolCall,
} from './mock-llm';
import { closeStacks, connect, idle, type Setup, until } from './stack';
import { TARGETS } from './versions';

beforeEach(() => {
  PER_CHANGE.enabled = true;
});

afterEach(async () => {
  PER_CHANGE.enabled = false;
  await closeStacks();
  await cleanUp();
});

const edit = (path: string, oldString: string, newString: string): ToolCall => ({
  name: 'edit',
  args: { path, oldString, newString },
});
const shell = (command: string): ToolCall => ({ name: 'shell', args: { command } });
const patch = (...lines: string[]): ToolCall => ({
  name: 'patch',
  args: { patchText: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') },
});

/** A model ID that gets the `patch` tool instead of `edit` and `write` (`probes-review` P1). */
const PATCH_MODEL = 'gpt-5-mock';

function addPatchModel(config: string): void {
  const file = join(config, 'opencode', 'opencode.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  parsed.providers[PROVIDER].models[PATCH_MODEL] = parsed.providers[PROVIDER].models[MODEL];
  writeFileSync(file, JSON.stringify(parsed, null, 2));
}

/** A request after this many tool results. */
const afterTools =
  (count: number) =>
  (request: LoggedRequest): boolean =>
    (request.body.messages ?? []).filter((message) => message.role === 'tool').length === count;

/** One window of the extension on the stack, wired as extension.ts wires it. */
function windowOf(setup: Setup) {
  const { store, connection, lines, sandbox } = setup;
  const client = () => (connection.state === 'connected' ? connection.client : undefined);
  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    info: (message: string) => lines.push(`info ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };
  const box: { rules?: PerChangeRules; modes?: ReviewModes; review?: PerChangeReview } = {};
  const held = (request: PermissionRequest) => box.rules?.held(request) === true;
  store.held = held;
  const read = (file: string): Promise<FileNow> =>
    Promise.resolve(
      !file.startsWith(sandbox.work)
        ? { state: 'unreadable' }
        : existsSync(file)
          ? { state: 'text', text: readFileSync(file, 'utf8'), dirty: false }
          : { state: 'missing' },
    );
  const heldFiles = new HeldFiles({ store, held, read, log });
  const actions = new ChatActionRunner({ store, client, log, t: format });
  const broker = new PermissionBroker({
    store,
    client,
    log,
    t: format,
    held,
    guard: (request) => heldFiles.check(request),
    allowable: (request) => box.rules?.allowable(request) !== false,
    acceptedEdits: {
      accepted: (request) => box.review?.accepted(request),
      forget: (request) => box.review?.forget(request),
    },
  });
  const writer = new MetadataWriter(client);
  const rules: PerChangeRules = new PerChangeRules({
    store,
    client,
    writer,
    broker,
    holds: (sessionID): boolean => box.modes?.perChange(sessionID) === true,
    wanted: (sessionID) => box.modes?.wantedMode(sessionID),
    rootFolder: () => sandbox.work,
    log,
  });
  box.rules = rules;
  const modes: ReviewModes = new ReviewModes({
    store,
    writer,
    log,
    defaultMode: () => 'perTask',
    rules,
  });
  box.modes = modes;
  // The review manager's writes, as they would go into the metadata.
  const written: { sessionID: string; turn: string; files: Map<string, ReviewState> }[] = [];
  const saved: { value?: unknown } = {};
  const review = new PerChangeReview({
    store,
    client,
    states: {
      setStates: (sessionID, turn, files) => {
        written.push({ sessionID, turn, files: new Map(files) });
        return Promise.resolve();
      },
      stateOf: () => 'unreviewed',
    },
    perChange: (sessionID) => store.ancestry(sessionID).some((id) => modes.perChange(id)),
    persist: {
      load: () => saved.value,
      save: (value) => {
        saved.value = value;
      },
    },
    log,
  });
  box.review = review;
  const cards = (rootID: string) =>
    viewPending(store, rootID, () => false, {
      held,
      files: (requestID) => heldFiles.state(requestID),
    }).filter((card) => card.kind === 'review');
  /** Accepts the only review card once its deny check passed. */
  const acceptOnly = async (id: string) => {
    await until('the edit waits', () => cards(id).length === 1);
    const [card] = cards(id);
    await until('the deny check passed', () => rules.allowable(store.permission(card!.id)!));
    expect(await broker.accept(id, card!.id)).toEqual({ ok: true });
  };
  return {
    actions,
    broker,
    modes,
    review,
    cards,
    acceptOnly,
    written,
    /** The states written for the session, path by path (the last write wins). */
    statesOf: (sessionID: string) => {
      const states = new Map<string, ReviewState>();
      for (const one of written) {
        if (one.sessionID !== sessionID) continue;
        for (const [path, state] of one.files) states.set(path, state);
      }
      return states;
    },
    dispose: () => {
      review.dispose();
      modes.dispose();
      rules.dispose();
      broker.dispose();
      heldFiles.dispose();
      actions.dispose();
      store.held = undefined;
    },
  };
}

function files(setup: Setup, entries: Record<string, string>): void {
  for (const [name, content] of Object.entries(entries)) {
    const path = join(setup.sandbox.work, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}
const text = (setup: Setup, name: string) => readFileSync(join(setup.sandbox.work, name), 'utf8');

/** A session; `open: false` leaves it without a chat editor, so the store keeps no messages. */
async function session(setup: Setup, options: { model?: string; open?: boolean } = {}) {
  const created = await setup.connection.client?.createSession({
    location: { directory: setup.sandbox.work },
    ...(options.model === undefined ? {} : { model: { providerID: PROVIDER, id: options.model } }),
  });
  const id = created?.id;
  if (typeof id !== 'string') throw new Error('no session created');
  await until('the store knows the session', () => setup.store.session(id) !== undefined);
  if (options.open !== false) setup.store.registerOpenSessions(() => [id]);
  return id;
}

describe.each(TARGETS)(
  'OpenCode $version: review states of "per change"',
  ({ binary, version }) => {
    it.each([
      { open: true, from: 'the store' },
      { open: false, from: 'the history' },
    ])(
      'SPEC-CHG-09: a held edit accepted on its card is accepted once its turn ended, read from $from; no mark',
      async ({ open }) => {
        const setup = await connect(binary, version);
        const { mock } = setup;
        files(setup, { 'a.txt': 'v\n' });
        const id = await session(setup, { open });
        const window = windowOf(setup);
        expect(await window.modes.set(id, 'perChange')).toEqual({ ok: true });
        mock.script(
          {
            kind: 'tools',
            when: both(fromUser('STATEA'), notAfterTool),
            calls: [edit('a.txt', 'v', 'w')],
          },
          { kind: 'text', when: both(fromUser('STATEA'), afterTool), text: 'Done.' },
        );
        await window.actions.send(id, 'STATEA');
        // While the edit waits, the session waits for review (F10).
        await until('the edit waits', () => window.cards(id).length === 1);
        expect(setup.store.displayStatus(id)).toBe('waiting-review');
        await window.acceptOnly(id);
        await until('the turn ended', idle(setup, id));
        expect(text(setup, 'a.txt')).toBe('w\n');
        await until('the state was written', () => window.statesOf(id).size > 0);
        expect([...window.statesOf(id)]).toEqual([['a.txt', 'accepted']]);
        expect(window.written).toHaveLength(1);
        expect(window.review.marksOf(id, window.written[0]!.turn)('a.txt')).toBeUndefined();
        // The record of the call went with the write.
        expect(window.review.acceptedCalls()).toEqual([]);
        // Logs: IDs and counts, never a path.
        expect(setup.lines.filter((line) => line.includes('a.txt'))).toEqual([]);
        window.dispose();
      },
      120_000,
    );

    it('SPEC-CHG-09: a `patch` of 3 files accepted on one card gives all 3 accepted', async () => {
      const setup = await connect(binary, version, {
        beforeStart: (sandbox) => addPatchModel(sandbox.config),
      });
      const { mock } = setup;
      files(setup, { 'p1.txt': 'one\n', 'p2.txt': 'two\n', 'p3.txt': 'three\n' });
      const id = await session(setup, { model: PATCH_MODEL });
      const window = windowOf(setup);
      expect(await window.modes.set(id, 'perChange')).toEqual({ ok: true });
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('STATEPATCH'), notAfterTool),
          calls: [
            patch(
              '*** Update File: p1.txt',
              '@@',
              '-one',
              '+ONE',
              '*** Update File: p2.txt',
              '@@',
              '-two',
              '+TWO',
              '*** Update File: p3.txt',
              '@@',
              '-three',
              '+THREE',
            ),
          ],
        },
        { kind: 'text', when: both(fromUser('STATEPATCH'), afterTool), text: 'Done.' },
      );
      await window.actions.send(id, 'STATEPATCH');
      await window.acceptOnly(id);
      await until('the turn ended', idle(setup, id));
      await until('the states were written', () => window.statesOf(id).size === 3);
      expect([...window.statesOf(id)].sort()).toEqual([
        ['p1.txt', 'accepted'],
        ['p2.txt', 'accepted'],
        ['p3.txt', 'accepted'],
      ]);
      window.dispose();
    }, 120_000);

    it('decision 1 of #18: a shell call that wrote the accepted file after it leaves it unreviewed, "Changed after you accepted it"; a rejected edit gives no state', async () => {
      const setup = await connect(binary, version);
      const { mock } = setup;
      files(setup, { 'a.txt': 'v\n', 'b.txt': 'v\n' });
      const id = await session(setup);
      const window = windowOf(setup);
      expect(await window.modes.set(id, 'perChange')).toEqual({ ok: true });
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('STATESHELL'), afterTools(0)),
          calls: [edit('a.txt', 'v', 'w')],
        },
        {
          kind: 'tools',
          when: both(fromUser('STATESHELL'), afterTools(1)),
          calls: [shell('echo x >> a.txt')],
        },
        { kind: 'text', when: both(fromUser('STATESHELL'), afterTools(2)), text: 'Done.' },
      );
      await window.actions.send(id, 'STATESHELL');
      await window.acceptOnly(id);
      await until('the turn ended', idle(setup, id));
      expect(text(setup, 'a.txt')).toBe('w\nx\n');
      const turn = lastUser(setup, id);
      if (turn === undefined) throw new Error('no turn');
      await until(
        'the turn was judged',
        () => window.review.marksOf(id, turn)('a.txt') !== undefined,
      );
      expect(window.review.marksOf(id, turn)('a.txt')).toEqual(['afterAccept']);
      expect(window.statesOf(id).get('a.txt')).toBeUndefined();

      // A rejected edit: nothing written, no state, no mark.
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('STATEREJECT'), notAfterTool),
          calls: [edit('b.txt', 'v', 'w')],
        },
        { kind: 'text', when: both(fromUser('STATEREJECT'), afterTool), text: 'Done.' },
      );
      await window.actions.send(id, 'STATEREJECT');
      await until('the edit waits', () => window.cards(id).length === 1);
      const [card] = window.cards(id);
      expect(await window.broker.reply(id, card!.id, 'reject')).toEqual({ ok: true });
      await until('the turn ended', idle(setup, id));
      expect(text(setup, 'b.txt')).toBe('v\n');
      const second = lastUser(setup, id);
      expect(
        second === undefined ? undefined : window.review.marksOf(id, second)('b.txt'),
      ).toBeUndefined();
      expect(window.statesOf(id).get('b.txt')).toBeUndefined();
      window.dispose();
    }, 120_000);
  },
);

/** The ID of the session's last user message: the key of its turn. */
const lastUser = (setup: Setup, id: string) =>
  setup.store.messages(id).findLast((message) => message.kind === 'user')?.id;
