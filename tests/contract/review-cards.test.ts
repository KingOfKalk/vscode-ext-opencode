// Review cards of review mode "per change" (SPEC-CHG-09 AC-1 to AC-3, FR-CHG-15.1; #358), against
// the released OpenCode binaries and the mock LLM, on the extension's own stack (stack.ts), with
// nothing faked but the model and the gate `PER_CHANGE` on (off in production until #360): a held
// edit is one review card, the file stays as it is until Accept, a `patch` of 3 files is one card
// and one decision, Reject's feedback (or "The user rejected this change.") is in the next model
// request and the agent goes on, and the data-loss guard refuses Accept of a file the user changed
// while it was held unless the card's confirmation says so.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatActionRunner } from '../../src/chat/actions';
import { viewPending } from '../../src/chat/view';
import { PermissionBroker } from '../../src/permissions/broker';
import { REJECTED_DEFAULT, reviewListingOf } from '../../src/permissions/held';
import { MetadataWriter, PER_CHANGE } from '../../src/permissions/modes';
import { PerChangeRules } from '../../src/permissions/perChange';
import { ReviewModes } from '../../src/permissions/reviewModes';
import type { FileNow } from '../../src/review/files';
import { HeldFiles } from '../../src/review/heldFiles';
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
const patch = (...lines: string[]): ToolCall => ({
  name: 'patch',
  args: { patchText: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') },
});

/** A model ID that gets the `patch` tool instead of `edit` and `write` (`probes-review` P1). */
const PATCH_MODEL = 'gpt-5-mock';

/** Adds PATCH_MODEL to the mock provider of the user config (the default model stays). */
function addPatchModel(config: string): void {
  const file = join(config, 'opencode', 'opencode.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  parsed.providers[PROVIDER].models[PATCH_MODEL] = parsed.providers[PROVIDER].models[MODEL];
  writeFileSync(file, JSON.stringify(parsed, null, 2));
}

/** The texts of the tool results of a model request. */
const toolResults = (request: LoggedRequest | undefined) =>
  (request?.body.messages ?? [])
    .filter((message) => message.role === 'tool')
    .map((message) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    );

/** One window of the extension on the stack, wired as extension.ts wires it. */
function windowOf(setup: Setup) {
  const { store, connection, lines, sandbox } = setup;
  const client = () => (connection.state === 'connected' ? connection.client : undefined);
  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    info: (message: string) => lines.push(`info ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };
  const box: { rules?: PerChangeRules; review?: ReviewModes } = {};
  const held = (request: PermissionRequest) => box.rules?.held(request) === true;
  // The workspace folder is the sandbox: every file in it is read as a saved file.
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
  });
  const writer = new MetadataWriter(client);
  const rules: PerChangeRules = new PerChangeRules({
    store,
    client,
    writer,
    broker,
    holds: (sessionID): boolean => box.review?.perChange(sessionID) === true,
    wanted: (sessionID) => box.review?.wantedMode(sessionID),
    rootFolder: () => sandbox.work,
    log,
  });
  box.rules = rules;
  const review: ReviewModes = new ReviewModes({
    store,
    writer,
    log,
    defaultMode: () => 'perTask',
    rules,
  });
  box.review = review;
  const cards = (rootID: string) =>
    viewPending(store, rootID, () => false, {
      held,
      files: (requestID) => heldFiles.state(requestID),
    }).filter((card) => card.kind === 'review');
  return {
    actions,
    broker,
    rules,
    review,
    heldFiles,
    cards,
    dispose: () => {
      review.dispose();
      rules.dispose();
      broker.dispose();
      heldFiles.dispose();
      actions.dispose();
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
const text = (setup: Setup, name: string) => {
  const path = join(setup.sandbox.work, name);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
};

async function session(setup: Setup, model?: string): Promise<string> {
  const created = await setup.connection.client?.createSession({
    location: { directory: setup.sandbox.work },
    ...(model === undefined ? {} : { model: { providerID: PROVIDER, id: model } }),
  });
  const id = created?.id;
  if (typeof id !== 'string') throw new Error('no session created');
  await until('the store knows the session', () => setup.store.session(id) !== undefined);
  setup.store.registerOpenSessions(() => [id]);
  return id;
}

describe.each(TARGETS)('OpenCode $version: review cards', ({ binary, version }) => {
  it('SPEC-CHG-09 AC-1: a held edit is one review card, the file unchanged until Accept and written right after; a file changed while held needs the confirmation', async () => {
    const setup = await connect(binary, version);
    const { mock } = setup;
    files(setup, { 'a.txt': 'v\n', 'b.txt': 'v\n' });
    const id = await session(setup);
    const window = windowOf(setup);
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('CARDA'), notAfterTool),
        calls: [edit('a.txt', 'v', 'w')],
      },
      { kind: 'text', when: both(fromUser('CARDA'), afterTool), text: 'Done.' },
    );
    await window.actions.send(id, 'CARDA');
    await until('the edit waits', () => window.cards(id).length === 1);
    const [card] = window.cards(id);
    expect(card?.review?.files.map((file) => [file.path, file.kind])).toEqual([
      ['a.txt', 'modified'],
    ]);
    expect(card?.review?.unshown).toBeUndefined();
    // Allow once of a permission card never answers it.
    expect((await window.broker.reply(id, card!.id, 'once')).ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(text(setup, 'a.txt')).toBe('v\n');
    // Accept only once the deny check against its agent passed (#357, M3).
    await until('the deny check passed', () =>
      window.rules.allowable(setup.store.permission(card!.id)!),
    );
    expect(await window.broker.accept(id, card!.id)).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(text(setup, 'a.txt')).toBe('w\n');
    expect(setup.lines).toContain(`info Accepted held edit request ${card!.id}`);

    // The data-loss guard: b.txt changes while its edit is held.
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('CARDB'), notAfterTool),
        calls: [edit('b.txt', 'v', 'w')],
      },
      { kind: 'text', when: both(fromUser('CARDB'), afterTool), text: 'Done.' },
    );
    await window.actions.send(id, 'CARDB');
    await until('the edit waits', () => window.cards(id).length === 1);
    const [second] = window.cards(id);
    await until('the guard read the file', () => window.heldFiles.state(second!.id) !== undefined);
    files(setup, { 'b.txt': 'v\nmine\n' });
    await until('the deny check passed', () =>
      window.rules.allowable(setup.store.permission(second!.id)!),
    );
    expect((await window.broker.accept(id, second!.id)).ok).toBe(false);
    expect(text(setup, 'b.txt')).toBe('v\nmine\n');
    await until('the card says it changed', () => window.cards(id)[0]?.review?.changed === 1);
    expect(await window.broker.reply(id, second!.id, 'reject')).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(text(setup, 'b.txt')).toBe('v\nmine\n');
    // Logs: IDs and counts, never a path.
    expect(setup.lines.filter((line) => /a\.txt|b\.txt/.test(line))).toEqual([]);
    window.dispose();
  }, 120_000);

  it('SPEC-CHG-09 AC-2: a `patch` of 3 files is one card with 3 files, and one Accept writes all 3', async () => {
    const setup = await connect(binary, version, {
      beforeStart: (sandbox) => addPatchModel(sandbox.config),
    });
    const { mock } = setup;
    files(setup, { 'p1.txt': 'one\n', 'p2.txt': 'two\n', 'p3.txt': 'three\n' });
    const id = await session(setup, PATCH_MODEL);
    const window = windowOf(setup);
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('CARDPATCH'), notAfterTool),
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
      { kind: 'text', when: both(fromUser('CARDPATCH'), afterTool), text: 'Done.' },
    );
    await window.actions.send(id, 'CARDPATCH');
    await until('the patch waits', () => window.cards(id).length === 1);
    const [card] = window.cards(id);
    expect(card?.review?.files).toHaveLength(3);
    expect(card?.review?.files.every((file) => file.kind === 'modified')).toBe(true);
    const request = setup.store.permission(card!.id)!;
    expect(reviewListingOf(request).unshown).toBe(0);
    expect(['p1.txt', 'p2.txt', 'p3.txt'].map((name) => text(setup, name))).toEqual([
      'one\n',
      'two\n',
      'three\n',
    ]);
    // Accept only once the deny check against its agent passed (#357, M3).
    await until('the deny check passed', () =>
      window.rules.allowable(setup.store.permission(card!.id)!),
    );
    expect(await window.broker.accept(id, card!.id)).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(['p1.txt', 'p2.txt', 'p3.txt'].map((name) => text(setup, name))).toEqual([
      'ONE\n',
      'TWO\n',
      'THREE\n',
    ]);
    window.dispose();
  }, 120_000);

  it('SPEC-CHG-09: a move of `patch` is guarded on its old path: untouched it is clean, an edit of the old file needs the confirmation (review 2)', async () => {
    const setup = await connect(binary, version, {
      beforeStart: (sandbox) => addPatchModel(sandbox.config),
    });
    const { mock } = setup;
    files(setup, { 'mv.txt': 'move me\n' });
    const id = await session(setup, PATCH_MODEL);
    const window = windowOf(setup);
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('CARDMOVE'), notAfterTool),
        calls: [
          patch('*** Update File: mv.txt', '*** Move to: moved.txt', '@@', '-move me', '+moved'),
        ],
      },
      { kind: 'text', when: both(fromUser('CARDMOVE'), afterTool), text: 'Done.' },
    );
    await window.actions.send(id, 'CARDMOVE');
    await until('the move waits', () => window.cards(id).length === 1);
    const [card] = window.cards(id);
    await until('the guard read the files', () => window.heldFiles.state(card!.id) !== undefined);
    // Untouched: no false "changed" (the new path does not exist yet, the patch applies to the old).
    expect(window.heldFiles.state(card!.id)).toMatchObject({ changed: [], unknown: [] });
    expect(window.cards(id)[0]?.review?.files[0]?.from).toBeDefined();
    // The user edits the old file, which Accept would delete.
    files(setup, { 'mv.txt': 'move me\nmine\n' });
    await until('the deny check passed', () =>
      window.rules.allowable(setup.store.permission(card!.id)!),
    );
    expect((await window.broker.accept(id, card!.id)).ok).toBe(false);
    expect(window.heldFiles.state(card!.id)?.changed).toEqual([0]);
    expect(await window.broker.reply(id, card!.id, 'reject')).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(text(setup, 'mv.txt')).toBe('move me\nmine\n');
    window.dispose();
  }, 120_000);

  it('SPEC-CHG-09: a write over a file that is not UTF-8 needs the confirmation, and with it Accept writes (review 3)', async () => {
    const setup = await connect(binary, version);
    const { mock } = setup;
    // latin1 "café": OpenCode's "before" and the guard's read both hold U+FFFD for the byte.
    writeFileSync(join(setup.sandbox.work, 'l.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const id = await session(setup);
    const window = windowOf(setup);
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('CARDLOSSY'), notAfterTool),
        calls: [{ name: 'write', args: { path: 'l.txt', content: 'utf8\n' } }],
      },
      { kind: 'text', when: both(fromUser('CARDLOSSY'), afterTool), text: 'Done.' },
    );
    await window.actions.send(id, 'CARDLOSSY');
    await until('the write waits', () => window.cards(id).length === 1);
    const [first] = window.cards(id);
    await until('the guard read the file', () => window.heldFiles.state(first!.id) !== undefined);
    expect(window.heldFiles.state(first!.id)).toMatchObject({
      changed: [],
      unknown: [],
      lossy: [0],
    });
    // The patch and the guard both say lossy: one file not shown in full, and confirmed.
    const [card] = window.cards(id);
    expect(card?.review?.files.map((file) => file.lossy)).toEqual([true]);
    expect(card?.review).toMatchObject({ unshown: 1, overwrite: [0] });
    await until('the deny check passed', () =>
      window.rules.allowable(setup.store.permission(card!.id)!),
    );
    // Without the file among the confirmed ones: refused, nothing written.
    expect(await window.broker.accept(id, card!.id, { unlisted: true })).toEqual({
      ok: false,
      error:
        'A file of this change is not UTF-8: accepting replaces bytes the card cannot show. Accept on the card and confirm there.',
    });
    expect(readFileSync(join(setup.sandbox.work, 'l.txt'))).toEqual(
      Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
    );
    // The card's confirmation: Accept writes.
    expect(
      await window.broker.accept(id, card!.id, {
        unlisted: true,
        overwrite: [...(card!.review!.overwrite ?? [])],
      }),
    ).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(text(setup, 'l.txt')).toBe('utf8\n');
    window.dispose();
  }, 120_000);

  it('SPEC-CHG-09 AC-3, FR-CHG-15.1: Reject with "use a map instead" leaves the file and the next model request has it; without feedback it has "The user rejected this change." and the agent goes on', async () => {
    const setup = await connect(binary, version);
    const { mock } = setup;
    files(setup, { 'a.txt': 'v\n' });
    const id = await session(setup);
    const window = windowOf(setup);
    expect(await window.review.set(id, 'perChange')).toEqual({ ok: true });
    for (const [marker, feedback] of [
      ['REJECTMAP', 'use a map instead'],
      ['REJECTNONE', ''],
    ] as const) {
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser(marker), notAfterTool),
          calls: [edit('a.txt', 'v', 'w')],
        },
        { kind: 'text', when: both(fromUser(marker), afterTool), text: 'Understood.' },
      );
      await window.actions.send(id, marker);
      await until('the edit waits', () => window.cards(id).length === 1);
      const [card] = window.cards(id);
      expect(await window.broker.reply(id, card!.id, 'reject', { message: feedback })).toEqual({
        ok: true,
      });
      await until('the turn ended', idle(setup, id));
      expect(text(setup, 'a.txt')).toBe('v\n');
      const next = mock.turns().find(both(fromUser(marker), afterTool));
      expect(toolResults(next).at(-1), marker).toContain(
        feedback === '' ? REJECTED_DEFAULT : feedback,
      );
    }
    window.dispose();
  }, 120_000);
});
