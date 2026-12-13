// Overview §3.4 "untrusted sender": the host checks every message of a chat editor webview. One
// test per rule: shape, own session, session in the store, command allowlist, link scheme.
import { describe, expect, it } from 'vitest';
import {
  checkWebviewMessage,
  MAX_DIFF_QUERY_FIELD,
  MAX_HELD_INDEX,
  MAX_OVERWRITE_FILES,
  type SenderContext,
  externalUrl,
  parseSavedState,
  parseWebviewMessage,
} from '../../src/chat/checks';
import {
  MAX_AGENT_NAME_LENGTH,
  MAX_BLOCK_LENGTH,
  MAX_ANSWER_LENGTH,
  MAX_FEEDBACK_LENGTH,
  MAX_FORM_FIELDS,
  MAX_FORM_OPTIONS,
  MAX_GROUP_PAGE,
  MAX_MENTION_KEY_LENGTH,
  MAX_MENTION_QUERY_LENGTH,
  MAX_MODEL_ID_LENGTH,
  MAX_PROMPT_LENGTH,
  MAX_QUERY_GROUPS,
  MAX_STEP,
  MAX_TEXT_LENGTH,
  PROTOCOL,
  WEBVIEW_ACTIONS,
} from '../../src/chat/protocol';
import { MAX_PATH_CANDIDATES, MAX_PATH_LENGTH } from '../../src/chat/paths';
import { COMMANDS } from '../../src/ids';

const sender = { sessionID: 'ses_a', exists: (id: string) => id === 'ses_a' || id === 'ses_b' };
const check = (raw: unknown) => checkWebviewMessage(raw, sender);
const state = { protocol: PROTOCOL, sessionID: 'ses_a', draft: 'hi', contextItems: [] };

