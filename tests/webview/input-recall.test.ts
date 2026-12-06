// FR-CHAT-24, SPEC-CHAT-18: the pure part of the recall of earlier messages in the input box:
// which key it takes, what it recalls, what it keeps. For 0, 1, n (30), 1000 messages, a message
// of the longest allowed length, multi-line texts and surrogate pairs.
import { describe, expect, it, vi } from 'vitest';
import { MAX_PROMPT_LENGTH } from '../../src/chat/protocol';
import {
  NOT_RECALLING,
  type Recall,
  type RecallKey,
  type RecallResult,
  type RecallSource,
  recallKey,
  recallTexts,
} from '../../src/webview/input/recall';

const user = (text: string | undefined): RecallSource =>
  text === undefined ? { role: 'user' } : { role: 'user', text };
const assistant: RecallSource = { role: 'assistant' };
const many = (count: number): RecallSource[] =>
  Array.from({ length: count }, (_, index) => user(`message ${String(index + 1)}`));

/** A press of `key` in a field holding `value`, the caret at `caret` (the end by default). */
function press(
  key: string,
  value: string,
  extra: Partial<RecallKey> & { caret?: number } = {},
): RecallKey {
  const { caret = value.length, ...rest } = extra;
  return {
    key,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    composing: false,
    listOpen: false,
    value,
    selectionStart: caret,
    selectionEnd: caret,
    onFirstLine: () => true,
    onLastLine: () => true,
    ...rest,
  };
}

/** The result of a press that the recall takes; fails the test otherwise. */
function taken(result: RecallResult) {
  if (!result.handled) throw new Error('the key was not taken');
  return result;
}

describe('recallTexts', () => {
  it('has no text for 0 messages, and none for assistant messages and empty ones', () => {
    expect(recallTexts([])).toEqual([]);
    expect(recallTexts([assistant, user(undefined), user(''), user(' \n\t')])).toEqual([]);
  });

  it('lists the user messages newest first', () => {
    expect(recallTexts([user('a'), assistant, user('b'), assistant, user('c')])).toEqual([
      'c',
      'b',
      'a',
    ]);
  });

  it('keeps a message as it is: its line breaks, its spaces and its length', () => {
    const long = 'x'.repeat(MAX_PROMPT_LENGTH);
    expect(recallTexts([user(' a\n\nb  '), user(long)])).toEqual([long, ' a\n\nb  ']);
  });

  it('lists 1000 messages', () => {
    const texts = recallTexts(many(1000));
    expect(texts).toHaveLength(1000);
    expect(texts[0]).toBe('message 1000');
    expect(texts[999]).toBe('message 1');
  });
});

