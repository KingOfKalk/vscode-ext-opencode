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
import { checkDetail, RevertActions, workspaceFiles } from '../../src/review/revertCommands';
import { mock, Uri } from './vscode-mock';

const SID = 'ses_r';
const CLEAN: PreCheck = { changed: [], unchecked: [], notRestored: [], snapshotsOff: false };
const names = (n: number) => Array.from({ length: n }, (_, index) => `src/f${String(index)}.ts`);

function setup() {
  const planner = {
    blocked: vi.fn(() => false),
    boundary: vi.fn((): string | undefined => undefined),
    targets: vi.fn((): RevertTarget[] => []),
    isTarget: vi.fn(() => true),
    undoTarget: vi.fn((): string | undefined => undefined),
    redoTarget: vi.fn(
      (): { kind: 'stage'; id: string } | { kind: 'clear' } | undefined => undefined,
    ),
    checkRevert: vi.fn(() => Promise.resolve(CLEAN)),
    checkUndo: vi.fn(() => Promise.resolve(CLEAN)),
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
    expect(planner.checkRevert).toHaveBeenCalledWith(SID, 'msg_3');
    expect(planner.stage).toHaveBeenCalledWith(SID, 'msg_3');
    expect(mock.notifications).toEqual([]);
    expect(log.info).toHaveBeenCalledWith('Reverted a session');
  });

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

  it('refuses while the session or a subagent works, before any check', async () => {
    const { planner, actions } = setup();
    planner.blocked.mockReturnValue(true);
    expect(await actions.revert(SID, 'msg_3')).toEqual({
      ok: false,
      error: 'Stop the agent first to revert.',
    });
    expect(planner.checkRevert).not.toHaveBeenCalled();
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

  it('reads nothing outside the workspace folders, nor through a link out of them', async () => {
    symlinkSync(join(dir, 'outside'), join(repo, 'out'));
    const files = workspaceFiles(() => [repo]);
    expect(await files.read(repo, '../outside/secret.txt')).toEqual({ state: 'unreadable' });
    expect(await files.read(repo, 'out/secret.txt')).toEqual({ state: 'unreadable' });
    expect(await workspaceFiles(() => []).read(repo, 'b.ts')).toEqual({ state: 'unreadable' });
  });
});
