// SPEC-SES-02, FR-SES-02, FR-SES-11: what Rename and Delete do, without VS Code: the cleaned title
// and its cap, and the calls to OpenCode. 0, 1, n and very large: no, one and 30 child sessions,
// a title of 0, 1, 200, 201 and 10,000 characters, and control characters.
import { describe, expect, it, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import type { ActionOutcome } from '../../src/chat/actions';
import {
  checkTitle,
  cleanTitle,
  cutTitle,
  lengthOf,
  MAX_TITLE_LENGTH,
  type ManageClient,
  type ManageStore,
  SessionManager,
  shownTitle,
} from '../../src/sessions/manage';
import { format } from './l10n-format';

describe('cleanTitle (SPEC-SES-02)', () => {
  it('keeps a plain title, trims it and keeps the inner spaces', () => {
    expect(cleanTitle('Fix the build')).toBe('Fix the build');
    expect(cleanTitle('  Fix  the build  ')).toBe('Fix the build');
    expect(cleanTitle('T')).toBe('T');
  });

  it('turns every run of white space and control characters into one space', () => {
    expect(cleanTitle('a\nb')).toBe('a b');
    expect(cleanTitle('a\r\n\r\n\tb')).toBe('a b');
    expect(cleanTitle('a\u0000b')).toBe('a b');
    expect(cleanTitle('a\u001b[31mred')).toBe('a [31mred');
    expect(cleanTitle('a\u0085b\u2028c\u2029d')).toBe('a b c d');
    expect(cleanTitle('\u0000\u0001\u007f')).toBe('');
  });

  it('removes bidi controls, zero-width characters and the BOM, which change what a title shows', () => {
    expect(cleanTitle('a\u202eb\u202cc')).toBe('abc');
    expect(cleanTitle('a\u2066b\u2069c\u200ed\u200fe\u061cf')).toBe('abcdef');
    expect(cleanTitle('a\u200bb\u2060c\ufeffd')).toBe('abcd');
    expect(cleanTitle('\u200b\u200b')).toBe('');
  });

  it('keeps the joiners of emoji sequences and the emoji themselves', () => {
    const family = '👨\u200d👩\u200d👧';
    expect(cleanTitle(`x ${family} y`)).toBe(`x ${family} y`);
    expect(cleanTitle('a\u200cb')).toBe('a\u200cb');
  });

  it('removes the other default-ignorable characters: a title of only a Hangul filler (U+3164) is empty', () => {
    expect(cleanTitle('\u3164')).toBe('');
    expect(cleanTitle('\u115f\u1160\uffa0')).toBe('');
    expect(cleanTitle('a\u3164b\u00adc\u034fd')).toBe('abcd');
    expect(checkTitle('\u3164\u3164')).toEqual({ ok: false, problem: 'empty' });
  });

  it('keeps the variation selectors (U+FE00 to U+FE0F, U+E0100 to U+E01EF) and the joiners', () => {
    expect(cleanTitle('\u2764\ufe0f')).toBe('\u2764\ufe0f');
    expect(cleanTitle('\u8fbb\u{e0100}')).toBe('\u8fbb\u{e0100}');
    expect(cleanTitle('\u{e01ef}')).toBe('\u{e01ef}');
    expect(cleanTitle('a\u200db\u200cc')).toBe('a\u200db\u200cc');
  });

  it('replaces a lone surrogate, which is no text', () => {
    expect(cleanTitle('a\ud800b')).toBe('a�b');
    expect(cleanTitle('a\udc00b')).toBe('a�b');
    expect(cleanTitle('a😀b')).toBe('a😀b');
  });

  it('copes with a very large input: 2,000,000 characters', () => {
    expect(cleanTitle('x'.repeat(2_000_000))).toHaveLength(2_000_000);
    expect(cleanTitle(' \n'.repeat(1_000_000))).toBe('');
  });
});

describe('checkTitle (SPEC-SES-02: empty input refused, a length cap)', () => {
  it('0: nothing, only spaces and only control characters are empty', () => {
    for (const raw of ['', ' ', '   ', '\n', '\t \n', '\u0000', '\u200b', '\u202e']) {
      expect(checkTitle(raw), JSON.stringify(raw)).toEqual({ ok: false, problem: 'empty' });
    }
  });

  it('1: one character is fine', () => {
    expect(checkTitle('T')).toEqual({ ok: true, title: 'T' });
  });

  it('n: the cap is 200 characters; an emoji counts once, not twice', () => {
    expect(MAX_TITLE_LENGTH).toBe(200);
    expect(checkTitle('x'.repeat(200))).toEqual({ ok: true, title: 'x'.repeat(200) });
    expect(checkTitle('x'.repeat(201))).toEqual({ ok: false, problem: 'tooLong', length: 201 });
    expect(checkTitle('😀'.repeat(200))).toMatchObject({ ok: true });
    expect(checkTitle('😀'.repeat(201))).toEqual({ ok: false, problem: 'tooLong', length: 201 });
  });

  it('very large: 10,000 and 2,000,000 characters are refused with their length', () => {
    expect(checkTitle('x'.repeat(10_000))).toEqual({
      ok: false,
      problem: 'tooLong',
      length: 10_000,
    });
    expect(checkTitle('y'.repeat(2_000_000))).toMatchObject({ problem: 'tooLong' });
  });

  it('checks the cleaned title: 10,000 characters of white space are empty, control characters do not count', () => {
    expect(checkTitle(' '.repeat(10_000))).toEqual({ ok: false, problem: 'empty' });
    expect(checkTitle(`${'x'.repeat(200)}\n\n\u0000`)).toEqual({
      ok: true,
      title: 'x'.repeat(200),
    });
  });

  it('sends a title with control characters cleaned, never as typed', () => {
    expect(checkTitle('a\u0000b\nc\u202ed\u001b[31m')).toEqual({ ok: true, title: 'a b cd [31m' });
  });
});

describe('lengthOf and cutTitle', () => {
  it('counts code points and cuts at a character, never inside a surrogate pair', () => {
    expect(lengthOf('')).toBe(0);
    expect(lengthOf('a')).toBe(1);
    expect(lengthOf('😀😀')).toBe(2);
    expect(cutTitle('short', 80)).toBe('short');
    expect(cutTitle('😀'.repeat(5), 3)).toBe('😀😀😀…');
    expect(cutTitle('x'.repeat(10_000), 80)).toBe(`${'x'.repeat(80)}…`);
  });

  it('cuts between grapheme clusters: a letter with its accent, an emoji sequence stay whole', () => {
    const accented = 'e\u0301'.repeat(5);
    expect(cutTitle(accented, 3)).toBe('e\u0301…');
    const family = '👨\u200d👩\u200d👧';
    expect(cutTitle(`${family}${family}`, 7)).toBe(`${family}…`);
    expect(cutTitle(`ab${family}`, 3)).toBe('ab…');
  });

  it('cuts by code points when one cluster alone is longer than the cap', () => {
    expect(cutTitle(`a${'\u0301'.repeat(50)}`, 10)).toBe(`a${'\u0301'.repeat(9)}…`);
  });

  it('names a session without a title, and cuts and cleans one for a modal', () => {
    expect(shownTitle(undefined, 'Untitled session')).toBe('Untitled session');
    expect(shownTitle('', 'Untitled session')).toBe('Untitled session');
    expect(shownTitle(' \u0000 ', 'Untitled session')).toBe('Untitled session');
    expect(shownTitle('a\nb', 'Untitled session')).toBe('a b');
    expect(shownTitle('x'.repeat(10_000), 'Untitled session')).toBe(`${'x'.repeat(80)}…`);
  });
});

/** A store with a tree of sessions, and a client that records. */
function setup() {
  const sessions = new Map<string, { title?: string; children: string[]; busy: boolean }>();
  const store: ManageStore = {
    session: (id) => sessions.get(id),
    descendants: (id) => {
      const all: { id: string }[] = [];
      const walk = (parent: string) => {
        for (const child of sessions.get(parent)?.children ?? []) {
          walk(child);
          all.push({ id: child });
        }
      };
      walk(id);
      return all;
    },
    treeBusy: (id) =>
      sessions.get(id)?.busy === true ||
      store.descendants(id).some((child) => sessions.get(child.id)?.busy === true),
  };
  const calls: string[] = [];
  const updateSession = vi.fn((id: string, body: { title?: string | null }) => {
    calls.push(`rename ${id} ${JSON.stringify(body)}`);
    return Promise.resolve();
  });
  const deleteSession = vi.fn((id: string) => {
    calls.push(`delete ${id}`);
    return Promise.resolve();
  });
  const stop = vi.fn((id: string): Promise<ActionOutcome> => {
    calls.push(`stop ${id}`);
    return Promise.resolve({ ok: true });
  });
  const log = {
    debug: vi.fn<(message: string) => void>(),
    warn: vi.fn<(message: string) => void>(),
  };
  const state = { client: { updateSession, deleteSession } as ManageClient | undefined };
  const manager = new SessionManager({
    store,
    client: () => state.client,
    stop,
    log,
    t: format,
  });
  const add = (id: string, title: string | undefined, children: string[] = [], busy = false) => {
    sessions.set(id, { ...(title === undefined ? {} : { title }), children, busy });
  };
  return { manager, add, sessions, calls, updateSession, deleteSession, stop, log, state };
}

describe('SessionManager.rename (SPEC-SES-02)', () => {
  it('sends the cleaned title with PATCH', async () => {
    const { manager, add, updateSession } = setup();
    add('a', 'Old');
    expect(await manager.rename('a', '  New\ntitle ')).toEqual({ ok: true });
    expect(updateSession).toHaveBeenCalledExactlyOnceWith('a', { title: 'New title' });
  });

  it('sends nothing for the title it has already, also written differently', async () => {
    const { manager, add, updateSession } = setup();
    add('a', 'Same title');
    expect(await manager.rename('a', 'Same title')).toEqual({ ok: true });
    expect(await manager.rename('a', ' Same\u200b title ')).toEqual({ ok: true });
    expect(updateSession).not.toHaveBeenCalled();
  });

  it('refuses an empty title and one over the cap, without a call (0 and very large)', async () => {
    const { manager, add, updateSession } = setup();
    add('a', 'Old');
    expect(await manager.rename('a', '')).toEqual({
      ok: false,
      error: 'The title must not be empty.',
    });
    expect(await manager.rename('a', ' \n\u0000 ')).toMatchObject({ ok: false });
    expect(await manager.rename('a', 'x'.repeat(10_000))).toEqual({
      ok: false,
      error: 'The title is too long: 10000 characters, 200 at most.',
    });
    expect(updateSession).not.toHaveBeenCalled();
  });

  it('says so when it is not connected or the session is gone', async () => {
    const { manager, add, state, updateSession } = setup();
    add('a', 'Old');
    state.client = undefined;
    expect(await manager.rename('a', 'New')).toEqual({
      ok: false,
      error: 'Not connected to OpenCode.',
    });
    state.client = { updateSession, deleteSession: vi.fn() };
    expect(await manager.rename('gone', 'New')).toEqual({
      ok: false,
      error: 'This session was deleted.',
    });
    expect(updateSession).not.toHaveBeenCalled();
  });

  it("reports OpenCode's error and logs its type only, never the title", async () => {
    const { manager, add, updateSession, log } = setup();
    add('a', 'Old');
    updateSession.mockRejectedValue(
      new OpenCodeError(404, 'SessionNotFoundError', 'Session not found: a', {}),
    );
    expect(await manager.rename('a', 'Secret plan')).toEqual({
      ok: false,
      error: 'The session was not renamed. OpenCode reported: Session not found: a',
    });
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'Renaming a session failed: SessionNotFoundError',
    );
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('Secret');
  });

  it('reads the title for the input box cleaned, empty for none', () => {
    const { manager, add } = setup();
    add('a', ' Two\nlines ');
    add('b', undefined);
    expect(manager.titleOf('a')).toBe('Two lines');
    expect(manager.titleOf('b')).toBe('');
    expect(manager.titleOf('missing')).toBe('');
  });
});

