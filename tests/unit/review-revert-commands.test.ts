// SPEC-CHG-07, FR-CHG-04, -05, -19, -20, decision 11 of #16: the revert commands with the stand-in
// `vscode`. The Quick Pick of the messages (0, 1, 500), the modals of the pre-checks and their
// lists (0, 1, 20, 21, 500 names), one revert at a time, the messages of a refusal; the file system
// as the pre-checks see it (a real temporary folder: Git root, links, unsaved editors).
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionOutcome } from '../../src/chat/actions';
import type { PreCheck, RevertPlanner, RevertTarget } from '../../src/review/revert';
import {
  checkDetail,
  MAX_CHECKS,
  PROGRESS_DELAY_MS,
  RevertActions,
  workspaceFiles,
} from '../../src/review/revertCommands';
import { mock, Uri } from './vscode-mock';

const SID = 'ses_r';
const CLEAN: PreCheck = { changed: [], unchecked: [], notRestored: [], snapshotsOff: false };
const names = (n: number) => Array.from({ length: n }, (_, index) => `src/f${String(index)}.ts`);

function setup() {
  const planner = {
    blocked: vi.fn(() => false),
    connected: vi.fn(() => true),
    gated: vi.fn<RevertPlanner['gated']>(() => undefined),
    boundary: vi.fn((): string | undefined => undefined),
    targets: vi.fn((): RevertTarget[] => []),
    isTarget: vi.fn(() => true),
    undoTarget: vi.fn((): string | undefined => undefined),
    redoTarget: vi.fn(
      (): { kind: 'stage'; id: string } | { kind: 'clear' } | undefined => undefined,
    ),
    checkRevert: vi.fn<RevertPlanner['checkRevert']>(() => Promise.resolve(CLEAN)),
    checkUndo: vi.fn<RevertPlanner['checkUndo']>(() => Promise.resolve(CLEAN)),
    stage: vi.fn(() => Promise.resolve({ ok: true } as const)),
    clear: vi.fn(() => Promise.resolve({ ok: true } as const)),
  };
  const log = { info: vi.fn<(message: string) => void>() };
  const actions = new RevertActions(planner as unknown as RevertPlanner, log);
  return { planner, actions, log };
}

/** The error of an outcome, or undefined for one that went well. */
const errorOf = (outcome: ActionOutcome) => (outcome.ok ? undefined : outcome.error);

/** The modal's detail (the options object `showWarningMessage` got). */
const detailOf = (index = 0) =>
  (mock.notifications[index]?.items[0] as { modal?: boolean; detail?: string } | undefined) ?? {};

beforeEach(() => {
  mock.reset();
});

