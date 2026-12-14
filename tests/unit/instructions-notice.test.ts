// SPEC-CFG-04 (F3 of #19): an update of the client instructions shows as one quiet line, "The agent
// got updated instructions", never its text; live from `session.instructions.updated`, after a
// reload from the history's `system` message (2.4.1–2.4.3, `probes-instructions` P2).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { FooterMemo } from '../../src/chat/metrics';
import type { ViewMessage } from '../../src/chat/protocol';
import { PatchTracker, viewMessage, viewMessages } from '../../src/chat/view';
import { isInstructionsNotice, LIVE_NOTICE_PREFIX } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

const SECRET = 'SECRET-INSTRUCTION-TEXT';
const log = { debug: vi.fn<(m: string) => void>(), warn: vi.fn<(m: string) => void>() };
const open = new Set<string>();
let store: SessionStore;
let counter = 0;

function ev(type: string, data: Json = {}): ApiEvent {
  counter++;
  return {
    type,
    id: `evt_${String(counter)}`,
    created: 1_000 + counter,
    data,
    raw: { type, data },
  };
}

const created = (id: string) =>
  ev('session.created', {
    sessionID: id,
    projectID: 'p',
    location: { directory: '/work' },
    slug: 's',
  });

const updated = (sessionID: string, text?: string) =>
  ev('session.instructions.updated', {
    sessionID,
    delta: { added: ['/storage/instructions/combined.md'], removed: [] },
    ...(text === undefined ? {} : { text }),
  });

/** The durable message of an update, as the history lists it. */
const durable = (id: string, createdAt: number): Json => ({
  id,
  type: 'system',
  description: 'Instructions updated: combined.md',
  metadata: { notice: 'instructions', added: ['/storage/instructions/combined.md'] },
  time: { created: createdAt },
  text: SECRET,
});

const user = (id: string, createdAt: number, text = 'HELLO'): Json => ({
  id,
  type: 'user',
  text,
  time: { created: createdAt },
});

beforeEach(() => {
  open.clear();
  open.add('ses_1');
  store = new SessionStore(log);
  store.registerOpenSessions(() => open);
  log.debug.mockClear();
  log.warn.mockClear();
  counter = 0;
});

