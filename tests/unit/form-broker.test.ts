// SPEC-PERM-05, -08, SPEC-SUB-03, SPEC-PLAT-04: the form broker with a real session store and a
// fake client: what it answers and dismisses and on which route, what it refuses, the note a
// `question` call keeps when its form went without this window, and that no answer or reason ever
// reaches a log line.
import { beforeEach, describe, expect, it } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import type { FormValue } from '../../src/chat/protocol';
import { MAX_ANSWER_LENGTH, MAX_FEEDBACK_LENGTH } from '../../src/chat/protocol';
import { answerLength, FormBroker, invalidField } from '../../src/permissions/forms';
import { parseForm } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

/** The answer and the reason the tests send: neither may reach a log line. */
const SECRET_ANSWER = 'secret-answer-7f3a';
const SECRET_REASON = 'secret-reason-91bc';

const formData = (id: string, data: Record<string, unknown> = {}): Json => ({
  id,
  sessionID: 'ses_a',
  title: 'Questions',
  fields: [
    {
      key: 'q0',
      type: 'string',
      title: 'Pick',
      description: 'Which one?',
      options: [
        { value: 'A', label: 'A' },
        { value: 'B', label: 'B' },
      ],
      custom: true,
    },
    { key: 'n', type: 'integer' },
    { key: 'm', type: 'multiselect', options: [{ value: 'x', label: 'x' }] },
    { key: 'b', type: 'boolean' },
    { key: 'web', type: 'external', url: 'https://example.com/' },
  ],
  metadata: { kind: 'question', tool: { messageID: 'msg_1', id: `call_${id}` } },
  ...data,
});

interface Sent {
  kind: 'reply' | 'cancel';
  sessionID: string;
  formID: string;
  answer?: Record<string, FormValue>;
  reason?: string;
  resolve: () => void;
  reject: (error: unknown) => void;
}

describe('answerLength and invalidField', () => {
  it('counts the texts of an answer: 0, 1, n and lists', () => {
    expect(answerLength({})).toBe(0);
    expect(answerLength({ a: 'x' })).toBe(1);
    expect(answerLength({ a: 'xy', b: 3, c: true, d: ['ab', 'c'] })).toBe(5);
  });

  it("names a field of OpenCode's 400 only if the form has it", () => {
    const form = parseForm(formData('frm_1'));
    if (!form) throw new Error('no form');
    expect(invalidField('Expected string for form field: q0', form)).toBe('q0');
    expect(invalidField('Unknown form field: other', form)).toBeUndefined();
    expect(invalidField('Something else', form)).toBeUndefined();
  });
});