describe('Revert to before this message (FR-CHG-04, -19)', () => {
  it('stages at once when the pre-check finds nothing', async () => {
    const { planner, actions, log } = setup();
    expect(await actions.revert(SID, 'msg_3')).toEqual({ ok: true });
    expect(planner.checkRevert).toHaveBeenCalledWith(SID, 'msg_3', expect.any(AbortSignal));
    expect(planner.stage).toHaveBeenCalledWith(SID, 'msg_3');
    expect(mock.notifications).toEqual([]);
    expect(log.info).toHaveBeenCalledWith('Reverted a session');
  });

  // SPEC-CHG-07 AC-2
  it('asks first when files changed: Cancel changes nothing, "Revert anyway" stages', async () => {
    const { planner, actions } = setup();
    planner.checkRevert.mockResolvedValue({ ...CLEAN, changed: ['src/a.ts'] });
    expect(await actions.revert(SID, 'msg_3')).toEqual({ ok: true });
    expect(planner.stage).not.toHaveBeenCalled();
    expect(mock.notifications[0]?.message).toBe(
      'Reverting will overwrite changes not made by the agent.',
    );
    expect(mock.notifications[0]?.items.slice(1)).toEqual(['Revert anyway']);
    expect(detailOf()).toEqual({
      modal: true,
      detail: 'Changed since the agent changed them:\n  src/a.ts',
    });
    mock.answer = (_message, items) => items[1];
    expect(await actions.revert(SID, 'msg_3')).toEqual({ ok: true });
    expect(planner.stage).toHaveBeenCalledTimes(1);
  });

  it('asks without "overwrite" when files only could not be compared or are not restored', async () => {
    const { planner, actions } = setup();
    planner.checkRevert.mockResolvedValue({
      changed: [],
      unchecked: ['image.png'],
      notRestored: ['/tmp/out.txt'],
      snapshotsOff: false,
    });
    await actions.revert(SID, 'msg_3');
    expect(mock.notifications[0]?.message).toBe('Revert to before this message?');
    expect(detailOf().detail).toBe(
      'Could not be compared with what the agent left:\n  image.png\n\nThese files will not be restored:\n  /tmp/out.txt',
    );
  });

  // SPEC-CHG-07 AC-3
  it('refuses while the session or a subagent works, before any check', async () => {
    const { planner, actions } = setup();
    planner.blocked.mockReturnValue(true);
    expect(await actions.revert(SID, 'msg_3')).toEqual({
      ok: false,
      error: 'Stop the agent first to revert.',
    });
    expect(planner.checkRevert).not.toHaveBeenCalled();
  });

  it('refuses while not connected, before any check: revert, Undo revert, /undo and /redo', async () => {
    const { planner, actions } = setup();
    planner.connected.mockReturnValue(false);
    planner.boundary.mockReturnValue('msg_1');
    planner.undoTarget.mockReturnValue('msg_1');
    planner.redoTarget.mockReturnValue({ kind: 'clear' });
    const offline = { ok: false, error: 'Not connected to OpenCode.' };
    expect(await actions.revert(SID, 'msg_3')).toEqual(offline);
    expect(await actions.revert(SID)).toEqual(offline);
    expect(await actions.undoRevert(SID)).toEqual(offline);
    expect(await actions.undo(SID)).toEqual(offline);
    expect(await actions.redo(SID)).toEqual(offline);
    expect(planner.checkRevert).not.toHaveBeenCalled();
    expect(planner.checkUndo).not.toHaveBeenCalled();
    expect(mock.quickPicks).toEqual([]);
  });

  it('refuses while a message or a revert call of the session is on its way, before any check: revert, Undo revert, /undo and /redo (#354)', async () => {
    const { planner, actions } = setup();
    planner.boundary.mockReturnValue('msg_1');
    planner.undoTarget.mockReturnValue('msg_1');
    planner.redoTarget.mockReturnValue({ kind: 'clear' });
    const all = async () => [
      await actions.revert(SID, 'msg_3'),
      await actions.revert(SID),
      await actions.undoRevert(SID),
      await actions.undo(SID),
      await actions.redo(SID),
    ];
    planner.gated.mockReturnValue('sending');
    const sending = {
      ok: false,
      error: 'A message to this session is on its way. Try again once it has been sent.',
    };
    expect(await all()).toEqual(Array.from({ length: 5 }, () => sending));
    planner.gated.mockReturnValue('pending');
    const pending = {
      ok: false,
      error: 'A revert of this session is still running. Try again once it has finished.',
    };
    expect(await all()).toEqual(Array.from({ length: 5 }, () => pending));
    planner.gated.mockReturnValue('held');
    const held = {
      ok: false,
      error:
        'The outcome of a revert of this session is not known yet. Try again once it is clear (2 minutes at most).',
    };
    expect(await all()).toEqual(Array.from({ length: 5 }, () => held));
    expect(planner.checkRevert).not.toHaveBeenCalled();
    expect(planner.checkUndo).not.toHaveBeenCalled();
    expect(planner.stage).not.toHaveBeenCalled();
    expect(planner.clear).not.toHaveBeenCalled();
    expect(mock.quickPicks).toEqual([]);
    // Another session is not held by it.
    planner.gated.mockImplementation((sessionID: string) =>
      sessionID === SID ? 'sending' : undefined,
    );
    expect(await actions.revert('ses_other', 'msg_3')).toEqual({ ok: true });
  });

  it('says so when a message went out while the modal was open, and the planner refused the stage (#354)', async () => {
    const { planner, actions } = setup();
    planner.checkRevert.mockResolvedValue({ ...CLEAN, changed: ['src/a.ts'] });
    mock.answer = (_message, items) => items[1];
    planner.stage.mockResolvedValueOnce({ ok: false, reason: 'sending' } as never);
    expect(await actions.revert(SID, 'msg_3')).toEqual({
      ok: false,
      error: 'A message to this session is on its way. Try again once it has been sent.',
    });
    planner.clear.mockResolvedValueOnce({ ok: false, reason: 'pending' } as never);
    planner.boundary.mockReturnValue('msg_1');
    planner.checkUndo.mockResolvedValue({ ...CLEAN, changed: ['src/a.ts'] });
    expect(await actions.undoRevert(SID)).toEqual({
      ok: false,
      error: 'A revert of this session is still running. Try again once it has finished.',
    });
  });

  it('says that the outcome is not known when OpenCode did not answer the revert in time, not "not possible" (#354, review 2)', async () => {
    const { planner, actions } = setup();
    const unknown = {
      ok: false,
      error:
        'OpenCode has not answered the revert yet. It may still finish; messages to this session wait until that is clear (2 minutes at most).',
    };
    planner.stage.mockResolvedValueOnce({ ok: false, reason: 'unknown' } as never);
    expect(await actions.revert(SID, 'msg_3')).toEqual(unknown);
    planner.boundary.mockReturnValue('msg_1');
    planner.clear.mockResolvedValueOnce({ ok: false, reason: 'unknown' } as never);
    expect(await actions.undoRevert(SID)).toEqual(unknown);
    planner.clear.mockResolvedValueOnce({ ok: false, reason: 'held' } as never);
    expect(await actions.undoRevert(SID)).toEqual({
      ok: false,
      error:
        'The outcome of a revert of this session is not known yet. Try again once it is clear (2 minutes at most).',
    });
  });

  it('checks again when the boundary moved while the modal was open (another client)', async () => {
    const { planner, actions } = setup();
    planner.checkRevert.mockResolvedValue({ ...CLEAN, changed: ['src/a.ts'] });
    let boundary: string | undefined;
    planner.boundary.mockImplementation(() => boundary);
    mock.answer = (_message, items) => {
      // The first time the TUI stages a revert while the user reads the modal.
      if (mock.notifications.length === 1) boundary = 'msg_2';
      return items[1];
    };
    expect(await actions.revert(SID, 'msg_3')).toEqual({ ok: true });
    expect(planner.checkRevert).toHaveBeenCalledTimes(2);
    expect(mock.notifications).toHaveLength(2);
    expect(planner.stage).toHaveBeenCalledTimes(1);
  });

  it('gives up after MAX_CHECKS checks when the boundary keeps moving; stops when the message went', async () => {
    const { planner, actions } = setup();
    planner.checkRevert.mockResolvedValue({ ...CLEAN, changed: ['src/a.ts'] });
    let moves = 0;
    planner.boundary.mockImplementation(() => `msg_b${String(moves)}`);
    mock.answer = (_message, items) => {
      moves++;
      return items[1];
    };
    expect(await actions.revert(SID, 'msg_3')).toEqual({
      ok: false,
      error: 'The revert changed while you were asked. Nothing was changed.',
    });
    expect(planner.checkRevert).toHaveBeenCalledTimes(MAX_CHECKS);
    expect(planner.stage).not.toHaveBeenCalled();
    // A commit in the TUI dropped the message meanwhile.
    planner.checkRevert.mockClear();
    planner.isTarget.mockReturnValueOnce(true).mockReturnValue(false);
    expect(await actions.revert(SID, 'msg_3')).toEqual({
      ok: false,
      error: 'This message is no longer in the session.',
    });
    expect(planner.stage).not.toHaveBeenCalled();
  });

  it('Undo revert stops when the revert was undone or committed while the modal was open', async () => {
    const { planner, actions } = setup();
    planner.checkUndo.mockResolvedValue({ ...CLEAN, changed: ['src/a.ts'] });
    let boundary: string | undefined = 'msg_3';
    planner.boundary.mockImplementation(() => boundary);
    mock.answer = (_message, items) => {
      boundary = undefined;
      return items[1];
    };
    expect(await actions.undoRevert(SID)).toEqual({
      ok: false,
      error: 'Nothing is reverted in this session.',
    });
    expect(planner.clear).not.toHaveBeenCalled();
  });

  it('shows a slow check with Cancel; Cancel stops it and changes nothing', async () => {
    vi.useFakeTimers();
    try {
      const { planner, actions } = setup();
      let signal: AbortSignal | undefined;
      planner.checkRevert.mockImplementation(
        (_sessionID, _target, given) =>
          new Promise<PreCheck>((_resolve, reject) => {
            signal = given;
            given?.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
          }),
      );
      const run = actions.revert(SID, 'msg_3');
      await vi.advanceTimersByTimeAsync(PROGRESS_DELAY_MS + 1);
      expect(mock.progress).toHaveLength(1);
      expect(mock.progress[0]?.options).toMatchObject({
        title: 'Checking the files before the revert…',
        cancellable: true,
      });
      mock.progress[0]?.cancel();
      expect(await run).toEqual({ ok: true });
      expect(signal?.aborted).toBe(true);
      expect(planner.stage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows no progress for a quick check', async () => {
    const { actions } = setup();
    expect(await actions.revert(SID, 'msg_3')).toEqual({ ok: true });
    expect(mock.progress).toEqual([]);
  });

  it('refuses a message the store does not list', async () => {
    const { planner, actions } = setup();
    planner.isTarget.mockReturnValue(false);
    expect(await actions.revert(SID, 'msg_forged')).toEqual({
      ok: false,
      error: 'This message is no longer in the session.',
    });
    expect(planner.stage).not.toHaveBeenCalled();
  });

  it('says how OpenCode refused: busy, not connected, its message', async () => {
    const { planner, actions } = setup();
    planner.stage.mockResolvedValueOnce({ ok: false, reason: 'busy' } as never);
    expect(errorOf(await actions.revert(SID, 'msg_3'))).toBe('Stop the agent first to revert.');
    planner.stage.mockResolvedValueOnce({ ok: false, reason: 'disconnected' } as never);
    expect(errorOf(await actions.revert(SID, 'msg_3'))).toBe('Not connected to OpenCode.');
    planner.stage.mockResolvedValueOnce({
      ok: false,
      reason: 'rejected',
      message: 'No snapshot [x](command:y)',
    } as never);
    expect(errorOf(await actions.revert(SID, 'msg_3'))).toBe(
      'Revert not possible: No snapshot ［x］(command:y)',
    );
  });

  it('runs one revert of a session at a time', async () => {
    const { planner, actions } = setup();
    let release: (value: PreCheck) => void = () => undefined;
    planner.checkRevert.mockReturnValueOnce(
      new Promise<PreCheck>((resolve) => {
        release = resolve;
      }),
    );
    const first = actions.revert(SID, 'msg_3');
    expect(await actions.revert(SID, 'msg_1')).toEqual({
      ok: false,
      error: 'A revert of this session is already on its way.',
    });
    // Another session is not blocked by it.
    expect(await actions.revert('ses_other', 'msg_1')).toEqual({ ok: true });
    release(CLEAN);
    expect(await first).toEqual({ ok: true });
    expect(await actions.revert(SID, 'msg_1')).toEqual({ ok: true });
  });

  describe('the Quick Pick of the Command Palette', () => {
    const target = (n: number, text = `Question ${String(n)}`): RevertTarget => ({
      id: `msg_${String(n)}`,
      text,
      at: 1_700_000_000_000,
      reverted: false,
    });

    it('says so for a session without a message (0)', async () => {
      const { actions } = setup();
      expect(await actions.revert(SID)).toEqual({
        ok: false,
        error: 'This session has no message to revert to.',
      });
      expect(mock.quickPicks).toEqual([]);
    });

    it('lists one message, its first line without icons; Escape does nothing (1)', async () => {
      const { planner, actions } = setup();
      planner.targets.mockReturnValue([
        { ...target(1, '$(rocket) Fix it\nand more'), reverted: true },
      ]);
      expect(await actions.revert(SID)).toEqual({ ok: true });
      expect(planner.stage).not.toHaveBeenCalled();
      const items = mock.quickPicks[0]?.items as { label: string; detail?: string; id: string }[];
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        label: '\\$(rocket) Fix it',
        detail: 'Reverted',
        id: 'msg_1',
      });
      expect(mock.quickPicks[0]?.options).toMatchObject({
        placeHolder:
          'Revert to before which message? It and everything after it are undone, files included.',
      });
    });

    it('reverts to the message picked of 500, a text of 10,000 characters cut (very large)', async () => {
      const { planner, actions } = setup();
      planner.targets.mockReturnValue([
        target(0, 'x'.repeat(10_000)),
        ...Array.from({ length: 499 }, (_, index) => target(index + 1)),
      ]);
      mock.pick = (items) => items[3];
      expect(await actions.revert(SID)).toEqual({ ok: true });
      const items = mock.quickPicks[0]?.items as { label: string }[];
      expect(items).toHaveLength(500);
      expect(items[0]?.label).toBe(`${'x'.repeat(80)}…`);
      expect(planner.stage).toHaveBeenCalledWith(SID, 'msg_3');
    });
  });
});