describe('recallKey: when the key is the recall', () => {
  const messages = many(3);

  it('leaves every other key alone', () => {
    for (const key of ['ArrowLeft', 'ArrowRight', 'Enter', 'a', 'PageUp', 'Home']) {
      expect(recallKey(press(key, ''), NOT_RECALLING, messages)).toEqual({ handled: false });
    }
  });

  it('leaves ArrowUp and ArrowDown to the caret with 0 earlier messages', () => {
    expect(recallKey(press('ArrowUp', 'draft'), NOT_RECALLING, [])).toEqual({ handled: false });
    expect(recallKey(press('ArrowDown', 'draft'), NOT_RECALLING, [])).toEqual({ handled: false });
    expect(recallKey(press('ArrowUp', ''), NOT_RECALLING, [assistant, user('')])).toEqual({
      handled: false,
    });
  });

  it('takes no key with a modifier', () => {
    for (const modifier of ['shiftKey', 'altKey', 'ctrlKey', 'metaKey'] as const) {
      expect(
        recallKey(press('ArrowUp', '', { [modifier]: true }), NOT_RECALLING, messages),
      ).toEqual({ handled: false });
    }
  });

  it('stands back during an IME composition and while a list is open', () => {
    expect(recallKey(press('ArrowUp', '', { composing: true }), NOT_RECALLING, messages)).toEqual({
      handled: false,
    });
    expect(recallKey(press('ArrowUp', '', { listOpen: true }), NOT_RECALLING, messages)).toEqual({
      handled: false,
    });
    const shown: Recall = { position: 0, draft: '', shown: 'message 3' };
    expect(recallKey(press('ArrowDown', 'message 3', { listOpen: true }), shown, messages)).toEqual(
      { handled: false },
    );
  });

  it('leaves a selection to the caret', () => {
    expect(
      recallKey(
        press('ArrowUp', 'abc', { selectionStart: 0, selectionEnd: 3 }),
        NOT_RECALLING,
        messages,
      ),
    ).toEqual({ handled: false });
  });

  it('takes ArrowUp only on the first line: a line break before the caret ends it', () => {
    const draft = 'first\nsecond';
    expect(recallKey(press('ArrowUp', draft), NOT_RECALLING, messages)).toEqual({
      handled: false,
    });
    expect(recallKey(press('ArrowUp', draft, { caret: 5 }), NOT_RECALLING, messages).handled).toBe(
      true,
    );
    // At the very start, also of a text that starts with a line break.
    expect(recallKey(press('ArrowUp', '\nx', { caret: 0 }), NOT_RECALLING, messages).handled).toBe(
      true,
    );
    expect(recallKey(press('ArrowUp', '\nx', { caret: 1 }), NOT_RECALLING, messages).handled).toBe(
      false,
    );
  });

  it('asks for the lines the user sees only when no line break is in the way', () => {
    let asked = 0;
    const onFirstLine = () => {
      asked++;
      return false;
    };
    // A wrapped line: not the first line, the caret moves.
    expect(
      recallKey(press('ArrowUp', 'a long wrapped line', { onFirstLine }), NOT_RECALLING, messages),
    ).toEqual({ handled: false });
    expect(asked).toBe(1);
    recallKey(press('ArrowUp', 'a\nb', { onFirstLine }), NOT_RECALLING, messages);
    expect(asked).toBe(1);
  });

  it('takes ArrowDown only from a recalled message, and only on its last line', () => {
    const shown: Recall = { position: 1, draft: 'mine', shown: 'message 2' };
    // The draft shows: the caret moves.
    expect(recallKey(press('ArrowDown', 'mine'), NOT_RECALLING, messages)).toEqual({
      handled: false,
    });
    // A line break after the caret, or a wrapped line with more below.
    expect(
      recallKey(
        press('ArrowDown', 'message 2', { caret: 0, onLastLine: () => false }),
        shown,
        messages,
      ),
    ).toEqual({ handled: false });
    const lines: Recall = { position: 0, draft: '', shown: 'a\nb' };
    expect(recallKey(press('ArrowDown', 'a\nb', { caret: 0 }), lines, [user('a\nb')])).toEqual({
      handled: false,
    });
    expect(recallKey(press('ArrowDown', 'a\nb', { caret: 3 }), lines, [user('a\nb')]).handled).toBe(
      true,
    );
  });
});

