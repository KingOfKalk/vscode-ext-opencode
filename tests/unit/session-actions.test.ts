// SPEC-SES-02: "New session" creates a session in the session root folder and reports OpenCode's
// error type and message; "Open" goes through the seam the chat editor registers.
import { describe, expect, it, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import { createSession, SessionOpeners } from '../../src/sessions/actions';

describe('createSession (SPEC-SES-02, SPEC-INST-12)', () => {
  it('posts the session root folder as location.directory and returns the new ID', async () => {
    const client = { createSession: vi.fn().mockResolvedValue({ id: 'ses_1', title: 'x' }) };
    expect(await createSession(client, '/work/api')).toEqual({ ok: true, id: 'ses_1' });
    expect(client.createSession).toHaveBeenCalledExactlyOnceWith({
      location: { directory: '/work/api' },
    });
  });

  it('writes the review mode at creation (SPEC-CHG-11, FR-CHG-17.1): both modes, and none without one', async () => {
    for (const review of ['perTask', 'none'] as const) {
      const client = { createSession: vi.fn().mockResolvedValue({ id: 'ses_1' }) };
      expect(await createSession(client, '/work', review)).toEqual({ ok: true, id: 'ses_1' });
      expect(client.createSession).toHaveBeenCalledExactlyOnceWith({
        location: { directory: '/work' },
        metadata: { 'vscodeExt.modes': { review } },
      });
    }
    // The review mode is the only key a new session gets: no approval mode (as configured).
    const client = { createSession: vi.fn().mockResolvedValue({ id: 'ses_2' }) };
    await createSession(client, '/work');
    expect(client.createSession.mock.calls[0]?.[0]).not.toHaveProperty('metadata');
  });

  it('reports the error type and message of OpenCode', async () => {
    const client = {
      createSession: vi
        .fn()
        .mockRejectedValue(
          new OpenCodeError(400, 'InvalidRequestError', 'The directory does not exist.', {}),
        ),
    };
    expect(await createSession(client, '/gone')).toEqual({
      ok: false,
      type: 'InvalidRequestError',
      message: 'The directory does not exist.',
    });
  });

  it('reports a network error or timeout with its type', async () => {
    const client = {
      createSession: vi
        .fn()
        .mockRejectedValue(
          new OpenCodeError(0, 'TimeoutError', 'No answer within 30 s.', undefined),
        ),
    };
    expect(await createSession(client, '/work')).toMatchObject({
      ok: false,
      type: 'TimeoutError',
    });
  });

  it('reports any other error too, and an answer without an ID', async () => {
    expect(
      await createSession({ createSession: vi.fn().mockRejectedValue(new Error('boom')) }, '/w'),
    ).toEqual({ ok: false, type: 'Error', message: 'boom' });
    expect(
      await createSession({ createSession: vi.fn().mockResolvedValue({ title: 'no id' }) }, '/w'),
    ).toMatchObject({ ok: false, type: 'InvalidResponse' });
    expect(
      await createSession({ createSession: vi.fn().mockResolvedValue(undefined) }, '/w'),
    ).toMatchObject({ ok: false, type: 'InvalidResponse' });
  });
});

describe('SessionOpeners (the seam of the chat editor)', () => {
  it('opens nothing and says so until a chat editor registers', async () => {
    const openers = new SessionOpeners();
    expect(openers.available).toBe(false);
    expect(await openers.open('ses_1')).toBe(false);
  });

  it('hands the session ID to the registered opener, and waits for it', async () => {
    const openers = new SessionOpeners();
    const order: string[] = [];
    openers.register(async (id) => {
      await Promise.resolve();
      order.push(`opened ${id}`);
    });
    expect(openers.available).toBe(true);
    expect(await openers.open('ses_1')).toBe(true);
    order.push('after');
    expect(order).toEqual(['opened ses_1', 'after']);
  });

  it('forgets the opener on dispose, but not one that replaced it', async () => {
    const openers = new SessionOpeners();
    const first = vi.fn();
    const second = vi.fn();
    const one = openers.register(first);
    openers.register(second);
    one.dispose();
    await openers.open('a');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith('a', undefined);
  });

  it('hands the target (what to focus) to the opener', async () => {
    const openers = new SessionOpeners();
    const opener = vi.fn();
    openers.register(opener);
    await openers.open('a', 'pending');
    expect(opener).toHaveBeenCalledWith('a', 'pending');
  });
});