describe('untrusted sender (overview §3.4)', () => {
  it('rule 1, shape: drops anything that is not a known message with fields of the right types', () => {
    for (const raw of [
      undefined,
      null,
      'ready',
      [],
      {},
      { type: 'unknown' },
      { type: 'eval', code: '1' },
      { type: 'send', sessionID: 'ses_a' },
      { type: 'send', sessionID: 'ses_a', text: 5 },
      { type: 'send', sessionID: '', text: 'x' },
      { type: 'send', sessionID: 'x'.repeat(257), text: 'x' },
      // Not the characters of an OpenCode session ID.
      { type: 'send', sessionID: 'ses_a/../x', text: 'x' },
      { type: 'cancel', sessionID: 'ses a' },
      { type: 'command', sessionID: 'ses_ä', command: WEBVIEW_ACTIONS.retry.command },
      { type: 'stateSaved', state: { ...state, sessionID: 'ses_a?x=1' } },
      { type: 'send', sessionID: 'ses_a', text: 'x'.repeat(MAX_TEXT_LENGTH + 1) },
      { type: 'cancel' },
      { type: 'command', sessionID: 'ses_a' },
      { type: 'command', sessionID: 'ses_a', command: { id: 'x' } },
      { type: 'copy', text: null },
      { type: 'openLink', url: 1 },
      { type: 'openLink', url: `https://a.test/${'x'.repeat(8192)}` },
      { type: 'stateSaved', state: { ...state, draft: 1 } },
      { type: 'stateSaved', state: { ...state, contextItems: {} } },
      { type: 'stateSaved', state: { ...state, draft: 'x'.repeat(MAX_TEXT_LENGTH + 1) } },
      { type: 'stateSaved', state: { ...state, scrollAnchor: { messageID: 'm', offset: NaN } } },
      { type: 'stateSaved' },
    ]) {
      expect(check(raw), JSON.stringify(raw)).toEqual({ ok: false, reason: 'shape' });
    }
  });

  it('rule 1, shape: passes on only the known fields, as a copy', () => {
    const raw = { type: 'send', sessionID: 'ses_a', text: 'hello', html: '<b>', __proto__x: 1 };
    const parsed = parseWebviewMessage(raw);
    expect(parsed).toEqual({ type: 'send', sessionID: 'ses_a', text: 'hello' });
    expect(parsed).not.toBe(raw);
    expect(parseWebviewMessage({ type: 'ready', extra: 1 })).toEqual({ type: 'ready' });
  });

  it('rule 2, own session: a message about another session than the chat editor is dropped', () => {
    expect(check({ type: 'send', sessionID: 'ses_b', text: 'x' })).toEqual({
      ok: false,
      reason: 'wrong-session',
    });
    expect(check({ type: 'cancel', sessionID: 'ses_b' })).toEqual({
      ok: false,
      reason: 'wrong-session',
    });
    expect(
      check({ type: 'command', sessionID: 'ses_b', command: WEBVIEW_ACTIONS.retry.command }),
    ).toEqual({
      ok: false,
      reason: 'wrong-session',
    });
    expect(check({ type: 'stateSaved', state: { ...state, sessionID: 'ses_b' } })).toEqual({
      ok: false,
      reason: 'wrong-session',
    });
  });

  it('rule 3, session in the store: a session ID the store does not have is dropped', () => {
    const gone = { sessionID: 'ses_gone', exists: () => false };
    expect(checkWebviewMessage({ type: 'send', sessionID: 'ses_gone', text: 'x' }, gone)).toEqual({
      ok: false,
      reason: 'unknown-session',
    });
    expect(checkWebviewMessage({ type: 'cancel', sessionID: 'ses_gone' }, gone)).toEqual({
      ok: false,
      reason: 'unknown-session',
    });
    // Retry is offered when the session is not loaded (a failed start), Close when it was
    // deleted (SPEC-CHAT-01): neither needs the session in the store. Rule 2 still holds.
    for (const action of [WEBVIEW_ACTIONS.retry, WEBVIEW_ACTIONS.close]) {
      expect(action.needsSession).toBe(false);
      expect(
        checkWebviewMessage(
          { type: 'command', sessionID: 'ses_gone', command: action.command },
          gone,
        ),
      ).toEqual({
        ok: true,
        message: { type: 'command', sessionID: 'ses_gone', command: action.command },
      });
      expect(
        checkWebviewMessage({ type: 'command', sessionID: 'ses_x', command: action.command }, gone),
      ).toEqual({ ok: false, reason: 'wrong-session' });
    }
    expect(check({ type: 'send', sessionID: 'ses_a', text: 'x' }).ok).toBe(true);
  });

  it('rule 4, command allowlist: only the commands of the webview buttons run', () => {
    for (const command of [
      COMMANDS.sessionNew,
      COMMANDS.sessionOpen,
      'workbench.action.terminal.new',
      'vscode.open',
      '_workbench.downloadResource',
      'opencode.chat.close ',
    ]) {
      expect(check({ type: 'command', sessionID: 'ses_a', command }), command).toEqual({
        ok: false,
        reason: 'command-not-allowed',
      });
    }
    for (const action of Object.values(WEBVIEW_ACTIONS)) {
      // The actions of one call or one card are no commands without it (the rule below).
      const arg = 'arg' in action ? action.arg : undefined;
      const ok = arg !== 'call' && arg !== 'card' && arg !== 'child' && arg !== 'held';
      const { command } = action;
      expect(check({ type: 'command', sessionID: 'ses_a', command }).ok, command).toBe(ok);
    }
  });

  it('rule 4, review cards (#358): the confirmations go with Accept of one request, a held file with Open diff only', () => {
    const pending = { ...sender, hasRequest: (_s: string, id: string) => id === 'per_1' };
    const command = (extra: Record<string, unknown>) =>
      checkWebviewMessage({ type: 'command', sessionID: 'ses_a', ...extra }, pending);
    const accept = WEBVIEW_ACTIONS.acceptChange.command;
    const openDiff = WEBVIEW_ACTIONS.openHeldDiff.command;
    expect(command({ command: accept, request: 'per_1', overwrite: [0, 2] })).toMatchObject({
      ok: true,
      message: { overwrite: [0, 2] },
    });
    expect(command({ command: accept, request: 'per_1', unlisted: true }).ok).toBe(true);
    // 0, 1 and 1000 indexes; ascending, distinct, below MAX_OVERWRITE_FILES.
    expect(command({ command: accept, request: 'per_1', overwrite: [0] }).ok).toBe(true);
    const most = Array.from({ length: MAX_OVERWRITE_FILES }, (_, index) => index);
    expect(command({ command: accept, request: 'per_1', overwrite: most }).ok).toBe(true);
    for (const overwrite of [
      true,
      [],
      [1, 0],
      [0, 0],
      [-1],
      [1.5],
      ['0'],
      [MAX_OVERWRITE_FILES],
      [...most, MAX_OVERWRITE_FILES],
    ]) {
      expect(
        command({ command: accept, request: 'per_1', overwrite }).ok,
        JSON.stringify(overwrite).slice(0, 40),
      ).toBe(false);
    }
    // The confirmations go with Accept of one named request only.
    expect(command({ command: accept, overwrite: [0] }).ok).toBe(false);
    expect(command({ command: accept, unlisted: true }).ok).toBe(false);
    expect(
      command({ command: accept, request: 'per_1', requests: ['per_1'], unlisted: true }).ok,
    ).toBe(false);
    expect(
      command({ command: WEBVIEW_ACTIONS.allowOnce.command, request: 'per_1', overwrite: [0] }).ok,
    ).toBe(false);
    // A held file: Open diff only, of a request pending in the tree, an index below MAX_HELD_INDEX.
    expect(command({ command: openDiff, held: { request: 'per_1', index: 0 } }).ok).toBe(true);
    expect(
      command({ command: openDiff, held: { request: 'per_1', index: MAX_HELD_INDEX - 1 } }).ok,
    ).toBe(true);
    for (const held of [
      { request: 'per_1', index: MAX_HELD_INDEX },
      { request: 'per_1', index: -1 },
      { request: 'per_1' },
      { index: 0 },
    ]) {
      expect(command({ command: openDiff, held }).ok, JSON.stringify(held)).toBe(false);
    }
    expect(command({ command: openDiff, held: { request: 'per_9', index: 0 } })).toEqual({
      ok: false,
      reason: 'unknown-request',
    });
    expect(
      command({ command: accept, request: 'per_1', held: { request: 'per_1', index: 0 } }).ok,
    ).toBe(false);
    expect(command({ command: openDiff }).ok).toBe(false);
  });

  it('rule 4, command arguments: each action takes exactly its own argument, of the right type and size', () => {
    const command = (extra: Record<string, unknown>) =>
      check({ type: 'command', sessionID: 'ses_a', ...extra });
    expect(command({ command: COMMANDS.chatCopyCode, text: 'const a = 1;' })).toEqual({
      ok: true,
      message: {
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.chatCopyCode,
        text: 'const a = 1;',
      },
    });
    expect(command({ command: COMMANDS.chatToggleBlock, block: 'msg_1/tool/call_1' }).ok).toBe(
      true,
    );
    expect(command({ command: COMMANDS.chatShowAll, block: 'msg_1/tool/call_1' }).ok).toBe(true);
    for (const extra of [
      { command: COMMANDS.retry, text: 'x' },
      { command: COMMANDS.chatJumpToLatest, block: 'b' },
      { command: COMMANDS.chatCopyCode, block: 'b' },
      { command: COMMANDS.chatToggleBlock, text: 'x' },
    ]) {
      expect(command(extra), JSON.stringify(extra)).toEqual({
        ok: false,
        reason: 'argument-not-allowed',
      });
    }
    for (const extra of [
      { command: COMMANDS.chatCopyCode, text: 1 },
      { command: COMMANDS.chatCopyCode, text: 'x'.repeat(MAX_TEXT_LENGTH + 1) },
      { command: COMMANDS.chatToggleBlock, block: { id: 'b' } },
      { command: COMMANDS.chatToggleBlock, block: 'x'.repeat(MAX_BLOCK_LENGTH + 1) },
    ]) {
      expect(command(extra), JSON.stringify(extra).slice(0, 80)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
    // The actions on the rendered history touch no session: they work while it loads.
    const gone = { sessionID: 'ses_gone', exists: () => false };
    for (const action of [
      WEBVIEW_ACTIONS.copyCode,
      WEBVIEW_ACTIONS.toggleBlock,
      WEBVIEW_ACTIONS.showAll,
      WEBVIEW_ACTIONS.jumpToLatest,
    ]) {
      expect(action.needsSession).toBe(false);
      expect(
        checkWebviewMessage(
          { type: 'command', sessionID: 'ses_gone', command: action.command },
          gone,
        ).ok,
      ).toBe(true);
    }
  });

  it('send (SPEC-CHAT-05): a text that is not empty and at most MAX_PROMPT_LENGTH long, for its own session', () => {
    const send = (text: unknown, sessionID = 'ses_a') => check({ type: 'send', sessionID, text });
    expect(send('Fix the build')).toEqual({
      ok: true,
      message: { type: 'send', sessionID: 'ses_a', text: 'Fix the build' },
    });
    expect(send('x'.repeat(MAX_PROMPT_LENGTH)).ok).toBe(true);
    for (const text of ['', ' \n\t', 'x'.repeat(MAX_PROMPT_LENGTH + 1)]) {
      expect(send(text)).toEqual({ ok: false, reason: 'shape' });
    }
    expect(send('hi', 'ses_b')).toEqual({ ok: false, reason: 'wrong-session' });
    expect(
      checkWebviewMessage(
        { type: 'send', sessionID: 'ses_a', text: 'hi' },
        { ...sender, exists: () => false },
      ),
    ).toEqual({ ok: false, reason: 'unknown-session' });
  });

  it('send (SPEC-CHAT-07): the choice for held messages is `send` or `remove` only', () => {
    const send = (held: unknown) => check({ type: 'send', sessionID: 'ses_a', text: 'hi', held });
    expect(send('send')).toEqual({
      ok: true,
      message: { type: 'send', sessionID: 'ses_a', text: 'hi', held: 'send' },
    });
    expect(send('remove')).toMatchObject({ ok: true, message: { held: 'remove' } });
    for (const held of ['steer', '', 1, true, null, { held: 'send' }]) {
      expect(send(held), JSON.stringify(held)).toEqual({ ok: false, reason: 'shape' });
    }
  });

  it('the queue (SPEC-CHAT-05): `{item}` with Edit and Remove only, a message queued in the session', () => {
    const withQueue: SenderContext = {
      ...sender,
      hasQueued: (id: string, item: string) => id === 'ses_a' && item === 'msg_q1',
    };
    const queue = (extra: Record<string, unknown>, context: SenderContext = withQueue) =>
      checkWebviewMessage({ type: 'command', sessionID: 'ses_a', ...extra }, context);
    for (const command of [COMMANDS.queueEdit, COMMANDS.queueRemove]) {
      expect(queue({ command, item: 'msg_q1' })).toEqual({
        ok: true,
        message: { type: 'command', sessionID: 'ses_a', command, item: 'msg_q1' },
      });
      expect(queue({ command })).toMatchObject({ ok: true });
      expect(queue({ command, item: 'msg_q2' })).toEqual({ ok: false, reason: 'unknown-item' });
      expect(queue({ command, item: 'msg_q1' }, sender)).toEqual({
        ok: false,
        reason: 'unknown-item',
      });
      for (const item of [5, '', 'x'.repeat(257), ['msg_q1']]) {
        expect(queue({ command, item }), JSON.stringify(item).slice(0, 20)).toEqual({
          ok: false,
          reason: 'shape',
        });
      }
    }
    for (const command of [
      COMMANDS.queueRemoveAll,
      COMMANDS.queueSendNow,
      COMMANDS.queueSendAll,
      COMMANDS.queueRemoveHeldAndSend,
      COMMANDS.chatRetry,
    ]) {
      expect(queue({ command, item: 'msg_q1' }), command).toEqual({
        ok: false,
        reason: 'argument-not-allowed',
      });
    }
    for (const command of [
      COMMANDS.queueRemoveAll,
      COMMANDS.queueSendNow,
      COMMANDS.queueSendAll,
      COMMANDS.queueRemoveHeldAndSend,
    ]) {
      expect(queue({ command }).ok, command).toBe(true);
    }
  });

  it('retry (SPEC-CHAT-16): the message must be one of the session in the store', () => {
    const withMessages = {
      ...sender,
      hasMessage: (id: string, message: string) => id === 'ses_a' && message === 'msg_1',
    };
    const retry = (extra: Record<string, unknown>, context: SenderContext = withMessages) =>
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_a', command: COMMANDS.chatRetry, ...extra },
        context,
      );
    expect(retry({ message: 'msg_1' })).toEqual({
      ok: true,
      message: {
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.chatRetry,
        message: 'msg_1',
      },
    });
    expect(retry({})).toMatchObject({ ok: true });
    expect(retry({ message: 'msg_2' })).toEqual({ ok: false, reason: 'unknown-message' });
    expect(retry({ message: 'msg_1' }, sender)).toEqual({ ok: false, reason: 'unknown-message' });
    expect(retry({ message: 5 })).toEqual({ ok: false, reason: 'shape' });
    expect(retry({ message: 'x'.repeat(257) })).toEqual({ ok: false, reason: 'shape' });
    expect(
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_a', command: COMMANDS.chatSend, message: 'msg_1' },
        withMessages,
      ),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
  });

  it('permission answers (SPEC-PERM-02, SPEC-SUB-03): a request pending in the tree; feedback and step with a named deny only', () => {
    const withRequests = {
      ...sender,
      hasRequest: (id: string, request: string) => id === 'ses_a' && request === 'per_1',
    };
    const answer = (
      command: string,
      extra: Record<string, unknown>,
      context: SenderContext = withRequests,
    ) => checkWebviewMessage({ type: 'command', sessionID: 'ses_a', command, ...extra }, context);
    expect(
      answer(COMMANDS.pendingDeny, { request: 'per_1', feedback: 'No', step: ['per_1', 'per_2'] }),
    ).toEqual({
      ok: true,
      message: {
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.pendingDeny,
        request: 'per_1',
        feedback: 'No',
        step: ['per_1', 'per_2'],
      },
    });
    expect(answer(COMMANDS.pendingAllowOnce, { request: 'per_1' })).toMatchObject({ ok: true });
    expect(answer(COMMANDS.pendingAllowAndSave, { request: 'per_1' })).toMatchObject({ ok: true });
    // From the Command Palette: no request, the webview answers its focused card.
    expect(answer(COMMANDS.pendingAllowOnce, {})).toMatchObject({ ok: true });
    // No button runs focusNext: the webview never sends it.
    expect(answer(COMMANDS.pendingFocusNext, {})).toEqual({
      ok: false,
      reason: 'command-not-allowed',
    });
    // Not pending in the tree of this chat editor, or no way to tell.
    expect(answer(COMMANDS.pendingAllowOnce, { request: 'per_2' })).toEqual({
      ok: false,
      reason: 'unknown-request',
    });
    expect(answer(COMMANDS.pendingAllowOnce, { request: 'per_1' }, sender)).toEqual({
      ok: false,
      reason: 'unknown-request',
    });
    // Feedback and a step: with a deny of a named request only.
    for (const extra of [
      { request: 'per_1', feedback: 'No' },
      { request: 'per_1', step: ['per_1', 'per_2'] },
    ]) {
      expect(answer(COMMANDS.pendingAllowOnce, extra)).toEqual({
        ok: false,
        reason: 'argument-not-allowed',
      });
    }
    expect(answer(COMMANDS.pendingDeny, { feedback: 'No' })).toEqual({
      ok: false,
      reason: 'argument-not-allowed',
    });
    expect(answer(COMMANDS.chatRetry, { request: 'per_1' })).toEqual({
      ok: false,
      reason: 'argument-not-allowed',
    });
    // Shape: an ID, feedback up to MAX_FEEDBACK_LENGTH, a step of 1 to MAX_STEP request IDs.
    for (const extra of [
      { request: 5 },
      { request: '' },
      { request: 'x'.repeat(257) },
      { request: 'per_1', feedback: 3 },
      { request: 'per_1', feedback: 'x'.repeat(MAX_FEEDBACK_LENGTH + 1) },
      { request: 'per_1', step: 2 },
      { request: 'per_1', step: [] },
      { request: 'per_1', step: ['per_1', 3] },
      { request: 'per_1', step: ['per_1', ''] },
      { request: 'per_1', step: ['x'.repeat(257)] },
      { request: 'per_1', step: Array.from({ length: MAX_STEP + 1 }, () => 'per_1') },
      { request: 'per_1', step: 'per_1' },
    ]) {
      expect(answer(COMMANDS.pendingDeny, extra), JSON.stringify(extra).slice(0, 40)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
    expect(
      answer(COMMANDS.pendingDeny, {
        request: 'per_1',
        feedback: 'x'.repeat(MAX_FEEDBACK_LENGTH),
        step: Array.from({ length: MAX_STEP }, (_, index) => `per_${String(index)}`),
      }),
    ).toMatchObject({ ok: true });
  });

  it('#98: the requests of a card go with Allow once and Save only, 1 to MAX_STEP IDs, at least one of them pending in the tree', () => {
    const withRequests = {
      ...sender,
      hasRequest: (id: string, request: string) =>
        id === 'ses_a' && (request === 'per_1' || request === 'per_2'),
    };
    const answer = (
      command: string,
      extra: Record<string, unknown>,
      context: SenderContext = withRequests,
    ) => checkWebviewMessage({ type: 'command', sessionID: 'ses_a', command, ...extra }, context);
    // 1, n, and some settled meanwhile: the host answers those that still wait.
    for (const requests of [['per_1'], ['per_1', 'per_2'], ['per_gone', 'per_2']]) {
      expect(answer(COMMANDS.pendingAllowOnce, { requests, extra: 1 })).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command: COMMANDS.pendingAllowOnce,
          requests,
        },
      });
      expect(answer(COMMANDS.pendingAllowAndSave, { requests })).toMatchObject({ ok: true });
    }
    // Very large: MAX_STEP IDs.
    const most = Array.from({ length: MAX_STEP }, (_, index) => `per_${String(index + 1)}`);
    expect(answer(COMMANDS.pendingAllowOnce, { requests: most })).toMatchObject({ ok: true });
    // None of them waits, or no way to tell.
    expect(answer(COMMANDS.pendingAllowOnce, { requests: ['per_gone', 'per_x'] })).toEqual({
      ok: false,
      reason: 'unknown-request',
    });
    expect(answer(COMMANDS.pendingAllowOnce, { requests: ['per_1'] }, sender)).toEqual({
      ok: false,
      reason: 'unknown-request',
    });
    // Not with a deny (one request and its confirmed step), not with `request`, not elsewhere.
    for (const [command, extra] of [
      [COMMANDS.pendingDeny, { requests: ['per_1'] }],
      [COMMANDS.pendingDeny, { request: 'per_1', requests: ['per_1'] }],
      [COMMANDS.pendingAllowOnce, { request: 'per_1', requests: ['per_1'] }],
      [COMMANDS.chatRetry, { requests: ['per_1'] }],
    ] as const) {
      expect(answer(command, extra)).toEqual({ ok: false, reason: 'argument-not-allowed' });
    }
    // Shape: 0 IDs, more than MAX_STEP, no list, no IDs.
    for (const requests of [
      [],
      [...most, 'per_0'],
      'per_1',
      ['per_1', 2],
      ['per_1', ''],
      ['x'.repeat(257)],
    ]) {
      expect(answer(COMMANDS.pendingAllowOnce, { requests })).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
  });

  it('#135: the confirmation of what a card does not show goes with "Allow all" and Save of named requests only, as `true`', () => {
    const withRequests = {
      ...sender,
      hasRequest: (id: string, request: string) => id === 'ses_a' && request === 'per_1',
    };
    const answer = (command: string, extra: Record<string, unknown>) =>
      checkWebviewMessage({ type: 'command', sessionID: 'ses_a', command, ...extra }, withRequests);
    for (const command of [COMMANDS.pendingAllowOnce, COMMANDS.pendingAllowAndSave]) {
      expect(answer(command, { requests: ['per_1'], unlisted: true })).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command,
          requests: ['per_1'],
          unlisted: true,
        },
      });
    }
    // Not with one request (`request`), not with Allow for this session or Deny.
    for (const [command, extra] of [
      [COMMANDS.pendingAllowOnce, { request: 'per_1', unlisted: true }],
      [COMMANDS.pendingAllowAndSave, { request: 'per_1', unlisted: true }],
      [COMMANDS.pendingAllowForSession, { requests: ['per_1'], unlisted: true }],
      [COMMANDS.pendingDeny, { request: 'per_1', unlisted: true }],
    ] as const) {
      expect(answer(command, extra)).toEqual({ ok: false, reason: 'argument-not-allowed' });
    }
    // Shape: only `true`.
    for (const unlisted of [false, 'true', 1, null, {}]) {
      expect(answer(COMMANDS.pendingAllowOnce, { requests: ['per_1'], unlisted })).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
  });

  it('form answers (SPEC-PERM-05, SPEC-SUB-03): a form pending in the tree; an answer with Submit, a reason with Dismiss only', () => {
    const withForms = {
      ...sender,
      hasForm: (id: string, form: string) => id === 'ses_a' && form === 'frm_1',
    };
    const answer = (
      command: string,
      extra: Record<string, unknown>,
      context: SenderContext = withForms,
    ) => checkWebviewMessage({ type: 'command', sessionID: 'ses_a', command, ...extra }, context);
    expect(
      answer(COMMANDS.pendingSubmitForm, { form: 'frm_1', answer: { q0: 'B', n: 2, b: true } }),
    ).toEqual({
      ok: true,
      message: {
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.pendingSubmitForm,
        form: 'frm_1',
        answer: { q0: 'B', n: 2, b: true },
      },
    });
    expect(answer(COMMANDS.pendingDismissForm, { form: 'frm_1', reason: 'Later' })).toMatchObject({
      ok: true,
    });
    expect(answer(COMMANDS.pendingDismissForm, { form: 'frm_1' })).toMatchObject({ ok: true });
    // From the Command Palette: no form, the webview answers its focused card.
    expect(answer(COMMANDS.pendingSubmitForm, {})).toMatchObject({ ok: true });
    expect(answer(COMMANDS.pendingDismissForm, {})).toMatchObject({ ok: true });
    for (const extra of [
      // Submit: form and answer together, never a reason.
      [COMMANDS.pendingSubmitForm, { form: 'frm_1' }],
      [COMMANDS.pendingSubmitForm, { answer: {} }],
      [COMMANDS.pendingSubmitForm, { form: 'frm_1', answer: {}, reason: 'x' }],
      // Dismiss: no answer; a reason only with a form.
      [COMMANDS.pendingDismissForm, { form: 'frm_1', answer: {} }],
      [COMMANDS.pendingDismissForm, { reason: 'x' }],
      // Other actions take no form.
      [COMMANDS.pendingDeny, { request: 'per_1', form: 'frm_1' }],
      [COMMANDS.chatCancel, { form: 'frm_1' }],
    ] as const) {
      expect(answer(extra[0], extra[1]), JSON.stringify(extra)).toEqual({
        ok: false,
        reason: 'argument-not-allowed',
      });
    }
    // Not pending in the tree of this chat editor, or no way to tell.
    expect(answer(COMMANDS.pendingSubmitForm, { form: 'frm_2', answer: {} })).toEqual({
      ok: false,
      reason: 'unknown-request',
    });
    expect(answer(COMMANDS.pendingDismissForm, { form: 'frm_1' }, sender)).toEqual({
      ok: false,
      reason: 'unknown-request',
    });
    // The shape of an answer and a reason.
    for (const extra of [
      { form: 'frm_1', answer: [] },
      { form: 'frm_1', answer: 'B' },
      { form: 'frm_1', answer: { q0: null } },
      { form: 'frm_1', answer: { q0: { a: 1 } } },
      { form: 'frm_1', answer: { q0: [1] } },
      { form: 'frm_1', answer: { q0: Number.NaN } },
      { form: 'frm_1', answer: { q0: Infinity } },
      { form: 'frm_1', answer: { '': 'x' } },
      { form: 'frm_1', answer: { q0: 'y'.repeat(MAX_ANSWER_LENGTH + 1) } },
      { form: 'frm_1', answer: { a: 'y'.repeat(MAX_ANSWER_LENGTH), b: ['y'] } },
      {
        form: 'frm_1',
        answer: Object.fromEntries(
          Array.from({ length: MAX_FORM_FIELDS + 1 }, (_, i) => [`k${String(i)}`, 'x']),
        ),
      },
      { form: 'frm_1', answer: { m: Array.from({ length: MAX_FORM_OPTIONS + 2 }, () => 'x') } },
      { form: 1, answer: {} },
    ]) {
      expect(answer(COMMANDS.pendingSubmitForm, extra), JSON.stringify(extra).slice(0, 80)).toEqual(
        { ok: false, reason: 'shape' },
      );
    }
    expect(
      answer(COMMANDS.pendingDismissForm, {
        form: 'frm_1',
        reason: 'r'.repeat(MAX_FEEDBACK_LENGTH + 1),
      }),
    ).toEqual({ ok: false, reason: 'shape' });
    // 0, 1 and n fields, 1001 strings, 100 fields; a key `__proto__` sets no prototype.
    expect(answer(COMMANDS.pendingSubmitForm, { form: 'frm_1', answer: {} })).toMatchObject({
      ok: true,
    });
    const many = Object.fromEntries(
      Array.from({ length: MAX_FORM_FIELDS }, (_, i) => [`k${String(i)}`, 'x']),
    );
    expect(answer(COMMANDS.pendingSubmitForm, { form: 'frm_1', answer: many })).toMatchObject({
      ok: true,
    });
    const options = Array.from({ length: MAX_FORM_OPTIONS + 1 }, () => 'x');
    expect(
      answer(COMMANDS.pendingSubmitForm, { form: 'frm_1', answer: { m: options } }),
    ).toMatchObject({ ok: true });
    const proto = answer(COMMANDS.pendingSubmitForm, {
      form: 'frm_1',
      answer: JSON.parse('{"__proto__": "x"}') as unknown,
    });
    expect(proto.ok).toBe(true);
    if (proto.ok && proto.message.type === 'command') {
      expect(Object.getPrototypeOf(proto.message.answer)).toBe(Object.prototype);
      expect(Object.keys(proto.message.answer ?? {})).toEqual(['__proto__']);
    }
  });

  it("the link on a subagent's card (SPEC-SUB-03, #304): a card pending in the tree, as a request or a form, and no session or child ID", () => {
    const tree = {
      ...sender,
      hasRequest: (id: string, request: string) => id === 'ses_a' && request === 'per_1',
      hasForm: (id: string, form: string) => id === 'ses_a' && form === 'frm_1',
    };
    const open = (extra: Record<string, unknown>, context: SenderContext = tree) =>
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_a', command: COMMANDS.pendingOpenRequester, ...extra },
        context,
      );
    expect(WEBVIEW_ACTIONS.openRequester.needsSession).toBe(true);
    expect(WEBVIEW_ACTIONS.openRequester.arg).toBe('card');
    expect(open({ card: 'per_1' })).toEqual({
      ok: true,
      message: {
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.pendingOpenRequester,
        card: 'per_1',
      },
    });
    expect(open({ card: 'frm_1' })).toMatchObject({ ok: true });
    // The link without a card is no command either.
    expect(open({})).toEqual({ ok: false, reason: 'argument-not-allowed' });
    // Another tree's card, an unknown one, a session ID, and no way to tell.
    for (const card of ['per_b', 'frm_9', 'ses_b', 'ses_a']) {
      expect(open({ card }), card).toEqual({ ok: false, reason: 'unknown-request' });
    }
    expect(open({ card: 'per_1' }, sender)).toEqual({ ok: false, reason: 'unknown-request' });
    // Nothing else goes with it: no child, no session of its own, no other action's argument.
    for (const extra of [
      { card: 'per_1', request: 'per_1' },
      { card: 'per_1', form: 'frm_1' },
      { card: 'per_1', text: 'x' },
      { card: 'per_1', path: 'a.ts' },
    ]) {
      expect(open(extra), JSON.stringify(extra)).toEqual({
        ok: false,
        reason: 'argument-not-allowed',
      });
    }
    const parsed = parseWebviewMessage({
      type: 'command',
      sessionID: 'ses_a',
      command: COMMANDS.pendingOpenRequester,
      card: 'per_1',
      childID: 'ses_b',
    });
    expect(parsed).toEqual({
      type: 'command',
      sessionID: 'ses_a',
      command: COMMANDS.pendingOpenRequester,
      card: 'per_1',
    });
    // A card that is no ID, and another action with a card.
    for (const card of [1, '', {}, ['per_1'], 'x'.repeat(1000)]) {
      expect(open({ card }), JSON.stringify(card).slice(0, 20)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
    expect(
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_a', command: COMMANDS.pendingDeny, card: 'per_1' },
        tree,
      ),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    expect(
      checkWebviewMessage(
        {
          type: 'command',
          sessionID: 'ses_b',
          command: COMMANDS.pendingOpenRequester,
          card: 'per_1',
        },
        tree,
      ),
    ).toEqual({ ok: false, reason: 'wrong-session' });
  });

  it("the Open of a subagent block (SPEC-SUB-02, issue 300): a call of this session's own history, by its message and part, and no session or child ID", () => {
    const own = {
      ...sender,
      hasSubagentCall: (id: string, message: string, part: string) =>
        id === 'ses_a' && message === 'msg_1' && part === 'call_1',
    };
    const open = (extra: Record<string, unknown>, context: SenderContext = own) =>
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_a', command: COMMANDS.subagentOpenCall, ...extra },
        context,
      );
    expect(WEBVIEW_ACTIONS.openSubagentCall.needsSession).toBe(true);
    expect(WEBVIEW_ACTIONS.openSubagentCall.arg).toBe('call');
    const call = { message: 'msg_1', part: 'call_1' };
    expect(open({ call })).toEqual({
      ok: true,
      message: {
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.subagentOpenCall,
        call,
      },
    });
    // Open without a call is no command: there is nothing to open.
    expect(open({})).toEqual({ ok: false, reason: 'argument-not-allowed' });
    // A call the history does not have, and a sender that cannot tell.
    expect(open({ call: { message: 'msg_1', part: 'call_2' } })).toEqual({
      ok: false,
      reason: 'unknown-message',
    });
    expect(open({ call: { message: 'msg_2', part: 'call_1' } })).toEqual({
      ok: false,
      reason: 'unknown-message',
    });
    expect(open({ call }, sender)).toEqual({ ok: false, reason: 'unknown-message' });
    // The call is two IDs and nothing else: a child ID in it is dropped, none goes beside it.
    const parsed = parseWebviewMessage({
      type: 'command',
      sessionID: 'ses_a',
      command: COMMANDS.subagentOpenCall,
      call: { ...call, childID: 'ses_b', sessionID: 'ses_b' },
    });
    expect(parsed).toEqual({
      type: 'command',
      sessionID: 'ses_a',
      command: COMMANDS.subagentOpenCall,
      call,
    });
    for (const extra of [
      { call, card: 'per_1' },
      { call, request: 'per_1' },
      { call, block: 'msg_1/x' },
      { call, text: 'x' },
    ]) {
      expect(open(extra), JSON.stringify(extra)).toEqual({
        ok: false,
        reason: 'argument-not-allowed',
      });
    }
    // A call that is no pair of IDs.
    for (const bad of [
      'msg_1',
      [],
      {},
      { message: 'msg_1' },
      { part: 'call_1' },
      { message: 1, part: 'call_1' },
      { message: '', part: 'call_1' },
      { message: 'x'.repeat(1000), part: 'call_1' },
    ]) {
      expect(open({ call: bad }), JSON.stringify(bad).slice(0, 30)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
    // Another action with a call, and another session's editor.
    expect(
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_a', command: COMMANDS.pendingDeny, call },
        own,
      ),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    expect(
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_b', command: COMMANDS.subagentOpenCall, call },
        own,
      ),
    ).toEqual({ ok: false, reason: 'wrong-session' });
  });

  it("a row of the running subagents' list (SPEC-SUB-04, issue 301): the child's session ID only, a descendant of this chat's session in the host's store", () => {
    const below = new Set(['ses_kid', 'ses_grandkid']);
    const own = {
      ...sender,
      hasDescendant: (id: string, child: string) => id === 'ses_a' && below.has(child),
    };
    const open = (extra: Record<string, unknown>, context: SenderContext = own) =>
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_a', command: COMMANDS.subagentOpenChild, ...extra },
        context,
      );
    expect(WEBVIEW_ACTIONS.openAgent.needsSession).toBe(true);
    expect(WEBVIEW_ACTIONS.openAgent.arg).toBe('child');
    // A child and a grandchild: any depth below the chat's session.
    for (const child of below) {
      expect(open({ child })).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command: COMMANDS.subagentOpenChild,
          child,
        },
      });
    }
    // Forged, unknown and foreign IDs open nothing: the chat's own session, a main session of
    // another tree, one the store never saw, and a sender that cannot tell.
    for (const child of ['ses_a', 'ses_b', 'ses_other', 'ses_unknown']) {
      expect(open({ child }), child).toEqual({ ok: false, reason: 'unknown-session' });
    }
    expect(open({ child: 'ses_kid' }, sender)).toEqual({ ok: false, reason: 'unknown-session' });
    // Without a child there is nothing to open; no other argument goes with it.
    expect(open({})).toEqual({ ok: false, reason: 'argument-not-allowed' });
    const call = { message: 'msg_1', part: 'call_1' };
    for (const extra of [
      { child: 'ses_kid', card: 'per_1' },
      { child: 'ses_kid', call },
      { child: 'ses_kid', block: 'msg_1/x' },
      { child: 'ses_kid', text: 'x' },
    ]) {
      expect(open(extra), JSON.stringify(extra)).toEqual({
        ok: false,
        reason: 'argument-not-allowed',
      });
    }
    // A child that is no session ID.
    for (const bad of [
      1,
      null,
      [],
      {},
      '',
      'ses_kid/../x',
      'ses kid',
      'x'.repeat(1000),
      '<img src=x>',
    ]) {
      expect(open({ child: bad }), JSON.stringify(bad).slice(0, 30)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
    // Another action with a child, and another session's editor.
    expect(
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_a', command: COMMANDS.pendingDeny, child: 'ses_kid' },
        own,
      ),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    expect(
      checkWebviewMessage(
        {
          type: 'command',
          sessionID: 'ses_b',
          command: COMMANDS.subagentOpenChild,
          child: 'ses_kid',
        },
        own,
      ),
    ).toEqual({ ok: false, reason: 'wrong-session' });
    // "and N more" is the Status Bar's Quick Pick: no child with it.
    expect(
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_a', command: COMMANDS.sessionQuickPick },
        own,
      ).ok,
    ).toBe(true);
    expect(
      checkWebviewMessage(
        {
          type: 'command',
          sessionID: 'ses_a',
          command: COMMANDS.sessionQuickPick,
          child: 'ses_kid',
        },
        own,
      ),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
  });

  it('SPEC-SES-02: the `...` button of the header is a command of its session and takes no argument', () => {
    const command = (extra: object = {}) =>
      check({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.sessionActions,
        ...extra,
      });
    expect(WEBVIEW_ACTIONS.sessionActions.needsSession).toBe(true);
    expect(command()).toMatchObject({ ok: true });
    for (const extra of [{ text: 'x' }, { block: 'b' }, { mode: 'unattended' }, { request: 'r' }]) {
      expect(command(extra), JSON.stringify(extra)).toEqual({
        ok: false,
        reason: 'argument-not-allowed',
      });
    }
    // Its own session only, one the store has.
    expect(
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_gone', command: COMMANDS.sessionActions },
        { sessionID: 'ses_gone', exists: () => false },
      ),
    ).toEqual({ ok: false, reason: 'unknown-session' });
    expect(
      check({ type: 'command', sessionID: 'ses_b', command: COMMANDS.sessionActions }),
    ).toEqual({ ok: false, reason: 'wrong-session' });
    // Rename, Delete and Compact are no webview actions: only the menu runs them.
    for (const id of [COMMANDS.sessionRename, COMMANDS.sessionDelete, COMMANDS.sessionCompact]) {
      expect(check({ type: 'command', sessionID: 'ses_a', command: id })).toEqual({
        ok: false,
        reason: 'command-not-allowed',
      });
    }
  });

  it('approval mode (SPEC-PERM-04): `asConfigured` or `unattended`, with the picker only, for its own known session', () => {
    const mode = (value: unknown, command: string = COMMANDS.sessionSetApprovalMode) =>
      check({ type: 'command', sessionID: 'ses_a', command, mode: value, extra: 1 });
    for (const value of ['asConfigured', 'unattended'] as const) {
      expect(mode(value)).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command: COMMANDS.sessionSetApprovalMode,
          mode: value,
        },
      });
    }
    // Without a mode the host asks with a Quick Pick.
    expect(
      check({ type: 'command', sessionID: 'ses_a', command: COMMANDS.sessionSetApprovalMode }),
    ).toMatchObject({ ok: true });
    // Any other value, of any type or size, is no mode.
    for (const value of [
      'Unattended',
      'always',
      '',
      'x'.repeat(10_000),
      true,
      1,
      null,
      {},
      ['unattended'],
    ]) {
      expect(mode(value), JSON.stringify(value)).toEqual({ ok: false, reason: 'shape' });
    }
    // Not with another command, not with another argument, not for another or an unknown session.
    expect(mode('unattended', COMMANDS.pendingAllowOnce)).toEqual({
      ok: false,
      reason: 'argument-not-allowed',
    });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.sessionSetApprovalMode,
        mode: 'unattended',
        request: 'per_1',
      }),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_b',
        command: COMMANDS.sessionSetApprovalMode,
        mode: 'unattended',
      }),
    ).toEqual({ ok: false, reason: 'wrong-session' });
    expect(
      checkWebviewMessage(
        {
          type: 'command',
          sessionID: 'ses_z',
          command: COMMANDS.sessionSetApprovalMode,
          mode: 'unattended',
        },
        { sessionID: 'ses_z', exists: () => false },
      ),
    ).toEqual({ ok: false, reason: 'unknown-session' });
  });

  it('review mode (SPEC-CHG-11): `perChange`, `perTask` or `none`, with the review picker only, for its own known session', () => {
    const reviewMode = (value: unknown, command: string = COMMANDS.sessionSetReviewMode) =>
      check({ type: 'command', sessionID: 'ses_a', command, reviewMode: value, extra: 1 });
    for (const value of ['perChange', 'perTask', 'none'] as const) {
      expect(reviewMode(value)).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command: COMMANDS.sessionSetReviewMode,
          reviewMode: value,
        },
      });
    }
    // Without a mode the host asks with a Quick Pick.
    expect(
      check({ type: 'command', sessionID: 'ses_a', command: COMMANDS.sessionSetReviewMode }),
    ).toMatchObject({ ok: true });
    // Any other value, of any type or size, is no review mode: also another case, and the
    // approval modes.
    for (const value of [
      'PerChange',
      'PerTask',
      'None',
      'unattended',
      '',
      'x'.repeat(10_000),
      true,
      1,
      null,
      {},
      ['none'],
    ]) {
      expect(reviewMode(value), JSON.stringify(value)).toEqual({ ok: false, reason: 'shape' });
    }
    // Not with another command, not with the approval mode's argument, not for another session.
    expect(reviewMode('none', COMMANDS.sessionSetApprovalMode)).toEqual({
      ok: false,
      reason: 'argument-not-allowed',
    });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.sessionSetReviewMode,
        mode: 'unattended',
      }),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.sessionSetApprovalMode,
        reviewMode: 'none',
      }),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.sessionSetReviewMode,
        reviewMode: 'none',
        request: 'per_1',
      }),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_b',
        command: COMMANDS.sessionSetReviewMode,
        reviewMode: 'none',
      }),
    ).toEqual({ ok: false, reason: 'wrong-session' });
  });

  it('agent (SPEC-CFG-07): a name of 1 to 256 characters, with the agent picker only', () => {
    const agent = (value: unknown, command: string = COMMANDS.sessionSelectAgent) =>
      check({ type: 'command', sessionID: 'ses_a', command, agent: value, extra: 1 });
    for (const value of ['plan', 'x', 'x'.repeat(MAX_AGENT_NAME_LENGTH), '$(zap) [a](b)']) {
      expect(agent(value), value).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command: COMMANDS.sessionSelectAgent,
          agent: value,
        },
      });
    }
    // Without an agent the host opens the list.
    expect(
      check({ type: 'command', sessionID: 'ses_a', command: COMMANDS.sessionSelectAgent }),
    ).toMatchObject({ ok: true });
    // Any other value, of any type or size, is no agent.
    for (const value of [
      '',
      'x'.repeat(MAX_AGENT_NAME_LENGTH + 1),
      'x'.repeat(10_000),
      true,
      1,
      null,
      {},
      ['plan'],
    ]) {
      expect(agent(value), JSON.stringify(value)).toEqual({ ok: false, reason: 'shape' });
    }
    // Not with another command, another argument, nor for another session.
    expect(agent('plan', COMMANDS.pendingAllowOnce)).toEqual({
      ok: false,
      reason: 'argument-not-allowed',
    });
    expect(agent('plan', COMMANDS.sessionSelectModel)).toEqual({
      ok: false,
      reason: 'argument-not-allowed',
    });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.sessionSelectAgent,
        agent: 'plan',
        mode: 'unattended',
      }),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_b',
        command: COMMANDS.sessionSelectAgent,
        agent: 'plan',
      }),
    ).toEqual({ ok: false, reason: 'wrong-session' });
  });

  it('model (SPEC-CFG-07, #204): a provider ID and a model ID of 1 to 256 characters, with the model picker only', () => {
    const model = (value: unknown, command: string = COMMANDS.sessionSelectModel) =>
      check({ type: 'command', sessionID: 'ses_a', command, model: value, extra: 1 });
    const max = 'x'.repeat(MAX_MODEL_ID_LENGTH);
    for (const value of [
      { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
      { providerID: 'p', id: 'm' },
      { providerID: max, id: max },
      // Only the two IDs go on: a name or a price of the webview is not passed.
      { providerID: 'openrouter', id: 'claude-sonnet-5-5', name: 'X', cost: 0 },
    ]) {
      expect(model(value), JSON.stringify(value).slice(0, 60)).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command: COMMANDS.sessionSelectModel,
          model: { providerID: value.providerID, id: value.id },
        },
      });
    }
    // Without a model the host shows its Quick Pick.
    expect(
      check({ type: 'command', sessionID: 'ses_a', command: COMMANDS.sessionSelectModel }),
    ).toMatchObject({ ok: true });
    // Any other value, of any type or size, is no model.
    const over = 'x'.repeat(MAX_MODEL_ID_LENGTH + 1);
    for (const value of [
      { providerID: '', id: 'm' },
      { providerID: 'p', id: '' },
      { providerID: over, id: 'm' },
      { providerID: 'p', id: over },
      { providerID: 'p', id: 'x'.repeat(100_000) },
      { id: 'm' },
      { providerID: 'p' },
      { providerID: 1, id: 'm' },
      { providerID: 'p', id: null },
      'anthropic/claude-sonnet-5-5',
      ['anthropic', 'claude-sonnet-5-5'],
      true,
      1,
      null,
      {},
    ]) {
      expect(model(value), JSON.stringify(value).slice(0, 60)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
    // Not with another command, another argument, nor for another session or one not in the store.
    const ok = { providerID: 'p', id: 'm' };
    for (const command of [
      COMMANDS.sessionSelectAgent,
      COMMANDS.pendingAllowOnce,
      WEBVIEW_ACTIONS.retry.command,
    ]) {
      expect(model(ok, command), command).toEqual({ ok: false, reason: 'argument-not-allowed' });
    }
    expect(
      check({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.sessionSelectModel,
        model: ok,
        mode: 'unattended',
      }),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_b',
        command: COMMANDS.sessionSelectModel,
        model: ok,
      }),
    ).toEqual({ ok: false, reason: 'wrong-session' });
    expect(
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_z', command: COMMANDS.sessionSelectModel, model: ok },
        { sessionID: 'ses_z', exists: () => false },
      ),
    ).toEqual({ ok: false, reason: 'unknown-session' });
  });

  it('modelsQuery (SPEC-CFG-07, #204): its own session, in the store, a number from 0', () => {
    const query = (extra: Record<string, unknown> = {}) =>
      check({ type: 'modelsQuery', sessionID: 'ses_a', seq: 0, ...extra });
    for (const seq of [0, 1, Number.MAX_SAFE_INTEGER]) {
      expect(query({ seq, extra: 1, models: [] }), String(seq)).toEqual({
        ok: true,
        message: { type: 'modelsQuery', sessionID: 'ses_a', seq },
      });
    }
    for (const seq of [-1, 1.5, '1', Number.MAX_SAFE_INTEGER + 2, Number.NaN, null, undefined]) {
      expect(query({ seq }), String(seq)).toEqual({ ok: false, reason: 'shape' });
    }
    for (const sessionID of [undefined, '', 'x'.repeat(257), 'ses_a/../x', 1]) {
      expect(query({ sessionID }), String(sessionID)).toEqual({ ok: false, reason: 'shape' });
    }
    expect(query({ sessionID: 'ses_b' })).toEqual({ ok: false, reason: 'wrong-session' });
    expect(
      checkWebviewMessage(
        { type: 'modelsQuery', sessionID: 'ses_z', seq: 0 },
        { sessionID: 'ses_z', exists: () => false },
      ),
    ).toEqual({ ok: false, reason: 'unknown-session' });
  });

  it('modelsQuery filter (SPEC-CFG-07, #218): none opens the list; a string of at most 200 characters, also empty; any other drops the query', () => {
    const query = (filter: unknown) =>
      check({ type: 'modelsQuery', sessionID: 'ses_a', seq: 3, filter });
    // No filter: the query that opens the list; the message has no `filter` key at all.
    const opening = check({ type: 'modelsQuery', sessionID: 'ses_a', seq: 3 });
    expect(opening).toEqual({
      ok: true,
      message: { type: 'modelsQuery', sessionID: 'ses_a', seq: 3 },
    });
    expect(opening.ok && 'filter' in opening.message).toBe(false);
    // 0, 1, many and the limit: all pass, whole.
    for (const filter of ['', 'a', 'claude sonnet', '€'.repeat(200), ' '.repeat(200)]) {
      expect(query(filter), String(filter.length)).toEqual({
        ok: true,
        message: { type: 'modelsQuery', sessionID: 'ses_a', seq: 3, filter },
      });
    }
    // One more is dropped, never cut; so is anything that is no string.
    for (const filter of ['x'.repeat(201), 'x'.repeat(10_000), 7, null, true, ['a'], { a: 1 }]) {
      expect(query(filter), JSON.stringify(filter).slice(0, 20)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
  });

  it("changesQuery (SPEC-CHG-02 per session, #254): its own session, in the store, the groups' turns as IDs and their pages in range", () => {
    const query = (extra: Record<string, unknown> = {}) =>
      check({ type: 'changesQuery', sessionID: 'ses_a', seq: 0, open: true, groups: [], ...extra });
    const group = (extra: Record<string, unknown> = {}) => ({
      turn: 'msg_1',
      open: true,
      page: 0,
      ...extra,
    });
    // 0, 1, n and the most groups; extra fields are left out.
    for (const count of [0, 1, 30, MAX_QUERY_GROUPS]) {
      const groups = Array.from({ length: count }, (_, index) =>
        group({ turn: `msg_${String(index)}`, extra: 1 }),
      );
      const result = query({ groups, extra: 1 });
      expect(result.ok, String(count)).toBe(true);
      expect(result.ok && result.message).toEqual({
        type: 'changesQuery',
        sessionID: 'ses_a',
        seq: 0,
        open: true,
        groups: groups.map(({ turn, open, page }) => ({ turn, open, page })),
      });
    }
    expect(query({ open: false })).toMatchObject({ ok: true });
    expect(query({ groups: [group({ page: MAX_GROUP_PAGE, open: false })] })).toMatchObject({
      ok: true,
    });
    const shape = { ok: false, reason: 'shape' };
    expect(query({ groups: Array.from({ length: MAX_QUERY_GROUPS + 1 }, () => group()) })).toEqual(
      shape,
    );
    for (const open of [undefined, 'true', 1, null]) {
      expect(query({ open }), String(open)).toEqual(shape);
      expect(query({ groups: [group({ open })] }), String(open)).toEqual(shape);
    }
    for (const groups of [undefined, null, {}, 'msg_1', [null], ['msg_1']]) {
      expect(query({ groups }), JSON.stringify(groups)).toEqual(shape);
    }
    // A turn is only looked up among the history's turns: any ID, but no other value.
    for (const turn of [undefined, '', 'x'.repeat(257), 1, null]) {
      expect(query({ groups: [group({ turn })] }), String(turn)).toEqual(shape);
    }
    for (const page of [-1, 1.5, '1', MAX_GROUP_PAGE + 1, Number.NaN, Infinity, null]) {
      expect(query({ groups: [group({ page })] }), String(page)).toEqual(shape);
    }
    for (const seq of [-1, 1.5, '1', null]) {
      expect(query({ seq }), String(seq)).toEqual(shape);
    }
    // "Show all" (review 1): `all` only when true; false and absent are the same.
    const all = query({ groups: [group({ all: true }), group({ all: false }), group()] });
    expect(all.ok && all.message.type === 'changesQuery' && all.message.groups).toEqual([
      { turn: 'msg_1', open: true, page: 0, all: true },
      { turn: 'msg_1', open: true, page: 0 },
      { turn: 'msg_1', open: true, page: 0 },
    ]);
    for (const bad of ['true', 1, null]) {
      expect(query({ groups: [group({ all: bad })] }), String(bad)).toEqual(shape);
    }
    expect(query({ sessionID: 'ses_b' })).toEqual({ ok: false, reason: 'wrong-session' });
    expect(
      checkWebviewMessage(
        { type: 'changesQuery', sessionID: 'ses_z', seq: 0, open: true, groups: [] },
        { sessionID: 'ses_z', exists: () => false },
      ),
    ).toEqual({ ok: false, reason: 'unknown-session' });
  });

  it('inputFocus: a boolean only', () => {
    expect(check({ type: 'inputFocus', focused: true, extra: 1 })).toEqual({
      ok: true,
      message: { type: 'inputFocus', focused: true },
    });
    expect(check({ type: 'inputFocus', focused: 'true' })).toEqual({ ok: false, reason: 'shape' });
  });

  it('pageFocus (issue 202): a boolean only', () => {
    expect(check({ type: 'pageFocus', focused: false, extra: 1 })).toEqual({
      ok: true,
      message: { type: 'pageFocus', focused: false },
    });
    expect(check({ type: 'pageFocus' })).toEqual({ ok: false, reason: 'shape' });
  });

  it('loadOlder (SPEC-API-10): own session, known to the store', () => {
    expect(check({ type: 'loadOlder', sessionID: 'ses_a', cursor: 'x' })).toEqual({
      ok: true,
      message: { type: 'loadOlder', sessionID: 'ses_a' },
    });
    expect(check({ type: 'loadOlder', sessionID: 'ses_b' })).toEqual({
      ok: false,
      reason: 'wrong-session',
    });
    expect(check({ type: 'loadOlder' })).toEqual({ ok: false, reason: 'shape' });
    expect(
      checkWebviewMessage(
        { type: 'loadOlder', sessionID: 'ses_gone' },
        { sessionID: 'ses_gone', exists: () => false },
      ),
    ).toEqual({ ok: false, reason: 'unknown-session' });
  });

  it('rule 5, links (SPEC-CHAT-11): only http and https open, other schemes stay inert', () => {
    for (const url of [
      'command:opencode.auth.login',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'vscode://settings',
      'data:text/html,<script>1</script>',
      'mailto:a@b.test',
      '/relative',
      'not a url',
      '',
    ]) {
      expect(check({ type: 'openLink', url }), url).toEqual({
        ok: false,
        reason: 'scheme-not-allowed',
      });
    }
    expect(check({ type: 'openLink', url: 'https://opencode.ai/docs' }).ok).toBe(true);
    expect(check({ type: 'openLink', url: 'HTTP://Example.test' }).ok).toBe(true);
    expect(externalUrl('HTTP://Example.test')).toBe('http://example.test/');
  });

  it('file links (SPEC-CHAT-12): 1 to 500 candidates of at most 4096 characters, for a message of its own session', () => {
    const withMessage: SenderContext = {
      ...sender,
      hasMessage: (id, messageID) => id === 'ses_a' && messageID === 'msg_1',
    };
    const paths = (raw: unknown) => checkWebviewMessage(raw, withMessage);
    const ask = (list: unknown, extra: Record<string, unknown> = {}) => ({
      type: 'resolvePaths',
      sessionID: 'ses_a',
      messageID: 'msg_1',
      paths: list,
      ...extra,
    });
    const one = ['src/a.ts:3'];
    expect(paths(ask(one))).toEqual({
      ok: true,
      message: { type: 'resolvePaths', sessionID: 'ses_a', messageID: 'msg_1', paths: one },
    });
    // Only the known fields go on.
    expect(paths(ask(one, { extra: 1 }))).toEqual(paths(ask(one)));
    const most = Array.from({ length: MAX_PATH_CANDIDATES }, (_, i) => `f${String(i)}.ts`);
    expect(paths(ask(most)).ok).toBe(true);
    expect(paths(ask(['x'.repeat(MAX_PATH_LENGTH)])).ok).toBe(true);
    for (const list of [
      [],
      [...most, 'one.ts'],
      Array.from({ length: 5000 }, () => 'a.ts'),
      ['x'.repeat(MAX_PATH_LENGTH + 1)],
      [''],
      [1],
      'a.ts',
      undefined,
    ]) {
      expect(paths(ask(list)), String(JSON.stringify(list)).slice(0, 40)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
    expect(paths({ ...ask(one), messageID: '' })).toEqual({ ok: false, reason: 'shape' });
    expect(paths({ ...ask(one), sessionID: 'ses_b' })).toEqual({
      ok: false,
      reason: 'wrong-session',
    });
    expect(paths({ ...ask(one), messageID: 'msg_2' })).toEqual({
      ok: false,
      reason: 'unknown-message',
    });
    // Without the store's word a message is unknown.
    expect(check(ask(one))).toEqual({ ok: false, reason: 'unknown-message' });

    // The path to open goes with `opencode.chat.openFile` only, at most 4096 characters.
    const open = (path: unknown, command: string = COMMANDS.chatOpenFile) =>
      check({ type: 'command', sessionID: 'ses_a', command, path });
    expect(open('src/a.ts:3')).toEqual({
      ok: true,
      message: {
        type: 'command',
        command: COMMANDS.chatOpenFile,
        sessionID: 'ses_a',
        path: 'src/a.ts:3',
      },
    });
    // Whether it is a file is the host's question, not one of the shape.
    expect(open('../../etc/passwd').ok).toBe(true);
    expect(open('x'.repeat(MAX_PATH_LENGTH + 1))).toEqual({ ok: false, reason: 'shape' });
    expect(open('')).toEqual({ ok: false, reason: 'shape' });
    expect(open(['a.ts'])).toEqual({ ok: false, reason: 'shape' });
    expect(open('a.ts', COMMANDS.chatCopyCode)).toEqual({
      ok: false,
      reason: 'argument-not-allowed',
    });
    expect(
      check({ type: 'command', sessionID: 'ses_a', command: COMMANDS.chatOpenFile, text: 'a.ts' }),
    ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    // Another chat editor's session: dropped. Its own session need not be in the store.
    expect(
      check({ type: 'command', sessionID: 'ses_b', command: COMMANDS.chatOpenFile, path: 'a.ts' }),
    ).toEqual({ ok: false, reason: 'wrong-session' });
    expect(
      checkWebviewMessage(
        { type: 'command', sessionID: 'ses_z', command: COMMANDS.chatOpenFile, path: 'a.ts' },
        { sessionID: 'ses_z', exists: () => false },
      ).ok,
    ).toBe(true);
    expect(
      check({ type: 'command', sessionID: 'ses_z', command: COMMANDS.chatOpenFile, path: 'a.ts' }),
    ).toEqual({ ok: false, reason: 'wrong-session' });
  });

  it('accepts ready, copy and a saved state of its own session', () => {
    expect(check({ type: 'ready' })).toEqual({ ok: true, message: { type: 'ready' } });
    expect(check({ type: 'copy', text: 'code' })).toEqual({
      ok: true,
      message: { type: 'copy', text: 'code' },
    });
    const anchored = { ...state, scrollAnchor: { messageID: 'msg_1', offset: 12 } };
    expect(check({ type: 'stateSaved', state: anchored })).toEqual({
      ok: true,
      message: { type: 'stateSaved', state: anchored },
    });
  });
});

describe('parseSavedState (SPEC-CHAT-01)', () => {
  it('reads the saved state {protocol, sessionID, draft, contextItems, scrollAnchor}', () => {
    expect(parseSavedState({ ...state, extra: 1 })).toEqual(state);
    expect(parseSavedState({ ...state, protocol: '1' })).toBeUndefined();
    expect(parseSavedState({ ...state, sessionID: undefined })).toBeUndefined();
    expect(parseSavedState('x')).toBeUndefined();
  });
});

describe('parseSavedState: the context items (SPEC-CHAT-09, #164)', () => {
  const file = (index: number) => ({
    kind: 'file' as const,
    uri: `file:///work/src/f${String(index)}.ts`,
    label: `f${String(index)}.ts`,
  });
  const items = (count: number) => Array.from({ length: count }, (_, index) => file(index));
  const saved = (contextItems: unknown) => parseSavedState({ ...state, contextItems });

  it('0, 1 and 100 items stay, in order; of 101 the first 100', () => {
    expect(saved([])?.contextItems).toEqual([]);
    expect(saved(items(1))?.contextItems).toEqual(items(1));
    expect(saved(items(100))?.contextItems).toEqual(items(100));
    expect(saved(items(101))?.contextItems).toEqual(items(100));
    // A stateSaved message with chips passes the shape check.
    expect(check({ type: 'stateSaved', state: { ...state, contextItems: items(3) } })).toEqual({
      ok: true,
      message: { type: 'stateSaved', state: { ...state, contextItems: items(3) } },
    });
  });

  it('every kind, as a copy with its known fields only', () => {
    const kinds = [
      { kind: 'file', uri: 'file:///a.ts', label: 'a.ts' },
      { kind: 'folder', uri: 'file:///src', label: 'src' },
      { kind: 'selection', uri: 'file:///a.ts', label: 'a.ts:3-10', start: 3, end: 10 },
      { kind: 'agent', name: 'reviewer', label: 'reviewer' },
    ];
    const result = saved(kinds.map((item) => ({ ...item, extra: '<b>' })))?.contextItems;
    expect(result).toEqual(kinds);
  });

  it('an item that is none is dropped on its own; the others stay', () => {
    const invalid = [
      null,
      0,
      'file:///a.ts',
      { kind: 'file', uri: 'file:///a.ts' },
      { kind: 'file', uri: 'file:///a.ts', label: '' },
      { kind: 'file', uri: 'https://a.test/a.ts', label: 'a' },
      { kind: 'file', uri: 'file:', label: 'a' },
      { kind: 'file', uri: 'file:///', label: 'a' },
      { kind: 'file', uri: 'file://', label: 'a' },
      { kind: 'file', uri: `file:///${'x'.repeat(4096)}`, label: 'a' },
      { kind: 'selection', uri: 'file:///a.ts', label: 'a', start: 5, end: 4 },
      { kind: 'selection', uri: 'file:///a.ts', label: 'a', start: 0, end: 4 },
      { kind: 'selection', uri: 'file:///a.ts', label: 'a', start: 1.5, end: 4 },
      { kind: 'agent', label: 'a' },
      { kind: 'unknown', uri: 'file:///a.ts', label: 'a' },
    ];
    expect(saved([file(1), ...invalid, file(2)])?.contextItems).toEqual([file(1), file(2)]);
    // 100,000 entries that are none: no item, and the state stays.
    expect(saved(new Array(100_000).fill(0))?.contextItems).toEqual([]);
    // Not a list: no saved state.
    expect(saved({})).toBeUndefined();
    expect(saved(undefined)).toBeUndefined();
  });

  it('the number of the last add applied (contextSeq): absent, 0, n and the largest safe integer; anything else is no saved state', () => {
    expect(parseSavedState(state)).not.toHaveProperty('contextSeq');
    for (const contextSeq of [0, 1, 1_765_000_000_000, Number.MAX_SAFE_INTEGER]) {
      expect(parseSavedState({ ...state, contextSeq })?.contextSeq).toBe(contextSeq);
    }
    for (const contextSeq of [-1, 1.5, '3', null, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
      expect(parseSavedState({ ...state, contextSeq }), String(contextSeq)).toBeUndefined();
    }
  });
});

describe('send: the context items (SPEC-CHAT-09, #168)', () => {
  const file = (index: number) => ({
    kind: 'file' as const,
    uri: `file:///work/src/f${String(index)}.ts`,
    label: `f${String(index)}.ts`,
  });
  const items = (count: number) => Array.from({ length: count }, (_, index) => file(index));
  const send = (contextItems: unknown) =>
    check({ type: 'send', sessionID: 'ses_a', text: 'hi', contextItems });

  it('0 items: the send has none; 1, 20 and 100 go with it, copied', () => {
    expect(send(undefined)).toEqual({
      ok: true,
      message: { type: 'send', sessionID: 'ses_a', text: 'hi' },
    });
    expect(send([])).toEqual({
      ok: true,
      message: { type: 'send', sessionID: 'ses_a', text: 'hi' },
    });
    for (const count of [1, 20, 100]) {
      expect(send(items(count))).toEqual({
        ok: true,
        message: { type: 'send', sessionID: 'ses_a', text: 'hi', contextItems: items(count) },
      });
    }
    const flagged = { ...file(1), ignored: true, unsaved: true, extra: '<b>' };
    expect(send([flagged])).toMatchObject({
      ok: true,
      message: { contextItems: [{ ...file(1), ignored: true, unsaved: true }] },
    });
  });

  it('101 items, one that is none, or no list: the send is dropped', () => {
    expect(send(items(101)).ok).toBe(false);
    expect(send([file(1), { kind: 'file', uri: 'https://a.test/a.ts', label: 'a' }]).ok).toBe(
      false,
    );
    expect(send([{ kind: 'file', uri: 'file:///a.ts', label: 'x'.repeat(4097) }]).ok).toBe(false);
    expect(send({}).ok).toBe(false);
    expect(send('file:///a.ts').ok).toBe(false);
  });
});

describe('send: the slash command chosen from the list (SPEC-CHAT-08, #170)', () => {
  const send = (extra: Record<string, unknown>) =>
    check({ type: 'send', sessionID: 'ses_a', text: '/new', ...extra });

  it("keeps `slash: 'opencode'`, and a send without it has none", () => {
    expect(send({ slash: 'opencode' })).toEqual({
      ok: true,
      message: { type: 'send', sessionID: 'ses_a', text: '/new', slash: 'opencode' },
    });
    expect(send({})).toEqual({
      ok: true,
      message: { type: 'send', sessionID: 'ses_a', text: '/new' },
    });
  });

  it('drops a send with any other value', () => {
    for (const slash of [
      'client',
      'OpenCode',
      '',
      1,
      true,
      null,
      ['opencode'],
      'x'.repeat(10_000),
    ]) {
      expect(send({ slash }).ok, String(slash)).toBe(false);
    }
  });
});

describe('the @-mentions (SPEC-CHAT-09, #169)', () => {
  const query = (extra: Record<string, unknown> = {}) => ({
    type: 'mentionQuery',
    sessionID: 'ses_a',
    seq: 1,
    query: 'src/a',
    ...extra,
  });
  const pick = (extra: Record<string, unknown> = {}) => ({
    type: 'mentionPick',
    sessionID: 'ses_a',
    seq: 1,
    key: '1a',
    ...extra,
  });

  it('a query of 0, 1 and 256 characters goes on, with only its known fields', () => {
    for (const text of ['', 'a', 'q'.repeat(MAX_MENTION_QUERY_LENGTH)]) {
      expect(check(query({ query: text, extra: 1 }))).toEqual({
        ok: true,
        message: { type: 'mentionQuery', sessionID: 'ses_a', seq: 1, query: text },
      });
    }
  });

  it('a longer query, a broken number, another session or none in the store is dropped', () => {
    expect(check(query({ query: 'q'.repeat(MAX_MENTION_QUERY_LENGTH + 1) }))).toEqual({
      ok: false,
      reason: 'shape',
    });
    expect(check(query({ query: 'q'.repeat(100_000) })).ok).toBe(false);
    for (const seq of [-1, 1.5, '1', Number.MAX_SAFE_INTEGER + 2, undefined]) {
      expect(check(query({ seq })).ok, String(seq)).toBe(false);
    }
    expect(check(query({ query: 1 })).ok).toBe(false);
    expect(check(query({ sessionID: 'ses_b' }))).toEqual({ ok: false, reason: 'wrong-session' });
    expect(
      checkWebviewMessage(query({ sessionID: 'ses_x' }), { ...sender, sessionID: 'ses_x' }),
    ).toEqual({ ok: false, reason: 'unknown-session' });
  });

  it('a pick names an entry by its key, never a path', () => {
    expect(check(pick({ path: '/etc/passwd' }))).toEqual({
      ok: true,
      message: { type: 'mentionPick', sessionID: 'ses_a', seq: 1, key: '1a' },
    });
    for (const key of ['', '/etc/passwd', 'A', '../a', 'x'.repeat(MAX_MENTION_KEY_LENGTH + 1), 1]) {
      expect(check(pick({ key })).ok, String(key)).toBe(false);
    }
    expect(check(pick({ sessionID: 'ses_b' }))).toEqual({ ok: false, reason: 'wrong-session' });
  });
});

describe('diffQuery (SPEC-CHG-03, the rule of #16 for every webview message; #227)', () => {
  const listed = {
    ...sender,
    hasChange: (sessionID: string, turn: string, path: string) =>
      sessionID === 'ses_a' && turn === 'msg_u1' && path === 'src/a.ts',
  };
  const query = (extra: Record<string, unknown> = {}) => ({
    type: 'diffQuery',
    sessionID: 'ses_a',
    turn: 'msg_u1',
    path: 'src/a.ts',
    view: 'compact',
    seq: 0,
    ...extra,
  });

  it('takes a change the review manager lists, in either view, and copies only its fields', () => {
    for (const view of ['compact', 'whole']) {
      expect(checkWebviewMessage(query({ view, seq: 7, extra: 'dropped' }), listed)).toEqual({
        ok: true,
        message: {
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'msg_u1',
          path: 'src/a.ts',
          view,
          seq: 7,
        },
      });
    }
  });

  it('refuses a malformed query: no turn, an empty or huge turn or path, another view, a bad number', () => {
    for (const extra of [
      { turn: undefined },
      { turn: '' },
      { turn: 'x'.repeat(MAX_DIFF_QUERY_FIELD + 1) },
      { path: '' },
      { path: 'a'.repeat(MAX_DIFF_QUERY_FIELD + 1) },
      { path: 'a'.repeat(1_000_000) },
      { path: 7 },
      { view: 'all' },
      { view: undefined },
      { seq: -1 },
      { seq: 1.5 },
      { seq: '1' },
      { sessionID: 'ses a' },
    ]) {
      expect(checkWebviewMessage(query(extra), listed), JSON.stringify(extra)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
  });

  it('refuses another session, an unknown one, and a change the manager does not list (a made-up path or turn)', () => {
    expect(checkWebviewMessage(query({ sessionID: 'ses_b' }), listed)).toEqual({
      ok: false,
      reason: 'wrong-session',
    });
    expect(
      checkWebviewMessage(query({ sessionID: 'ses_z' }), { ...listed, sessionID: 'ses_z' }),
    ).toEqual({ ok: false, reason: 'unknown-session' });
    for (const extra of [{ path: '../../etc/passwd' }, { path: 'src/b.ts' }, { turn: 'msg_u2' }]) {
      expect(checkWebviewMessage(query(extra), listed)).toMatchObject({
        ok: false,
        reason: 'unknown-change',
      });
    }
    // A host without a review manager answers no query.
    expect(check(query())).toMatchObject({ ok: false, reason: 'unknown-change' });
  });

  it('#249: a well-formed query of no listed change comes back with the query, to be answered gone: a path the read no longer lists, a turn past 256, a path past 4,096 characters', () => {
    const everything = { ...listed, hasChange: () => true };
    for (const extra of [
      { path: 'src/b.ts' },
      { turn: 'x'.repeat(257) },
      { path: 'a'.repeat(MAX_PATH_LENGTH + 1) },
      { path: 'a'.repeat(MAX_DIFF_QUERY_FIELD) },
    ]) {
      const sender = 'path' in extra && extra.path === 'src/b.ts' ? listed : everything;
      expect(
        checkWebviewMessage(query({ ...extra, seq: 3 }), sender),
        Object.keys(extra)[0],
      ).toEqual({
        ok: false,
        reason: 'unknown-change',
        query: {
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'msg_u1',
          path: 'src/a.ts',
          view: 'compact',
          seq: 3,
          ...extra,
        },
      });
    }
  });
});

describe('Open diff and Open all (SPEC-CHG-04, #232): a change the manager lists, a turn the chat editor shows', () => {
  const listed = {
    ...sender,
    hasChange: (sessionID: string, turn: string, path: string) =>
      sessionID === 'ses_a' && turn === 'msg_u1' && path === 'src/a.ts',
    hasTurn: (sessionID: string, turn: string) => sessionID === 'ses_a' && turn === 'msg_u1',
  };
  const openDiff = (change: unknown, extra: Record<string, unknown> = {}) =>
    checkWebviewMessage(
      { type: 'command', sessionID: 'ses_a', command: COMMANDS.reviewOpenDiff, change, ...extra },
      listed,
    );
  const openAll = (turn: unknown, extra: Record<string, unknown> = {}) =>
    checkWebviewMessage(
      { type: 'command', sessionID: 'ses_a', command: COMMANDS.reviewOpenAll, turn, ...extra },
      listed,
    );

  it('takes a listed change with Open diff and a shown turn with Open all, copying only their fields', () => {
    expect(openDiff({ turn: 'msg_u1', path: 'src/a.ts', extra: 'dropped' })).toEqual({
      ok: true,
      message: {
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.reviewOpenDiff,
        change: { turn: 'msg_u1', path: 'src/a.ts' },
      },
    });
    expect(openAll('msg_u1')).toEqual({
      ok: true,
      message: {
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.reviewOpenAll,
        turn: 'msg_u1',
      },
    });
  });

  it('refuses a malformed change or turn: not a record, an empty or huge turn or path, not a string', () => {
    for (const change of [
      'src/a.ts',
      null,
      [],
      { turn: 'msg_u1' },
      { path: 'src/a.ts' },
      { turn: '', path: 'src/a.ts' },
      { turn: 'x'.repeat(257), path: 'src/a.ts' },
      { turn: 'msg_u1', path: '' },
      { turn: 'msg_u1', path: 'a'.repeat(MAX_PATH_LENGTH + 1) },
      { turn: 'msg_u1', path: 7 },
    ]) {
      expect(openDiff(change), JSON.stringify(change).slice(0, 80)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
    for (const turn of ['', 'x'.repeat(257), 7, { turn: 'msg_u1' }]) {
      expect(openAll(turn), JSON.stringify(turn).slice(0, 80)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
  });

  it('a change goes with Open diff only, a turn with Open all only, never both', () => {
    const change = { turn: 'msg_u1', path: 'src/a.ts' };
    for (const message of [
      { command: COMMANDS.reviewOpenAll, change },
      { command: COMMANDS.reviewOpenDiff, turn: 'msg_u1' },
      { command: COMMANDS.reviewOpenDiff, change, turn: 'msg_u1' },
      { command: COMMANDS.reviewOpenDiff, change, path: 'src/a.ts' },
      { command: COMMANDS.reviewOpenAll, turn: 'msg_u1', text: 'x' },
      { command: COMMANDS.chatCopyCode, change },
      { command: COMMANDS.chatCopyCode, turn: 'msg_u1' },
    ]) {
      expect(
        checkWebviewMessage({ type: 'command', sessionID: 'ses_a', ...message }, listed),
        JSON.stringify(message),
      ).toEqual({ ok: false, reason: 'argument-not-allowed' });
    }
  });

  it('refuses a change the manager does not list, a turn not shown, another session, and a host without a review manager', () => {
    for (const change of [
      { turn: 'msg_u1', path: '../../etc/passwd' },
      { turn: 'msg_u1', path: '/etc/passwd' },
      { turn: 'msg_u1', path: 'src/b.ts' },
      { turn: 'msg_u2', path: 'src/a.ts' },
    ]) {
      expect(openDiff(change), change.path).toEqual({ ok: false, reason: 'unknown-change' });
    }
    expect(openAll('msg_u2')).toEqual({ ok: false, reason: 'unknown-change' });
    expect(openDiff({ turn: 'msg_u1', path: 'src/a.ts' }, { sessionID: 'ses_b' })).toEqual({
      ok: false,
      reason: 'wrong-session',
    });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.reviewOpenDiff,
        change: { turn: 'msg_u1', path: 'src/a.ts' },
      }),
    ).toEqual({ ok: false, reason: 'unknown-change' });
    expect(
      check({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.reviewOpenAll,
        turn: 'msg_u1',
      }),
    ).toEqual({ ok: false, reason: 'unknown-change' });
  });
});

describe('diffQuery of a tool call (decision 8 of #16, #234)', () => {
  const query = (call: unknown, extra: Record<string, unknown> = {}) => ({
    type: 'diffQuery',
    sessionID: 'ses_a',
    turn: 'msg_1',
    path: 'call_1/0',
    view: 'compact',
    seq: 4,
    call,
    ...extra,
  });
  const call = { messageID: 'msg_1', callID: 'call_1', index: 0 };

  it('takes a call without asking the review manager, and copies only its three fields', () => {
    for (const index of [0, 1, 999, 1_000_000]) {
      expect(
        checkWebviewMessage(query({ ...call, index, extra: 'dropped' }), sender),
        String(index),
      ).toEqual({
        ok: true,
        message: {
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'msg_1',
          path: 'call_1/0',
          view: 'compact',
          seq: 4,
          call: { messageID: 'msg_1', callID: 'call_1', index },
        },
      });
    }
  });

  it('refuses a call of the wrong shape: no IDs, huge IDs, an index that is no count', () => {
    for (const bad of [
      null,
      'call_1',
      [],
      {},
      { ...call, messageID: '' },
      { ...call, callID: 7 },
      { ...call, callID: 'x'.repeat(257) },
      { ...call, index: -1 },
      { ...call, index: 1.5 },
      { ...call, index: '0' },
      { ...call, index: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(checkWebviewMessage(query(bad), sender), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: 'shape',
      });
    }
  });

  it('refuses another session and an unknown one', () => {
    expect(checkWebviewMessage(query(call, { sessionID: 'ses_b' }), sender)).toEqual({
      ok: false,
      reason: 'wrong-session',
    });
    expect(
      checkWebviewMessage(query(call, { sessionID: 'ses_z' }), { ...sender, sessionID: 'ses_z' }),
    ).toEqual({ ok: false, reason: 'unknown-session' });
  });
});

describe('a task result (SPEC-CHG-10, #235): `to` names a task the summary recorded', () => {
  const task = {
    ...sender,
    hasChange: (sessionID: string, turn: string, path: string, to?: string) =>
      sessionID === 'ses_a' &&
      turn === 'msg_u1' &&
      path === 'src/a.ts' &&
      (to === undefined || to === 'msg_u3'),
    hasTurn: (sessionID: string, turn: string, to?: string) =>
      sessionID === 'ses_a' && turn === 'msg_u1' && (to === undefined || to === 'msg_u3'),
  };
  const command = (extra: Record<string, unknown>) =>
    checkWebviewMessage({ type: 'command', sessionID: 'ses_a', ...extra }, task);
  const query = (extra: Record<string, unknown> = {}) =>
    checkWebviewMessage(
      {
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_u1',
        path: 'src/a.ts',
        view: 'compact',
        seq: 3,
        ...extra,
      },
      task,
    );

  it('takes a row, Open all, Accept all and Discard all of a recorded task, with its `to`', () => {
    for (const name of [COMMANDS.reviewOpenDiff, COMMANDS.reviewAccept, COMMANDS.reviewDiscard]) {
      expect(
        command({ command: name, change: { turn: 'msg_u1', path: 'src/a.ts', to: 'msg_u3' } }),
      ).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command: name,
          change: { turn: 'msg_u1', path: 'src/a.ts', to: 'msg_u3' },
        },
      });
    }
    for (const name of [
      COMMANDS.reviewOpenAll,
      COMMANDS.reviewAcceptAll,
      COMMANDS.reviewDiscardAll,
    ]) {
      expect(command({ command: name, turn: 'msg_u1', to: 'msg_u3' })).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command: name,
          turn: 'msg_u1',
          to: 'msg_u3',
        },
      });
      // A task of one user turn has no `to`.
      expect(command({ command: name, turn: 'msg_u1' }).ok).toBe(true);
    }
    expect(query({ to: 'msg_u3' })).toEqual({
      ok: true,
      message: {
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_u1',
        to: 'msg_u3',
        path: 'src/a.ts',
        view: 'compact',
        seq: 3,
      },
    });
  });

  it('I4: Open file takes the change of a row no diff lists, only one the host lists; no other command takes a change', () => {
    const change = { turn: 'msg_u1', path: 'src/a.ts', to: 'msg_u3' };
    expect(command({ command: COMMANDS.chatOpenFile, change })).toEqual({
      ok: true,
      message: { type: 'command', sessionID: 'ses_a', command: COMMANDS.chatOpenFile, change },
    });
    expect(
      command({ command: COMMANDS.chatOpenFile, change: { ...change, path: 'src/z.ts' } }),
    ).toEqual({ ok: false, reason: 'unknown-change' });
    expect(command({ command: COMMANDS.reviewOpenAll, change }).ok).toBe(false);
  });

  it('refuses a malformed `to`, a `to` without a turn, and one with a tool call', () => {
    for (const to of ['', 'x'.repeat(257), 7, null, { id: 'msg_u3' }]) {
      expect(
        command({
          command: COMMANDS.reviewAccept,
          change: { turn: 'msg_u1', path: 'src/a.ts', to },
        }).ok,
      ).toBe(false);
      expect(command({ command: COMMANDS.reviewAcceptAll, turn: 'msg_u1', to }).ok).toBe(false);
      expect(query({ to }).ok).toBe(false);
    }
    expect(command({ command: COMMANDS.reviewAcceptAll, to: 'msg_u3' }).ok).toBe(false);
    expect(
      query({ to: 'msg_u3', call: { messageID: 'msg_a', callID: 'call_1', index: 0 } }).ok,
    ).toBe(false);
  });

  it('refuses a task the summary did not record or a path it does not list; a refused query is answered `gone`', () => {
    expect(
      command({
        command: COMMANDS.reviewAccept,
        change: { turn: 'msg_u1', path: 'src/a.ts', to: 'msg_u2' },
      }),
    ).toEqual({ ok: false, reason: 'unknown-change' });
    expect(command({ command: COMMANDS.reviewDiscardAll, turn: 'msg_u1', to: 'msg_u2' })).toEqual({
      ok: false,
      reason: 'unknown-change',
    });
    const refused = query({ to: 'msg_u2' });
    expect(refused).toMatchObject({ ok: false, reason: 'unknown-change' });
    expect(refused.ok === false && refused.query?.to).toBe('msg_u2');
    expect(query({ to: 'msg_u3', path: 'src/b.ts' })).toMatchObject({
      ok: false,
      reason: 'unknown-change',
    });
  });
});

describe("a task result's subagents (SPEC-CHG-10, #303): `task`, `source`, `subagent`", () => {
  const rows: { task?: true; source?: string }[] = [];
  const tree = {
    ...sender,
    // The root lists a.ts; the subagent ses_c1 (a source of the task) lists b.ts.
    hasChange: (
      sessionID: string,
      turn: string,
      path: string,
      to?: string,
      row?: { task?: true; source?: string },
    ) => {
      if (row) rows.push(row);
      if (sessionID !== 'ses_a' || turn !== 'msg_u1' || to !== undefined) return false;
      if (row?.source !== undefined) return row.source === 'ses_c1' && path === 'b.ts';
      return path === 'a.ts' || (row?.task === true && path === 'b.ts');
    },
    hasTurn: (sessionID: string, turn: string) => sessionID === 'ses_a' && turn === 'msg_u1',
    hasSubagent: (sessionID: string, turn: string, to: string | undefined, child: string) =>
      sessionID === 'ses_a' && turn === 'msg_u1' && to === undefined && child === 'ses_c1',
  };
  const check = (extra: Record<string, unknown>) =>
    checkWebviewMessage({ type: 'command', sessionID: 'ses_a', ...extra }, tree);

  it('a task row names `task`: the host checks every source; only `true` passes', () => {
    const change = { turn: 'msg_u1', path: 'b.ts', task: true };
    for (const name of [COMMANDS.reviewOpenDiff, COMMANDS.reviewAccept, COMMANDS.reviewDiscard]) {
      expect(check({ command: name, change })).toEqual({
        ok: true,
        message: { type: 'command', sessionID: 'ses_a', command: name, change },
      });
    }
    expect(rows.at(-1)).toEqual({ task: true });
    // Without `task`, the subagent's path is no row of the root.
    expect(
      check({ command: COMMANDS.reviewAccept, change: { ...change, task: undefined } }).ok,
    ).toBe(false);
    for (const task of [false, 'true', 1, {}]) {
      expect(check({ command: COMMANDS.reviewAccept, change: { ...change, task } }).ok).toBe(false);
    }
    // Open all of a task result takes `task` with its turn, never alone.
    expect(check({ command: COMMANDS.reviewOpenAll, turn: 'msg_u1', task: true }).ok).toBe(true);
    expect(check({ command: COMMANDS.reviewOpenAll, task: true }).ok).toBe(false);
    expect(check({ command: COMMANDS.reviewOpenAll, turn: 'msg_u1', task: 'yes' }).ok).toBe(false);
  });

  it('#334 (N-e): a row or the bar of a result shown reverted names `reverted`: only `true`, only of a task row or with a turn', () => {
    const change = { turn: 'msg_u1', path: 'b.ts', task: true, reverted: true };
    for (const name of [COMMANDS.reviewAccept, COMMANDS.reviewDiscard]) {
      expect(check({ command: name, change })).toEqual({
        ok: true,
        message: { type: 'command', sessionID: 'ses_a', command: name, change },
      });
    }
    // Not of a turn's row (no `task`), not anything but `true`.
    expect(
      check({
        command: COMMANDS.reviewAccept,
        change: { turn: 'msg_u1', path: 'a.ts', reverted: true },
      }).ok,
    ).toBe(false);
    for (const reverted of [false, 'true', 1, {}]) {
      expect(check({ command: COMMANDS.reviewAccept, change: { ...change, reverted } }).ok).toBe(
        false,
      );
    }
    for (const name of [COMMANDS.reviewAcceptAll, COMMANDS.reviewDiscardAll]) {
      expect(check({ command: name, turn: 'msg_u1', reverted: true })).toEqual({
        ok: true,
        message: {
          type: 'command',
          sessionID: 'ses_a',
          command: name,
          turn: 'msg_u1',
          reverted: true,
        },
      });
      expect(check({ command: name, reverted: true }).ok).toBe(false);
      expect(check({ command: name, turn: 'msg_u1', reverted: 'yes' }).ok).toBe(false);
    }
  });

  it("a diff query names a subagent's diff by `source`: only a source of the task, only a path it lists", () => {
    const query = (extra: Record<string, unknown>) =>
      checkWebviewMessage(
        {
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'msg_u1',
          path: 'b.ts',
          view: 'compact',
          seq: 1,
          ...extra,
        },
        tree,
      );
    expect(query({ source: 'ses_c1' })).toEqual({
      ok: true,
      message: {
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_u1',
        path: 'b.ts',
        view: 'compact',
        seq: 1,
        source: 'ses_c1',
      },
    });
    // Another session (not a source), a path the source does not list: answered `gone`.
    expect(query({ source: 'ses_other' })).toMatchObject({ ok: false, reason: 'unknown-change' });
    expect(query({ source: 'ses_c1', path: 'a.ts' })).toMatchObject({
      ok: false,
      reason: 'unknown-change',
    });
    for (const source of ['', 7, null, 'x'.repeat(5000)]) expect(query({ source }).ok).toBe(false);
    expect(
      query({ source: 'ses_c1', call: { messageID: 'msg_a', callID: 'call_1', index: 0 } }).ok,
    ).toBe(false);
  });

  it("Open of a subagent's line: only with its action, only a source of a recorded task", () => {
    const subagent = { turn: 'msg_u1', child: 'ses_c1' };
    expect(check({ command: COMMANDS.reviewOpenSubagent, subagent })).toEqual({
      ok: true,
      message: {
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.reviewOpenSubagent,
        subagent,
      },
    });
    expect(
      check({ command: COMMANDS.reviewOpenSubagent, subagent: { ...subagent, child: 'ses_x' } }),
    ).toEqual({ ok: false, reason: 'unknown-change' });
    expect(
      check({ command: COMMANDS.reviewOpenSubagent, subagent: { ...subagent, to: 'msg_u3' } }).ok,
    ).toBe(false);
    for (const bad of [
      { turn: 'msg_u1' },
      { child: 'ses_c1' },
      'ses_c1',
      { turn: 7, child: 'ses_c1' },
    ]) {
      expect(check({ command: COMMANDS.reviewOpenSubagent, subagent: bad }).ok).toBe(false);
    }
    // No other command takes a subagent.
    expect(check({ command: COMMANDS.reviewOpenAll, turn: 'msg_u1', subagent }).ok).toBe(false);
    expect(check({ command: COMMANDS.subagentOpen, subagent }).ok).toBe(false);
  });
});