describe('recallKey: walking through the messages', () => {
  it('shows 1 message, keeps the draft, and restores it past the newest', () => {
    const messages = [user('only')];
    const up = taken(recallKey(press('ArrowUp', 'my draft'), NOT_RECALLING, messages));
    expect(up).toMatchObject({
      text: 'only',
      caret: 0,
      said: { kind: 'message', number: 1, total: 1 },
      recall: { position: 0, draft: 'my draft', shown: 'only' },
    });
    // The oldest: the key keeps its default.
    expect(recallKey(press('ArrowUp', 'only', { caret: 0 }), up.recall, messages)).toEqual({
      handled: false,
    });
    const down = taken(recallKey(press('ArrowDown', 'only'), up.recall, messages));
    expect(down).toMatchObject({
      text: 'my draft',
      caret: 'my draft'.length,
      said: { kind: 'draft' },
      recall: NOT_RECALLING,
    });
    // The draft shows again: ArrowDown moves the caret.
    expect(recallKey(press('ArrowDown', 'my draft'), down.recall, messages)).toEqual({
      handled: false,
    });
  });

  it('walks 30 messages back and forth, the position counted from the newest', () => {
    const messages = many(30);
    let recall: Recall = NOT_RECALLING;
    let value = '';
    for (let step = 1; step <= 30; step++) {
      const result = taken(recallKey(press('ArrowUp', value, { caret: 0 }), recall, messages));
      expect(result.said).toEqual({ kind: 'message', number: step, total: 30 });
      expect(result.text).toBe(`message ${String(31 - step)}`);
      recall = result.recall;
      value = result.text;
    }
    expect(recallKey(press('ArrowUp', value, { caret: 0 }), recall, messages).handled).toBe(false);
    for (let step = 29; step >= 1; step--) {
      const result = taken(recallKey(press('ArrowDown', value), recall, messages));
      expect(result.said).toEqual({ kind: 'message', number: step, total: 30 });
      recall = result.recall;
      value = result.text;
    }
    expect(value).toBe('message 30');
    const back = taken(recallKey(press('ArrowDown', value), recall, messages));
    expect(back.text).toBe('');
    expect(back.recall).toEqual(NOT_RECALLING);
  });

  it('reaches the oldest of 1000 messages and comes back to the draft', () => {
    const messages = many(1000);
    let recall: Recall = NOT_RECALLING;
    let value = 'typed';
    for (let step = 0; step < 1000; step++) {
      const result = taken(recallKey(press('ArrowUp', value, { caret: 0 }), recall, messages));
      recall = result.recall;
      value = result.text;
    }
    expect(value).toBe('message 1');
    expect(recall.position).toBe(999);
    expect(recall.draft).toBe('typed');
    for (let step = 0; step < 1000; step++) {
      const result = taken(recallKey(press('ArrowDown', value), recall, messages));
      recall = result.recall;
      value = result.text;
    }
    expect(value).toBe('typed');
    expect(recall).toEqual(NOT_RECALLING);
  });

  it('recalls a message of 262,144 characters and the draft after it', () => {
    const long = `${'é'.repeat(MAX_PROMPT_LENGTH - 1)}\n`;
    const messages = [user(long)];
    const up = taken(recallKey(press('ArrowUp', 'd'), NOT_RECALLING, messages));
    expect(up.text).toHaveLength(MAX_PROMPT_LENGTH);
    expect(up.caret).toBe(0);
    // The caret is at the start, so ArrowUp has no line break before it: still the first line.
    expect(up.recall.shown).toBe(long);
    // The caret at the end is behind the last line break: the last line.
    const down = taken(recallKey(press('ArrowDown', long), up.recall, messages));
    expect(down.text).toBe('d');
  });

  it('puts the caret at the start going up and at the end going down, so the key goes on', () => {
    const messages = [user('one\ntwo'), user('three\nfour')];
    const up = taken(recallKey(press('ArrowUp', ''), NOT_RECALLING, messages));
    expect(up.text).toBe('three\nfour');
    expect(up.caret).toBe(0);
    const older = taken(recallKey(press('ArrowUp', up.text, { caret: 0 }), up.recall, messages));
    expect(older.text).toBe('one\ntwo');
    const newer = taken(
      recallKey(
        press('ArrowDown', older.text, { caret: older.text.length }),
        older.recall,
        messages,
      ),
    );
    expect(newer.text).toBe('three\nfour');
    expect(newer.caret).toBe('three\nfour'.length);
  });

  it('keeps a multi-line draft whole', () => {
    const draft = 'line 1\nline 2\n';
    const messages = [user('x')];
    const up = taken(recallKey(press('ArrowUp', draft, { caret: 3 }), NOT_RECALLING, messages));
    expect(up.recall.draft).toBe(draft);
    expect(taken(recallKey(press('ArrowDown', 'x'), up.recall, messages)).text).toBe(draft);
  });
});

