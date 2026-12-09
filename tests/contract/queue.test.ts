// The queue of the chat editor (SPEC-CHAT-05, -07, #167) against the released OpenCode binaries
// and the mock LLM: the extension's actions, store and view on its own stack (stack.ts), with
// nothing faked but the model. Queued while the session works, removed, edited (also racing the
// delivery), held after a Stop, sent with "Send queue now" or with a new message.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ContextItem } from '../../src/chat/protocol';
import { viewSession } from '../../src/chat/view';
import { format } from '../unit/l10n-format';
import { cleanUp, sleep } from './harness';
import { fromUser } from './mock-llm';
import { closeStacks, connect, idle, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

/** The texts of the user messages of the session, in order. */
const userTexts = (setup: Setup, id: string) =>
  setup.store
    .messages(id)
    .flatMap((message) => (message.kind === 'user' ? [message.text ?? ''] : []));

/** The prompts of the model's turns that are one of `texts`, in order. */
const turnsOf = (setup: Setup, texts: string[]) =>
  setup.mock
    .turns()
    .map((turn) => texts.find((text) => fromUser(text)(turn)))
    .filter((text): text is string => text !== undefined);

const view = (setup: Setup, id: string) =>
  viewSession(setup.store, { sessionID: id, deleted: false, folder: undefined, t: format });

/**
 * A session working on BUSY until `end` is called, and its chat editor open. "-END": no text is
 * part of another (Q-1, Q-10).
 */
async function busy(setup: Setup) {
  const id = await newSession(setup);
  setup.store.registerOpenSessions(() => [id]);
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  setup.mock.script({ kind: 'text', when: fromUser('BUSY'), text: 'Busy done.', after: ended });
  expect(await setup.actions.send(id, 'BUSY')).toEqual({ ok: true });
  await until('the session works', () => setup.store.serverStatus(id) !== 'idle');
  return { id, end };
}

const texts = (count: number) => Array.from({ length: count }, (_, i) => `Q-${String(i)}-END`);

/** `count` messages queued through the actions while the session works; their inbox IDs. */
async function queue(setup: Setup, id: string, count: number): Promise<string[]> {
  for (const text of texts(count)) {
    expect(await setup.actions.send(id, text)).toEqual({ ok: true, queued: true });
  }
  await until(`${String(count)} queued`, () => setup.store.inbox(id).length === count);
  return setup.store.inbox(id).map((item) => item.id);
}

describe.each(TARGETS)('OpenCode $version: the queue', ({ binary, version }) => {
  it('SPEC-CHAT-05 AC-1: a message sent while the session works is queued, shown, then delivered as its own turn', async () => {
    const setup = await connect(binary, version);
    const { id, end } = await busy(setup);
    await queue(setup, id, 1);
    expect(view(setup, id).queue).toEqual([{ id: setup.store.inbox(id)[0]?.id, text: 'Q-0-END' }]);
    expect(view(setup, id).held).toBeUndefined();
    end();
    await until('the queue is delivered', () => userTexts(setup, id).includes('Q-0-END'));
    await until('the turn ended', idle(setup, id));
    expect(turnsOf(setup, ['BUSY', 'Q-0-END'])).toEqual(['BUSY', 'Q-0-END']);
    expect(view(setup, id).queue).toBeUndefined();
  });

  it('SPEC-CHAT-05 AC-2: a removed queued message is never delivered; Remove all of 200 delivers none', async () => {
    const setup = await connect(binary, version);
    const { id, end } = await busy(setup);
    const [first, second] = await queue(setup, id, 2);
    expect(await setup.actions.removeQueued(id, first)).toEqual({ ok: true, item: first });
    await until(
      'one is left',
      () =>
        setup.store
          .inbox(id)
          .map((item) => item.id)
          .join() === second,
    );
    end();
    await until('the turn ended', () => idle(setup, id)() && setup.store.inbox(id).length === 0);
    expect(turnsOf(setup, ['BUSY', ...texts(2)])).toEqual(['BUSY', 'Q-1-END']);

    // n: 200 queued, then Remove all, before the running turn ends.
    const again = await busy(setup);
    await queue(setup, again.id, 200);
    expect(view(setup, again.id).queue).toHaveLength(200);
    expect(await setup.actions.removeAllQueued(again.id)).toEqual({ ok: true });
    await until('the queue is empty', () => setup.store.inbox(again.id).length === 0);
    again.end();
    await until('the turn ended', idle(setup, again.id));
    await sleep(500);
    expect(userTexts(setup, again.id)).toEqual(['BUSY']);
  });

  it('SPEC-CHAT-05 AC-3: Edit gives back the text of a plain message, and of one with files, a folder, lines and a subagent its chips too, once they pass the check (#194)', async () => {
    // The extension's check needs VS Code: this one fails a.txt once, then passes all.
    let refuse: string | undefined = 'a.txt is gone.';
    const asked: ContextItem[][] = [];
    const setup = await connect(binary, version, {
      restore: (items) => {
        asked.push([...items]);
        const [first] = items;
        if (refuse !== undefined && first) {
          return Promise.resolve({ moved: [], failed: [{ item: first, error: refuse }] });
        }
        return Promise.resolve({ moved: items.map((item) => ({ item, from: item })), failed: [] });
      },
    });
    const { sandbox } = setup;
    const uri = (name: string) => new URL(`file://${join(sandbox.work, name)}`).href;
    writeFileSync(join(sandbox.work, 'a.txt'), 'a\n');
    writeFileSync(join(sandbox.work, 'lines.txt'), 'one\ntwo\nthree\n');
    mkdirSync(join(sandbox.work, 'src'), { recursive: true });
    const { id, end } = await busy(setup);
    // Sent from another client (the TUI): the queue shows it too.
    await setup.second().prompt(id, {
      text: 'EDIT-ME',
      delivery: 'queue',
      files: [
        { uri: `file://${join(sandbox.work, 'a.txt')}` },
        { uri: `file://${join(sandbox.work, 'src')}` },
        { uri: `file://${join(sandbox.work, 'lines.txt')}?start=2&end=3` },
      ],
      agents: [{ name: 'general' }],
    });
    await until('the TUI message is queued', () => (view(setup, id).queue?.length ?? 0) === 1);
    expect(view(setup, id).queue?.[0]).toMatchObject({ text: 'EDIT-ME', attachments: 4 });
    const [withFiles] = setup.store.inbox(id).map((item) => item.id);
    expect(await setup.actions.send(id, 'PLAIN-END')).toEqual({ ok: true, queued: true });
    await until('both are queued', () => setup.store.inbox(id).length === 2);
    const plain = setup.store.inbox(id).find((item) => item.text === 'PLAIN-END')?.id;
    // A failed check refuses before the DELETE: the message is still queued, with its files.
    expect(await setup.actions.editQueued(id, withFiles)).toEqual({
      ok: false,
      error: 'a.txt is gone. The message stays in the queue.',
      item: withFiles,
    });
    await sleep(300);
    expect(setup.store.inbox(id)).toHaveLength(2);
    // A plain message gives its text back, and the row goes; nothing is checked for it.
    expect(await setup.actions.editQueued(id, plain)).toEqual({
      ok: true,
      text: 'PLAIN-END',
      item: plain,
    });
    expect(asked).toHaveLength(1);
    // Checked again and passed: the text and the four items, as the inbox item kept them.
    refuse = undefined;
    const edited = await setup.actions.editQueued(id, withFiles);
    const items = [
      { kind: 'file', uri: uri('a.txt') },
      { kind: 'folder', uri: uri('src') },
      { kind: 'selection', uri: uri('lines.txt'), start: 2, end: 3 },
      { kind: 'agent', name: 'general' },
    ];
    expect(edited).toMatchObject({ ok: true, text: 'EDIT-ME', item: withFiles, context: items });
    expect(edited).not.toHaveProperty('warning');
    expect(asked[1]).toMatchObject(items);
    await until('the queue is empty', () => setup.store.inbox(id).length === 0);
    end();
    await until('the turn ended', idle(setup, id));
    await sleep(500);
    expect(userTexts(setup, id)).toEqual(['BUSY']);
  });

  it('SPEC-CHAT-05: an Edit after the delivery says the message was sent, and gives nothing back', async () => {
    const setup = await connect(binary, version);
    const { id, end } = await busy(setup);
    const [item] = await queue(setup, id, 1);
    end();
    await until('the message is delivered', () => userTexts(setup, id).includes('Q-0-END'));
    // The webview still showed it: the Edit comes too late (probe P3: 204, no event).
    setup.store.applyEvent({
      type: 'session.inbox.enqueued',
      id: 'evt_stale',
      created: Date.now(),
      data: {
        sessionID: id,
        inboxID: item ?? '',
        item: { type: 'user', payload: { text: 'Q-0-END' }, delivery: 'queue' },
      },
      raw: {},
    });
    expect(await setup.actions.editQueued(id, item)).toEqual({
      ok: false,
      error: 'The message was sent before it could be edited.',
      item,
    });
  });

  it.each([0, 1, 3, 30])(
    'SPEC-CHAT-07 AC-2: %i messages held after Stop, delivered in order by "Send queue now"',
    async (count) => {
      const setup = await connect(binary, version);
      const { id, end } = await busy(setup);
      await queue(setup, id, count);
      expect(await setup.actions.cancel(id)).toEqual({ ok: true });
      end();
      await until('the turn ended', idle(setup, id));
      await until('the Stop is over', () => !setup.actions.stopping(id), 5_000);
      await sleep(500);
      expect(setup.actions.held(id)).toHaveLength(count);
      expect(view(setup, id).held).toBe(count > 0 ? true : undefined);
      expect(turnsOf(setup, texts(count))).toEqual([]);
      const sent = await setup.actions.sendQueueNow(id);
      if (count === 0) {
        expect(sent).toEqual({ ok: false, error: 'There are no held messages.' });
        return;
      }
      expect(sent).toEqual({ ok: true });
      await until(
        'the held messages are delivered',
        () => setup.store.inbox(id).length === 0 && idle(setup, id)(),
        60_000,
      );
      expect(turnsOf(setup, texts(count))).toEqual(texts(count));
    },
  );

  it('SPEC-CHAT-07 AC-3: a send while 3 are held asks; "Send all" sends them first, "Remove held and send" only the new one', async () => {
    const setup = await connect(binary, version);
    const stop = async () => {
      const { id, end } = await busy(setup);
      await queue(setup, id, 3);
      await setup.actions.cancel(id);
      end();
      await until('the turn ended', idle(setup, id));
      await until('the Stop is over', () => !setup.actions.stopping(id), 5_000);
      return id;
    };
    const first = await stop();
    expect(await setup.actions.send(first, 'NEW-END')).toEqual({
      ok: false,
      error: 'Messages are held in this session. Choose whether they are sent first.',
      held: 3,
    });
    expect(await setup.actions.send(first, 'NEW-END', [], 'send')).toEqual({
      ok: true,
      queued: true,
    });
    await until('all are delivered', () => userTexts(setup, first).length === 5, 60_000);
    expect(userTexts(setup, first)).toEqual(['BUSY', ...texts(3), 'NEW-END']);

    const second = await stop();
    expect(await setup.actions.send(second, 'ALONE-END', [], 'remove')).toEqual({ ok: true });
    await until('the new one is delivered', () => userTexts(setup, second).includes('ALONE-END'));
    await until('the turn ended', idle(setup, second));
    await sleep(500);
    expect(userTexts(setup, second)).toEqual(['BUSY', 'ALONE-END']);
  });
});