describe('FormBroker', () => {
  let store: SessionStore;
  let broker: FormBroker;
  let sent: Sent[];
  let connected: boolean;
  let lines: string[];
  let respond: ((call: Sent) => void) | undefined;

  const note = (id: string) => store.permissionNote('msg_1', `call_${id}`);
  const create = (id: string, data: Record<string, unknown> = {}) =>
    store.applyEvent(ev('form.created', { form: formData(id, data) }));
  const replied = (id: string, sessionID = 'ses_a') =>
    store.applyEvent(ev('form.replied', { id, sessionID, answer: { q0: SECRET_ANSWER } }));
  const cancelled = (id: string, sessionID = 'ses_a') =>
    store.applyEvent(ev('form.cancelled', { id, sessionID }));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const error = (status: number, type: string, message: string) =>
    new OpenCodeError(status, type, message, { _tag: type, message });

  beforeEach(() => {
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.registerOpenSessions(() => ['ses_a']);
    store.applySnapshot({
      sessions: [
        { id: 'ses_a', time: { created: 1, updated: 1 } },
        { id: 'ses_c', parentID: 'ses_a', time: { created: 2, updated: 2 } },
        { id: 'ses_b', time: { created: 3, updated: 3 } },
      ],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map([['ses_a', []]]),
      inbox: new Map(),
    });
    sent = [];
    connected = true;
    lines = [];
    respond = undefined;
    const call = (entry: Omit<Sent, 'resolve' | 'reject'>) =>
      new Promise<void>((resolve, reject) => {
        const full = { ...entry, resolve, reject };
        sent.push(full);
        respond?.(full);
      });
    broker = new FormBroker({
      store,
      client: () =>
        connected
          ? {
              replyForm: (sessionID, formID, answer) =>
                call({ kind: 'reply', sessionID, formID, answer }),
              cancelForm: (sessionID, formID, reason) =>
                call({ kind: 'cancel', sessionID, formID, ...(reason ? { reason } : {}) }),
            }
          : undefined,
      log: {
        debug: (message) => lines.push(`debug ${message}`),
        warn: (message) => lines.push(`warn ${message}`),
      },
      t: format,
    });
  });

  it('AC-1: submits the answer on the route of the session that asked, and no note follows', async () => {
    create('frm_1');
    respond = (call) => call.resolve();
    const changed: string[] = [];
    broker.onDidChangeReplying((id) => changed.push(id));
    const outcome = await broker.submit('ses_a', 'frm_1', { q0: 'B' });
    expect(outcome).toEqual({ ok: true });
    expect(
      sent.map(({ kind, sessionID, formID, answer }) => ({ kind, sessionID, formID, answer })),
    ).toEqual([{ kind: 'reply', sessionID: 'ses_a', formID: 'frm_1', answer: { q0: 'B' } }]);
    // The card waits for the event.
    expect(broker.replying('frm_1')).toBe(true);
    replied('frm_1');
    expect(broker.replying('frm_1')).toBe(false);
    expect(note('frm_1')).toBeUndefined();
    expect(changed.length).toBeGreaterThan(0);
  });

  it("SPEC-SUB-03: a child's form is answered from its parent, on the child's route; not from another tree", async () => {
    create('frm_c', { sessionID: 'ses_c' });
    respond = (call) => call.resolve();
    expect(await broker.submit('ses_b', 'frm_c', { q0: 'A' })).toEqual({ ok: true });
    expect(sent).toEqual([]);
    expect(await broker.submit('ses_a', 'frm_c', { q0: 'A' })).toEqual({ ok: true });
    expect(sent.map((s) => s.sessionID)).toEqual(['ses_c']);
  });

  it('dismisses with a reason (the agent goes on) or without one (the turn ends)', async () => {
    create('frm_1');
    create('frm_2');
    respond = (call) => call.resolve();
    expect(await broker.dismiss('ses_a', 'frm_1', ` ${SECRET_REASON} `)).toEqual({ ok: true });
    expect(await broker.dismiss('ses_a', 'frm_2', '   ')).toEqual({ ok: true });
    expect(sent.map(({ kind, formID, reason }) => ({ kind, formID, reason }))).toEqual([
      { kind: 'cancel', formID: 'frm_1', reason: SECRET_REASON },
      { kind: 'cancel', formID: 'frm_2', reason: undefined },
    ]);
    cancelled('frm_1');
    cancelled('frm_2');
    expect(note('frm_1')).toBeUndefined();
    expect(note('frm_2')).toBeUndefined();
    expect(lines).toEqual([
      'debug Dismissed (with a reason) form frm_1',
      'debug Dismissed (without a reason) form frm_2',
    ]);
  });

  it('refuses answers that do not fit the form, or too long, before anything is sent', async () => {
    create('frm_1');
    const refuse = async (answer: Record<string, FormValue>) =>
      (await broker.submit('ses_a', 'frm_1', answer)).ok;
    expect(await refuse({ other: 'x' })).toBe(false);
    expect(await refuse({ web: 'x' })).toBe(false);
    expect(await refuse({ q0: 1 })).toBe(false);
    expect(await refuse({ n: '1' })).toBe(false);
    expect(await refuse({ m: 'x' })).toBe(false);
    expect(await refuse({ b: 'true' })).toBe(false);
    expect(await refuse({ q0: 'y'.repeat(MAX_ANSWER_LENGTH + 1) })).toBe(false);
    expect((await broker.dismiss('ses_a', 'frm_1', 'r'.repeat(MAX_FEEDBACK_LENGTH + 1))).ok).toBe(
      false,
    );
    expect(sent).toEqual([]);
  });

  it('says so while not connected; ignores a form that is not pending and a second answer', async () => {
    create('frm_1');
    connected = false;
    expect(await broker.submit('ses_a', 'frm_1', {})).toEqual({
      ok: false,
      error: 'Not connected to OpenCode. Answer again once it is connected.',
    });
    connected = true;
    expect(await broker.submit('ses_a', 'frm_gone', {})).toEqual({ ok: true });
    const first = broker.submit('ses_a', 'frm_1', {});
    expect(await broker.dismiss('ses_a', 'frm_1')).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    sent[0]?.resolve();
    await first;
  });

  it('409 and 404: answered elsewhere; the card goes with the note, and no error', async () => {
    create('frm_1');
    create('frm_2');
    respond = (call) =>
      call.reject(
        call.formID === 'frm_1'
          ? error(409, 'FormAlreadySettledError', 'settled')
          : error(404, 'FormNotFoundError', 'not found'),
      );
    expect(await broker.submit('ses_a', 'frm_1', { q0: SECRET_ANSWER })).toEqual({ ok: true });
    expect(await broker.dismiss('ses_a', 'frm_2', SECRET_REASON)).toEqual({ ok: true });
    expect(store.form('frm_1')).toBeUndefined();
    expect(store.form('frm_2')).toBeUndefined();
    expect(note('frm_1')).toBe('answered-elsewhere');
    expect(note('frm_2')).toBe('answered-elsewhere');
    expect(broker.replying('frm_1')).toBe(false);
  });

  it("400: shows OpenCode's message where it names a field and a type, never another, and names the field", async () => {
    create('frm_1');
    let reply = error(400, 'FormInvalidAnswerError', 'Expected string for form field: q0');
    respond = (call) => call.reject(reply);
    expect(await broker.submit('ses_a', 'frm_1', { q0: 'x' })).toEqual({
      ok: false,
      error: 'OpenCode did not accept this answer: Expected string for form field: q0',
      field: 'q0',
    });
    reply = error(400, 'FormInvalidAnswerError', `Expected one of A, B but got ${SECRET_ANSWER}`);
    expect(await broker.submit('ses_a', 'frm_1', { q0: SECRET_ANSWER })).toEqual({
      ok: false,
      error: 'OpenCode did not accept this answer.',
    });
    reply = error(400, 'BadRequest', SECRET_ANSWER);
    expect(await broker.submit('ses_a', 'frm_1', { q0: SECRET_ANSWER })).toEqual({
      ok: false,
      error: 'OpenCode did not accept this answer.',
    });
    // The card stays, to be answered again.
    expect(store.form('frm_1')).toBeDefined();
    expect(broker.replying('frm_1')).toBe(false);
    expect(lines).toEqual([
      'warn Answering a form failed: FormInvalidAnswerError',
      'warn Answering a form failed: FormInvalidAnswerError',
      'warn Answering a form failed: BadRequest',
    ]);
  });

  it('SPEC-PLAT-04: no answer, reason or OpenCode message reaches a log line or an error shown', async () => {
    for (const id of ['frm_1', 'frm_2', 'frm_3', 'frm_4', 'frm_5']) create(id);
    respond = (call) => {
      if (call.formID === 'frm_3') call.reject(error(500, 'Unknown', `boom ${SECRET_ANSWER}`));
      else if (call.formID === 'frm_4') {
        call.reject(error(502, `Bad ${SECRET_REASON}`, `boom ${SECRET_REASON}`));
      } else if (call.formID === 'frm_5') call.reject(new Error(`fetch failed ${SECRET_ANSWER}`));
      else call.resolve();
    };
    await broker.submit('ses_a', 'frm_1', { q0: SECRET_ANSWER, m: [SECRET_ANSWER] });
    await broker.dismiss('ses_a', 'frm_2', SECRET_REASON);
    const outcomes = [
      await broker.submit('ses_a', 'frm_3', { q0: SECRET_ANSWER }),
      await broker.dismiss('ses_a', 'frm_4', SECRET_REASON),
      await broker.submit('ses_a', 'frm_5', { q0: SECRET_ANSWER }),
    ];
    replied('frm_1');
    // A failure shows what failed, the status and OpenCode's error type: never OpenCode's text.
    expect(outcomes).toEqual([
      { ok: false, error: 'The answers were not sent (HTTP 500 Unknown).' },
      { ok: false, error: 'The question was not dismissed (HTTP 502).' },
      { ok: false, error: 'The answers were not sent (OpenCode did not answer).' },
    ]);
    const log = lines.join('\n');
    for (const shown of [log, JSON.stringify(outcomes)]) {
      expect(shown).not.toContain(SECRET_ANSWER);
      expect(shown).not.toContain(SECRET_REASON);
      expect(shown).not.toContain('boom');
    }
    expect(lines).toContain('debug Answered form frm_1');
    expect(lines).toContain('warn Answering a form failed: Unknown');
    expect(lines).toContain('warn Dismissing a form failed: Error');
  });

  it("SPEC-PERM-08: a form settled elsewhere notes its call; this window's own does not", () => {
    create('frm_1');
    create('frm_2');
    create('frm_3');
    replied('frm_1');
    cancelled('frm_2');
    expect(note('frm_1')).toBe('answered-elsewhere');
    expect(note('frm_2')).toBe('withdrawn');
    // Gone with its session's turn (a Stop): withdrawn.
    store.withdrawForms(['frm_3']);
    expect(note('frm_3')).toBe('withdrawn');
  });

  it('a settlement while the answer is on its way is judged when it ends', async () => {
    create('frm_1');
    create('frm_2');
    const first = broker.submit('ses_a', 'frm_1', { q0: 'A' });
    replied('frm_1');
    sent[0]?.resolve();
    await first;
    expect(note('frm_1')).toBeUndefined();
    // Answered elsewhere while this window's dismiss was on its way, which then fails with 409.
    const second = broker.dismiss('ses_a', 'frm_2');
    replied('frm_2');
    sent[1]?.reject(error(409, 'FormAlreadySettledError', 'settled'));
    expect(await second).toEqual({ ok: true });
    await settle();
    expect(note('frm_2')).toBe('answered-elsewhere');
  });

  it('0, 1 and n forms: each settles on its own; 30 together with no crosstalk', async () => {
    respond = (call) => call.resolve();
    for (let index = 0; index < 30; index++) create(`frm_${String(index)}`);
    const outcomes = await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        index % 2 === 0
          ? broker.submit('ses_a', `frm_${String(index)}`, { q0: 'A' })
          : broker.dismiss('ses_a', `frm_${String(index)}`),
      ),
    );
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(sent).toHaveLength(30);
    for (let index = 0; index < 30; index++) {
      if (index % 2 === 0) replied(`frm_${String(index)}`);
      else cancelled(`frm_${String(index)}`);
    }
    expect(Array.from({ length: 30 }, (_, index) => note(`frm_${String(index)}`))).toEqual(
      Array.from({ length: 30 }, () => undefined),
    );
  });
});