describe('recallKey: an edited field and a changed list', () => {
  const messages = [user('old'), user('new')];

  it('makes an edited recalled message the draft', () => {
    const up = taken(recallKey(press('ArrowUp', 'first draft'), NOT_RECALLING, messages));
    expect(up.text).toBe('new');
    // The user typed: the field holds something else now.
    const again = taken(
      recallKey(press('ArrowUp', 'new, edited', { caret: 0 }), up.recall, messages),
    );
    expect(again.text).toBe('new');
    expect(again.recall).toEqual({ position: 0, draft: 'new, edited', shown: 'new' });
    // The edited text is the draft: it comes back past the newest, the first draft is gone.
    expect(taken(recallKey(press('ArrowDown', 'new'), again.recall, messages)).text).toBe(
      'new, edited',
    );
  });

  it('does not go forward from an edited recalled message: it is the draft', () => {
    const up = taken(recallKey(press('ArrowUp', ''), NOT_RECALLING, messages));
    expect(recallKey(press('ArrowDown', 'new, edited'), up.recall, messages)).toEqual({
      handled: false,
    });
  });

  it('starts again when the draft was replaced (a send emptied it)', () => {
    const up = taken(recallKey(press('ArrowUp', ''), NOT_RECALLING, messages));
    const after = taken(recallKey(press('ArrowUp', ''), up.recall, [...messages, user('sent')]));
    expect(after.text).toBe('sent');
    expect(after.said).toEqual({ kind: 'message', number: 1, total: 3 });
  });

  it('keeps the draft when a message came and the unedited shown one moved in the list', () => {
    const up = taken(recallKey(press('ArrowUp', 'd'), NOT_RECALLING, messages));
    const grown = [...messages, user('later')];
    // The list is now later, new, old: the shown 'new' is found again at position 1.
    const older = taken(recallKey(press('ArrowUp', 'new', { caret: 0 }), up.recall, grown));
    expect(older.text).toBe('old');
    expect(older.recall).toEqual({ position: 2, draft: 'd', shown: 'old' });
    expect(older.said).toEqual({ kind: 'message', number: 3, total: 3 });
    // Down goes to the message that came, then back to the draft 'd'.
    const newer = taken(recallKey(press('ArrowDown', 'new'), up.recall, grown));
    expect(newer.text).toBe('later');
    expect(taken(recallKey(press('ArrowDown', 'later'), newer.recall, grown)).text).toBe('d');
  });

  it('brings the draft back from a shown text that is no longer in the list', () => {
    const up = taken(recallKey(press('ArrowUp', 'kept'), NOT_RECALLING, messages));
    // A reload of the history without it: the field still shows 'new'.
    const down = taken(recallKey(press('ArrowDown', 'new'), up.recall, [user('other')]));
    expect(down.text).toBe('kept');
    expect(down.recall).toEqual(NOT_RECALLING);
    // Up from it starts at the newest of the new list, the draft kept.
    const again = taken(recallKey(press('ArrowUp', 'new', { caret: 0 }), up.recall, [user('x')]));
    expect(again.text).toBe('x');
    expect(again.recall.draft).toBe('kept');
  });

  it('asks nothing at the very start (up) and the very end (down): those are the first and the last line', () => {
    const asked = vi.fn(() => false);
    const up = recallKey(
      press('ArrowUp', 'a long wrapped line', { caret: 0, onFirstLine: asked }),
      NOT_RECALLING,
      messages,
    );
    expect(up.handled).toBe(true);
    const shown: Recall = { position: 0, draft: 'd', shown: 'new' };
    const down = recallKey(press('ArrowDown', 'new', { onLastLine: asked }), shown, messages);
    expect(down.handled).toBe(true);
    expect(asked).not.toHaveBeenCalled();
  });

  it('lists the same message sent again and again once (consecutive duplicates)', () => {
    const repeated = [user('a'), user('b'), user('b'), user('b'), assistant, user('b'), user('a')];
    // Newest first: a, b (the three b's, also across an answer, are one), a.
    expect(recallTexts(repeated)).toEqual(['a', 'b', 'a']);
    const up = taken(recallKey(press('ArrowUp', ''), NOT_RECALLING, repeated));
    expect(up.said).toEqual({ kind: 'message', number: 1, total: 3 });
  });

  it('treats a caret inside a surrogate pair like any other on the first line', () => {
    const draft = '😀 and 😀';
    // Between the two halves of the first emoji: no line break, so the first line.
    expect(recallKey(press('ArrowUp', draft, { caret: 1 }), NOT_RECALLING, messages).handled).toBe(
      true,
    );
    // The same before a line break.
    expect(
      recallKey(press('ArrowUp', `😀\n😀`, { caret: 3 }), NOT_RECALLING, messages).handled,
    ).toBe(false);
    expect(
      recallKey(
        press('ArrowDown', `😀\n😀`, { caret: 1 }),
        { position: 0, draft: '', shown: `😀\n😀` },
        [user(`😀\n😀`)],
      ).handled,
    ).toBe(false);
  });

  it('recalls texts with surrogate pairs whole and puts the caret on a character boundary', () => {
    const emoji = '😀𝔘'.repeat(1000);
    const up = taken(recallKey(press('ArrowUp', '😀'), NOT_RECALLING, [user(emoji)]));
    expect(up.text).toBe(emoji);
    expect(up.caret).toBe(0);
    const down = taken(recallKey(press('ArrowDown', emoji), up.recall, [user(emoji)]));
    expect(down.text).toBe('😀');
    expect(down.caret).toBe(2);
  });
});