describe('the modal lists (FR-CHG-19)', () => {
  it.each([
    [0, ''],
    [1, 'Changed since the agent changed them:\n  src/f0.ts'],
  ])('%i changed files', (n, detail) => {
    expect(checkDetail({ ...CLEAN, changed: names(n) }, 'revert')).toBe(detail);
  });

  it('names 20 files, then "and 1 more" for 21, "and 480 more" for 500', () => {
    const twenty = checkDetail({ ...CLEAN, changed: names(20) }, 'undo').split('\n');
    expect(twenty[0]).toBe('Changed since the revert:');
    expect(twenty).toHaveLength(21);
    expect(
      checkDetail({ ...CLEAN, changed: names(21) }, 'undo')
        .split('\n')
        .at(-1),
    ).toBe('  and 1 more');
    const many = checkDetail({ ...CLEAN, unchecked: names(500) }, 'revert').split('\n');
    expect(many).toHaveLength(22);
    expect(many.at(-1)).toBe('  and 480 more');
  });

  it('says when OpenCode keeps no snapshots', () => {
    expect(checkDetail({ ...CLEAN, snapshotsOff: true }, 'revert')).toBe(
      'OpenCode keeps no snapshots in this folder: no file is restored, only the messages are reverted.',
    );
  });
});

describe('Undo revert, /undo and /redo (FR-CHG-05, decisions 3 and 11 of #16)', () => {
  it('Undo revert: nothing staged, staged and clean, then a changed file asks first', async () => {
    const { planner, actions, log } = setup();
    expect(await actions.undoRevert(SID)).toEqual({
      ok: false,
      error: 'Nothing is reverted in this session.',
    });
    planner.boundary.mockReturnValue('msg_3');
    expect(await actions.undoRevert(SID)).toEqual({ ok: true });
    expect(planner.clear).toHaveBeenCalledWith(SID);
    expect(log.info).toHaveBeenCalledWith('Undid the revert of a session');
    planner.checkUndo.mockResolvedValue({ ...CLEAN, changed: ['src/a.ts'] });
    expect(await actions.undoRevert(SID)).toEqual({ ok: true });
    expect(planner.clear).toHaveBeenCalledTimes(1);
    expect(mock.notifications[0]?.message).toBe(
      'Undoing the revert will overwrite your changes since the revert.',
    );
    expect(mock.notifications[0]?.items.slice(1)).toEqual(['Undo anyway']);
    mock.answer = (_message, items) => items[1];
    await actions.undoRevert(SID);
    expect(planner.clear).toHaveBeenCalledTimes(2);
  });

  it('Undo revert says how OpenCode refused it', async () => {
    const { planner, actions } = setup();
    planner.boundary.mockReturnValue('msg_3');
    planner.clear.mockResolvedValueOnce({
      ok: false,
      reason: 'rejected',
      message: 'gone',
    } as never);
    expect(errorOf(await actions.undoRevert(SID))).toBe('Undo revert not possible: gone');
    planner.blocked.mockReturnValue(true);
    expect(errorOf(await actions.undoRevert(SID))).toBe('Stop the agent first to revert.');
  });

  it('/undo stages one more message back, or says there is none', async () => {
    const { planner, actions } = setup();
    expect(await actions.undo(SID)).toEqual({ ok: false, error: 'There is no message to undo.' });
    planner.boundary.mockReturnValue('msg_1');
    expect(await actions.undo(SID)).toEqual({
      ok: false,
      error: 'There is no earlier message to undo.',
    });
    planner.undoTarget.mockReturnValue('msg_1');
    expect(await actions.undo(SID)).toEqual({ ok: true });
    expect(planner.stage).toHaveBeenCalledWith(SID, 'msg_1');
  });

  it('/redo stages one forward, past the last undoes the whole revert', async () => {
    const { planner, actions } = setup();
    expect(await actions.redo(SID)).toEqual({ ok: false, error: 'There is nothing to redo.' });
    planner.redoTarget.mockReturnValue({ kind: 'stage', id: 'msg_5' });
    expect(await actions.redo(SID)).toEqual({ ok: true });
    expect(planner.stage).toHaveBeenCalledWith(SID, 'msg_5');
    planner.boundary.mockReturnValue('msg_5');
    planner.redoTarget.mockReturnValue({ kind: 'clear' });
    expect(await actions.redo(SID)).toEqual({ ok: true });
    expect(planner.clear).toHaveBeenCalledWith(SID);
  });
});