describe('SessionManager.plan (what the Delete modal says)', () => {
  it('0 children: none; 1 child; 30 children, at any depth', () => {
    const { manager, add } = setup();
    add('lonely', 'Lonely');
    expect(manager.plan('lonely')).toEqual({ title: 'Lonely', children: 0, busy: false });
    add('one', 'One', ['c1']);
    add('c1', 'Child');
    expect(manager.plan('one')).toMatchObject({ children: 1 });
    const many = Array.from({ length: 29 }, (_, index) => `k${String(index)}`);
    add('many', 'Many', ['deep', ...many]);
    add('deep', 'Deep', ['grand']);
    add('grand', 'Grand');
    for (const id of many) add(id, id);
    expect(manager.plan('many')).toMatchObject({ children: 31 });
  });

  it('shows a title cleaned and cut, "Untitled session" for none, and no plan for an unknown session', () => {
    const { manager, add } = setup();
    add('long', `${'x'.repeat(10_000)}`);
    add('none', undefined);
    add('dirty', 'a\nb\u202ec');
    expect(manager.plan('long')?.title).toBe(`${'x'.repeat(80)}…`);
    expect(manager.plan('none')?.title).toBe('Untitled session');
    expect(manager.plan('dirty')?.title).toBe('a bc');
    expect(manager.plan('missing')).toBeUndefined();
  });

  it('says busy when the session or any session below it works', () => {
    const { manager, add } = setup();
    add('parent', 'P', ['child']);
    add('child', 'C', [], true);
    add('idle', 'I');
    expect(manager.plan('parent')?.busy).toBe(true);
    expect(manager.plan('idle')?.busy).toBe(false);
  });
});