describe('the store (SPEC-CFG-04)', () => {
  it('an update with a text adds one notice without the text, and is no unknown event', () => {
    store.applyEvent(created('ses_1'));
    store.applyEvent(updated('ses_1', SECRET));
    const messages = store.messages('ses_1');
    expect(messages).toHaveLength(1);
    const [notice] = messages;
    if (!notice) throw new Error('no notice');
    expect(isInstructionsNotice(notice)).toBe(true);
    expect(notice.id.startsWith(LIVE_NOTICE_PREFIX)).toBe(true);
    expect(JSON.stringify(notice)).not.toContain(SECRET);
    expect(log.debug.mock.calls.flat().join('\n')).not.toContain('session.instructions.updated');
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('the first turn (no text), a session without a chat editor and a replayed event add none', () => {
    open.add('ses_2');
    store.applyEvent(created('ses_1'));
    store.applyEvent(created('ses_2'));
    store.applyEvent(created('ses_3'));
    store.applyEvent(updated('ses_1'));
    store.applyEvent(updated('ses_3', SECRET));
    store.applyEvent(updated('ses_2', SECRET), { replayed: true });
    expect(store.messages('ses_1')).toEqual([]);
    expect(store.messages('ses_2')).toEqual([]);
    expect(store.messages('ses_3')).toEqual([]);
  });

  it('n updates: one notice each, in the order they came', () => {
    store.applyEvent(created('ses_1'));
    for (let index = 0; index < 3; index++) store.applyEvent(updated('ses_1', SECRET));
    expect(store.messages('ses_1').filter(isInstructionsNotice)).toHaveLength(3);
  });

  it('a reload of the history puts the durable message in place of the live one', () => {
    store.applyEvent(created('ses_1'));
    store.applyEvent(updated('ses_1', SECRET));
    store.applyHistory('ses_1', [user('msg_u', 3_000), durable('msg_n', 2_000)].reverse(), []);
    const ids = store.messages('ses_1').map((message) => message.id);
    expect(ids).not.toContain(expect.stringMatching(new RegExp(`^${LIVE_NOTICE_PREFIX}`)));
    expect(
      store
        .messages('ses_1')
        .filter(isInstructionsNotice)
        .map((m) => m.id),
    ).toEqual(['msg_n']);
  });

  it('other system messages are no notice', () => {
    store.applyEvent(created('ses_1'));
    store.applyHistory(
      'ses_1',
      [{ id: 'msg_s', type: 'system', time: { created: 1 }, metadata: { notice: 'other' } }],
      [],
    );
    expect(store.messages('ses_1').filter(isInstructionsNotice)).toEqual([]);
  });
});

describe('the chat view (SPEC-CFG-04)', () => {
  it('a notice is a view message of its own kind, without any text; the view lists it in place', () => {
    store.applyEvent(created('ses_1'));
    store.applyHistory('ses_1', [user('msg_u', 3_000), durable('msg_n', 2_000)], []);
    const view = viewMessages(store.messages('ses_1'), format);
    expect(view.find((message) => message.id === 'msg_n')).toEqual({
      id: 'msg_n',
      role: 'notice',
      notice: 'instructions',
    });
    expect(JSON.stringify(view)).not.toContain(SECRET);
  });

  it('the patch sends a live notice, and the other `other` messages stay out', () => {
    store.applyEvent(created('ses_1'));
    store.applyHistory(
      'ses_1',
      [{ id: 'msg_idle', type: 'idle', time: { created: 1 } }, user('msg_u', 2)],
      [],
    );
    const tracker = new PatchTracker();
    const head = {
      session: undefined,
      connection: { state: 'connected', text: '', retry: false },
      history: { older: false, loadingOlder: false },
    } as unknown as Parameters<PatchTracker['patch']>[0];
    const source = () => ({
      messages: store.messages('ses_1'),
      version: (id: string) => store.messageVersion('ses_1', id),
      view: (message: Parameters<typeof viewMessage>[0]) => viewMessage(message, format),
    });
    tracker.reset({ ...head, messages: viewMessages(store.messages('ses_1'), format) });
    store.applyEvent(updated('ses_1', SECRET));
    const patch = tracker.patch(head, source());
    expect(patch?.messages).toEqual([
      {
        id: expect.stringMatching(LIVE_NOTICE_PREFIX) as string,
        role: 'notice',
        notice: 'instructions',
      },
    ]);
    expect(patch?.order).toHaveLength(2);
    expect(patch?.order).not.toContain('msg_idle');
  });
});

describe('the footer of a turn (SPEC-CHAT-15)', () => {
  const answer = (id: string): ViewMessage => ({
    id,
    role: 'assistant',
    parts: [{ kind: 'text', text: 'A', state: 'done' }],
    step: {
      model: 'mock-model',
      tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    },
  });

  it('a notice between the answer and the next message keeps the footer on the answer', () => {
    const messages: ViewMessage[] = [
      { id: 'u1', role: 'user', text: 'Q' },
      answer('a1'),
      { id: 'n1', role: 'notice', notice: 'instructions' },
      { id: 'u2', role: 'user', text: 'Q' },
      answer('a2'),
    ];
    const footers = new FooterMemo().update(messages, true);
    expect([...footers.keys()]).toEqual(['a1', 'a2']);
  });

  it('a notice after the last answer: the footer stays on the answer', () => {
    const footers = new FooterMemo().update(
      [
        { id: 'u1', role: 'user', text: 'Q' },
        answer('a1'),
        { id: 'n1', role: 'notice', notice: 'instructions' },
      ],
      true,
    );
    expect([...footers.keys()]).toEqual(['a1']);
  });
});