describe('the files as the pre-checks see them', () => {
  let dir: string;
  let repo: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oc-revert-'));
    repo = join(dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'pkg', 'src'), { recursive: true });
    mkdirSync(join(dir, 'outside'));
    writeFileSync(join(dir, 'outside', 'secret.txt'), 'secret\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds the Git root above a folder, and none without one', async () => {
    const files = workspaceFiles(() => [repo]);
    expect(await files.root(join(repo, 'pkg', 'src'))).toBe(repo);
    expect(await files.root(join(dir, 'outside'))).toBeUndefined();
  });

  it('reads a file, a missing one, a link, and an editor’s unsaved text', async () => {
    writeFileSync(join(repo, 'pkg', 'src', 'a.ts'), '\uFEFFconst a = 1;\n');
    symlinkSync('a.ts', join(repo, 'pkg', 'src', 'link.ts'));
    writeFileSync(join(repo, 'b.ts'), 'on disk\n');
    mock.textDocuments = [
      {
        uri: Uri.file(join(repo, 'b.ts')),
        isDirty: true,
        isClosed: false,
        getText: () => 'unsaved\n',
      },
    ];
    const files = workspaceFiles(() => [repo]);
    expect(await files.read(repo, 'pkg/src/a.ts')).toEqual({
      state: 'text',
      text: '\uFEFFconst a = 1;\n',
      dirty: false,
    });
    expect(await files.read(repo, 'pkg/src/gone.ts')).toEqual({ state: 'missing' });
    expect(await files.read(repo, 'gone/deeper/x.ts')).toEqual({ state: 'missing' });
    expect(await files.read(repo, 'pkg/src/link.ts')).toEqual({ state: 'link', target: 'a.ts' });
    expect(await files.read(repo, 'b.ts')).toEqual({
      state: 'text',
      text: 'unsaved\n',
      dirty: true,
    });
    expect(await files.read(repo, 'pkg')).toEqual({ state: 'unreadable' });
  });

  it('counts an editor opened through a link, and a notebook, with unsaved changes (0, 1, n)', async () => {
    writeFileSync(join(repo, 'real.ts'), 'on disk\n');
    symlinkSync(join(repo, 'real.ts'), join(dir, 'alias.ts'));
    writeFileSync(join(repo, 'book.ipynb'), '{}\n');
    const files = workspaceFiles(() => [repo]);
    // 0: no editor.
    expect(await files.read(repo, 'real.ts')).toEqual({
      state: 'text',
      text: 'on disk\n',
      dirty: false,
    });
    // 1: the file opened through a link, with unsaved changes.
    mock.textDocuments = [
      {
        uri: Uri.file(join(dir, 'alias.ts')),
        isDirty: true,
        isClosed: false,
        getText: () => 'unsaved\n',
      },
    ];
    expect(await files.read(repo, 'real.ts')).toEqual({
      state: 'text',
      text: 'unsaved\n',
      dirty: true,
    });
    // n: a dirty notebook among clean editors.
    mock.textDocuments = [
      { uri: Uri.file(join(repo, 'real.ts')), isDirty: false, isClosed: false, getText: () => '' },
    ];
    mock.notebookDocuments = [
      { uri: Uri.file(join(repo, 'other.ipynb')), isDirty: true },
      { uri: Uri.file(join(repo, 'book.ipynb')), isDirty: true },
    ];
    expect(await files.read(repo, 'book.ipynb')).toMatchObject({ state: 'text', dirty: true });
    expect(await files.read(repo, 'real.ts')).toMatchObject({ dirty: false });
  });

  it('reads nothing outside the workspace folders, nor through a link out of them', async () => {
    symlinkSync(join(dir, 'outside'), join(repo, 'out'));
    const files = workspaceFiles(() => [repo]);
    expect(await files.read(repo, '../outside/secret.txt')).toEqual({ state: 'unreadable' });
    expect(await files.read(repo, 'out/secret.txt')).toEqual({ state: 'unreadable' });
    expect(await workspaceFiles(() => []).read(repo, 'b.ts')).toEqual({ state: 'unreadable' });
  });
});