describe('SessionManager.delete (SPEC-SES-02, FR-SES-11, decision 7.2)', () => {
  it('deletes an idle session with DELETE and names it and its children', async () => {
    const { manager, add, calls, stop } = setup();
    add('a', 'A', ['b', 'c']);
    add('b', 'B', ['d']);
    add('c', 'C');
    add('d', 'D');
    const outcome = await manager.delete('a');
    expect(outcome).toEqual({ ok: true, ids: ['a', 'd', 'b', 'c'] });
    expect(calls).toEqual(['delete a']);
    expect(stop).not.toHaveBeenCalled();
  });

  it('0 children: only the session', async () => {
    const { manager, add } = setup();
    add('a', 'A');
    expect(await manager.delete('a')).toEqual({ ok: true, ids: ['a'] });
  });

  it('30 children: all of them are named, to close their chat editors', async () => {
    const { manager, add } = setup();
    const children = Array.from({ length: 30 }, (_, index) => `c${String(index)}`);
    add('a', 'A', children);
    for (const id of children) add(id, id);
    const outcome = await manager.delete('a');
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.ok && outcome.ids).toHaveLength(31);
  });

  it('stops a working session first, then deletes it (Stop and delete)', async () => {
    const { manager, add, calls } = setup();
    add('a', 'A', ['b']);
    add('b', 'B', [], true);
    expect(await manager.delete('a')).toEqual({ ok: true, ids: ['a', 'b'] });
    expect(calls).toEqual(['stop a', 'delete a']);
  });

  it('a Stop that failed is logged and the Delete goes on: OpenCode interrupts a working session by itself (probe P7)', async () => {
    const { manager, add, calls, stop, log } = setup();
    add('a', 'Secret plan', [], true);
    stop.mockResolvedValue({
      ok: false,
      error: 'The session was not stopped. OpenCode reported: x',
    });
    expect(await manager.delete('a')).toEqual({ ok: true, ids: ['a'] });
    expect(stop).toHaveBeenCalledExactlyOnceWith('a');
    expect(calls).toEqual(['delete a']);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith('Stopping a session before its Delete failed');
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('Secret');
  });

  it('shows a message from OpenCode as plain text: no link, no icon, no hidden character; its type only when plain', async () => {
    const { manager, add, deleteSession, updateSession, log } = setup();
    add('a', 'A');
    const hostile = 'see [x](command:y) $(zap) \u202e';
    const shown = 'see ［x］(command:y) \\$(zap) \\u{202E}';
    deleteSession.mockRejectedValue(new OpenCodeError(500, 'Evil [x](command:y)', hostile, {}));
    expect(await manager.delete('a')).toEqual({
      ok: false,
      error: `The session was not deleted. OpenCode reported: ${shown}`,
    });
    expect(log.warn).toHaveBeenLastCalledWith('Deleting a session failed: Error');
    updateSession.mockRejectedValue(new OpenCodeError(400, 'InvalidRequestError', hostile, {}));
    expect(await manager.rename('a', 'New')).toEqual({
      ok: false,
      error: `The session was not renamed. OpenCode reported: ${shown}`,
    });
    expect(log.warn).toHaveBeenLastCalledWith('Renaming a session failed: InvalidRequestError');
  });

  it('counts a session that is gone already (404) as deleted, and says nothing else', async () => {
    const { manager, add, deleteSession, log } = setup();
    add('a', 'A');
    deleteSession.mockRejectedValue(
      new OpenCodeError(404, 'SessionNotFoundError', 'Session not found: a', {}),
    );
    expect(await manager.delete('a')).toEqual({ ok: true, ids: ['a'] });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("reports another error with OpenCode's message and logs its type only", async () => {
    const { manager, add, deleteSession, log } = setup();
    add('a', 'Secret plan');
    deleteSession.mockRejectedValue(new OpenCodeError(500, 'UnknownError', 'boom', {}));
    expect(await manager.delete('a')).toEqual({
      ok: false,
      error: 'The session was not deleted. OpenCode reported: boom',
    });
    expect(log.warn).toHaveBeenCalledExactlyOnceWith('Deleting a session failed: UnknownError');
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('Secret');
  });

  it('is not connected, or the session is gone: nothing is called', async () => {
    const { manager, add, state, deleteSession } = setup();
    add('a', 'A');
    expect(await manager.delete('missing')).toEqual({
      ok: false,
      error: 'This session was deleted.',
    });
    state.client = undefined;
    expect(await manager.delete('a')).toEqual({ ok: false, error: 'Not connected to OpenCode.' });
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('is not connected any more after the Stop: nothing is deleted', async () => {
    const { manager, add, state, deleteSession, stop } = setup();
    add('a', 'A', [], true);
    stop.mockImplementation(() => {
      state.client = undefined;
      return Promise.resolve({ ok: true } as const);
    });
    expect(await manager.delete('a')).toEqual({ ok: false, error: 'Not connected to OpenCode.' });
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('ignores a second Delete of the same session while the first is on its way, and allows one after', async () => {
    const { manager, add, deleteSession } = setup();
    add('a', 'A');
    let release: () => void = () => undefined;
    deleteSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const first = manager.delete('a');
    expect(await manager.delete('a')).toEqual({
      ok: false,
      error: 'This session is being deleted already.',
    });
    release();
    expect(await first).toMatchObject({ ok: true });
    expect(await manager.delete('a')).toMatchObject({ ok: true });
    expect(deleteSession).toHaveBeenCalledTimes(2);
  });
});
