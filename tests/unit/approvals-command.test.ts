// SPEC-PERM-09, FR-PERM-13 (#173, #137): `opencode.approvals.show` with the stand-in `vscode`, a
// real session store and real session grants, and a fake client: which project and sessions it
// lists, how entries show, removing one, the selected ones and all after a modal naming the count,
// progress, Cancel, a failure halfway, the list again afterwards, live updates, and logs without a
// pattern.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import type { Json } from '../../src/api/json';
import { COMMANDS } from '../../src/ids';
import type { Logger } from '../../src/log/logger';
import { MAX_SAVED } from '../../src/permissions/approvals';
import { registerApprovalsCommand } from '../../src/permissions/approvalsCommand';
import { SessionGrants } from '../../src/permissions/grants';
import type { SessionManager } from '../../src/sessions/manage';
import { registerManageCommands } from '../../src/sessions/manageCommands';
import { SessionStore } from '../../src/store/store';
import { type FakeQuickPick, mock, QuickPickItemKind } from './vscode-mock';

interface Item {
  label: string;
  description?: string;
  detail?: string;
  kind?: number;
  buttons?: unknown[];
  entry?: { kind: string; key: string };
  entries?: unknown[];
  key?: string;
  alwaysShow?: boolean;
}

const flush = async (times = 20) => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const saved = (i: number, project = 'prj_a', resource = `cmd${String(i)} *`): Json => ({
  id: `psv_${String(i).padStart(5, '0')}`,
  projectID: project,
  action: 'shell',
  resource,
  time: { created: Date.UTC(2026, 11, 6, 9, 41) + i, updated: 0 },
});

const SESSIONS: Json[] = [
  { id: 'ses_a', projectID: 'prj_a', title: 'Alpha', time: { created: 1, updated: 1 } },
  {
    id: 'ses_c',
    projectID: 'prj_a',
    parentID: 'ses_a',
    agent: 'explore',
    title: 'Child',
    time: { created: 2, updated: 2 },
  },
  { id: 'ses_b', title: '$(zap) Beta ‮', time: { created: 3, updated: 3 } },
];

const ev = (type: string, data: Json) => ({
  type,
  id: `evt_${type}`,
  created: 5,
  data,
  raw: {},
});

describe('opencode.approvals.show (SPEC-PERM-09)', () => {
  let store: SessionStore;
  let grants: SessionGrants;
  let lines: string[];
  let list: Json[];
  let client: ReturnType<typeof makeClient> | undefined;
  let savedApprovals: Mock<(projectID: string) => Promise<Json[]>>;
  let projectOf: Mock<(directory: string) => Promise<string | undefined>>;
  let fail: (id: string) => Error | undefined;
  let active: string | undefined;
  let disposables: { dispose(): void }[];

  /** A snapshot of the sessions: at the start, and a resync. */
  const resync = () =>
    store.applySnapshot({
      sessions: SESSIONS,
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });

  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    info: (message: string) => lines.push(`info ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };

  function makeClient() {
    let running = 0;
    const fake = {
      removed: [] as string[],
      most: 0,
      savedApprovals: (projectID: string) => savedApprovals(projectID),
      projectOf: (directory: string) => projectOf(directory),
      removeSavedApproval: async (id: string) => {
        fake.most = Math.max(fake.most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 0));
        running--;
        const error = fail(id);
        if (error) throw error;
        fake.removed.push(id);
        list = list.filter((entry) => entry.id !== id);
      },
    };
    return fake;
  }

  const run = (...args: unknown[]) => {
    const handler = mock.commands.get(COMMANDS.approvalsShow);
    if (!handler) throw new Error('not registered');
    return handler(...args) as Promise<void>;
  };

  const picks = () => mock.quickPickWidgets as FakeQuickPick<Item>[];
  const lastPick = () => {
    const pick = picks().at(-1);
    if (!pick) throw new Error('no Quick Pick');
    return pick;
  };
  const labels = (pick: FakeQuickPick<Item>) =>
    pick.items.map((item) =>
      item.kind === QuickPickItemKind.Separator ? `-- ${item.label}` : item.label,
    );
  const entries = (pick: FakeQuickPick<Item>) => pick.items.filter((item) => item.entry);
  /** The user answers the modal with `answer` (Remove, or nothing: Cancel). */
  const modal = (answer: 'Remove' | undefined) => {
    mock.answer = (message, items) => (items.includes('Remove') ? answer : undefined);
  };

  beforeEach(() => {
    mock.reset();
    lines = [];
    list = [saved(1), saved(2), saved(3, 'prj_b')];
    fail = () => undefined;
    active = undefined;
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    resync();
    let state: unknown = [
      { sessionID: 'ses_a', action: 'shell', patterns: ['npm test *'] },
      { sessionID: 'ses_c', action: 'read', patterns: ['*'] },
      { sessionID: 'ses_b', action: 'shell', patterns: ['$(x) ls *'] },
    ];
    grants = new SessionGrants({
      store,
      log,
      persist: {
        load: () => state,
        save: (all) => {
          state = all;
        },
      },
    });
    savedApprovals = vi.fn((projectID: string) =>
      Promise.resolve(list.filter((entry) => entry.projectID === projectID)),
    );
    projectOf = vi.fn((directory: string) =>
      Promise.resolve(directory === '/work' ? 'prj_a' : undefined),
    );
    client = makeClient();
    disposables = registerApprovalsCommand({
      store,
      grants,
      client: () => client,
      activeSessionID: () => active,
      rootFolder: () => '/work',
      log,
      language: () => 'en',
    });
  });

  afterEach(async () => {
    // What a removal does after its message (the list again) ends before the next test.
    vi.useRealTimers();
    await flush();
    for (const disposable of disposables) disposable.dispose();
    grants.dispose();
    vi.useRealTimers();
  });

  it('for a session: the saved approvals of its project, its grants and those of its subagents, each group counted', async () => {
    await run('ses_a');
    expect(savedApprovals).toHaveBeenCalledWith('prj_a');
    expect(projectOf).not.toHaveBeenCalled();
    const pick = lastPick();
    expect(pick.visible).toBe(true);
    expect(pick.canSelectMany).toBe(true);
    expect(pick.title).toBe('Saved approvals and session grants');
    expect(labels(pick)).toEqual([
      '-- Saved for this project (2)',
      'cmd2 *',
      'cmd1 *',
      '-- Allowed for this session: Alpha (1)',
      '$(close-all) Revoke the grant of Alpha',
      'npm test *',
      '-- Allowed for subagent explore: Child (1)',
      '$(close-all) Revoke the grant of Child',
      '$(warning) *',
    ]);
    const [first] = entries(pick);
    expect(first?.description).toBe('shell');
    expect(first?.detail).toMatch(/^Saved /);
    expect(entries(pick).every((item) => item.buttons?.length === 1)).toBe(true);
    expect(entries(pick).at(-1)?.detail).toBe('Allows every read request');
    // Counts and IDs only.
    expect(lines).toContain(
      'debug Listed 2 saved approvals of project prj_a (0 ignored, 0 not read)',
    );
  });

  it('without a session: the project of the workspace folder, and the grants of every session, escaped', async () => {
    await run();
    expect(projectOf).toHaveBeenCalledWith('/work');
    expect(labels(lastPick())).toEqual([
      '-- Saved for this project (2)',
      'cmd2 *',
      'cmd1 *',
      '-- Allowed for session: \\$(zap) Beta \\u{202E} (1)',
      '$(close-all) Revoke the grant of \\$(zap) Beta \\u{202E}',
      '\\$(x) ls *',
      '-- Allowed for session: Child (1)',
      '$(close-all) Revoke the grant of Child',
      '$(warning) *',
      '-- Allowed for session: Alpha (1)',
      '$(close-all) Revoke the grant of Alpha',
      'npm test *',
    ]);
  });

  it('takes the active chat editor when the argument is no known session', async () => {
    active = 'ses_b';
    await run({ id: 'ses_a' });
    expect(labels(lastPick())).toContain(
      '-- Allowed for this session: \\$(zap) Beta \\u{202E} (1)',
    );
    await run('ses_unknown');
    expect(picks()).toHaveLength(2);
  });

  describe('the entry "Saved approvals..." of the chat header menu (#178)', () => {
    /** The menu of the `...` button with its entry chosen: the command and ID it runs. */
    async function chooseInMenu(sessionID: string): Promise<void> {
      const manage = registerManageCommands({
        manager: {
          plan: (id: string) =>
            store.session(id) ? { title: id, children: 0, busy: false } : undefined,
        } as unknown as SessionManager,
        compact: () => Promise.resolve({ ok: true }),
        logger: log as unknown as Logger,
        rows: () => [],
        activeSessionID: () => undefined,
        selectedSessionID: () => undefined,
        closeChats: () => undefined,
      });
      disposables.push(...manage);
      mock.pick = (items) =>
        (items as { label: string }[]).find((item) => item.label.includes('Saved approvals...'));
      mock.executed.length = 0;
      await mock.commands.get(COMMANDS.sessionActions)?.(sessionID);
      // What VS Code does with the picked entry: runs its command with the session ID.
      expect(mock.executed).toEqual([[COMMANDS.approvalsShow, sessionID]]);
      await run(...(mock.executed[0]?.slice(1) ?? []));
    }

    it('opens the list for the session of the chat: its grants and the saved approvals of its project', async () => {
      await chooseInMenu('ses_a');
      expect(labels(lastPick())).toEqual([
        '-- Saved for this project (2)',
        'cmd2 *',
        'cmd1 *',
        '-- Allowed for this session: Alpha (1)',
        '$(close-all) Revoke the grant of Alpha',
        'npm test *',
        '-- Allowed for subagent explore: Child (1)',
        '$(close-all) Revoke the grant of Child',
        '$(warning) *',
      ]);
    });

    it('0, 1 and many grants, 0, 1 and many saved approvals: each group counted, no empty group', async () => {
      const cases = [0, 1, 30, 1000];
      for (const grantCount of cases) {
        for (const savedCount of cases) {
          for (const id of ['ses_a', 'ses_b', 'ses_c']) grants.revoke(id, grants.list(id));
          // At most 200 patterns per action: 1000 grants are five actions.
          for (let i = 0; i < grantCount; i += 200) {
            const batch = Array.from(
              { length: Math.min(200, grantCount - i) },
              (_, p) => `g${String(i + p)} *`,
            );
            expect(grants.grant('ses_a', `tool${String(i)}`, batch)).toEqual({ ok: true });
          }
          list = Array.from({ length: savedCount }, (_, i) => saved(i + 1));
          mock.notifications.length = 0;
          picks().length = 0;
          await chooseInMenu('ses_a');
          const name = `${String(grantCount)} grants, ${String(savedCount)} saved`;
          if (grantCount === 0 && savedCount === 0) {
            expect(picks(), name).toEqual([]);
            expect(mock.notifications.at(-1)?.message, name).toBe(
              'There are no saved approvals for this project and no session grants.',
            );
            continue;
          }
          const shown = labels(lastPick());
          expect(
            shown.filter((label) => label.startsWith('-- Saved')),
            name,
          ).toEqual(savedCount === 0 ? [] : [`-- Saved for this project (${String(savedCount)})`]);
          expect(
            shown.filter((label) => label.startsWith('-- Allowed')),
            name,
          ).toEqual(
            grantCount === 0 ? [] : [`-- Allowed for this session: Alpha (${String(grantCount)})`],
          );
          expect(entries(lastPick()), name).toHaveLength(savedCount + grantCount);
        }
      }
    });

    it('works without a connection: the warning, and the grants are still listed', async () => {
      client = undefined;
      await chooseInMenu('ses_a');
      expect(mock.notifications.at(-1)).toMatchObject({
        kind: 'warning',
        message: 'OpenCode is not connected: the saved approvals of the project are not listed.',
      });
      expect(labels(lastPick())).toEqual([
        '-- Allowed for this session: Alpha (1)',
        '$(close-all) Revoke the grant of Alpha',
        'npm test *',
        '-- Allowed for subagent explore: Child (1)',
        '$(close-all) Revoke the grant of Child',
        '$(warning) *',
      ]);
      expect(savedApprovals).not.toHaveBeenCalled();
    });
  });

  it('0 entries: says so and opens nothing; not connected: says that', async () => {
    list = [];
    for (const id of ['ses_a', 'ses_b', 'ses_c']) {
      grants.revoke(id, grants.list(id));
    }
    await run('ses_a');
    expect(picks()).toEqual([]);
    expect(mock.notifications.at(-1)).toMatchObject({
      kind: 'info',
      message: 'There are no saved approvals for this project and no session grants.',
    });
    client = undefined;
    await run('ses_a');
    expect(mock.notifications.at(-1)).toMatchObject({
      kind: 'warning',
      message: 'OpenCode is not connected: the saved approvals of the project are not listed.',
    });
  });

  it('a failed load is told with its type; the grants are still listed', async () => {
    savedApprovals.mockRejectedValueOnce(new OpenCodeError(500, 'UnknownError', 'boom', undefined));
    await run('ses_a');
    expect(mock.notifications.at(-1)).toMatchObject({
      kind: 'warning',
      message: 'The saved approvals of the project could not be loaded: boom (UnknownError)',
    });
    expect(labels(lastPick())[0]).toBe('-- Allowed for this session: Alpha (1)');
  });

  it('removes one with its button after a modal naming the count; then shows the list again', async () => {
    modal('Remove');
    await run('ses_a');
    const pick = lastPick();
    const [entry] = entries(pick);
    if (!entry) throw new Error('no entry');
    pick.triggerItemButton(entry, entry.buttons?.[0]);
    await flush();
    expect(pick.disposed).toBe(true);
    expect(mock.notifications[0]?.message).toBe('Remove 1 saved approval?');
    expect(mock.notifications[0]?.items).toEqual([
      {
        modal: true,
        detail:
          'The requests they allow ask again. Saved approvals are removed in OpenCode, for every session of the project.',
      },
      'Remove',
    ]);
    expect(client?.removed).toEqual(['psv_00002']);
    expect(mock.notifications.at(-1)).toMatchObject({ kind: 'info', message: '1 removed.' });
    expect(labels(lastPick())).toContain('-- Saved for this project (1)');
    expect(picks()).toHaveLength(2);
  });

  it('removes the selected ones: a saved approval and a grant', async () => {
    modal('Remove');
    await run('ses_a');
    const pick = lastPick();
    pick.selectedItems = entries(pick).filter((item) =>
      ['cmd1 *', 'npm test *'].includes(item.label),
    );
    pick.accept();
    await flush();
    expect(mock.notifications[0]?.message).toBe('Remove 1 saved approval and 1 session grant?');
    expect(client?.removed).toEqual(['psv_00001']);
    expect(grants.list('ses_a')).toEqual([]);
    expect(grants.list('ses_c')).toHaveLength(1);
    expect(mock.notifications.at(-1)?.message).toBe('2 removed.');
    // Enter without a selection removes nothing.
    lastPick().accept();
    await flush();
    expect(mock.notifications.at(-1)?.message).toBe('2 removed.');
  });

  it('Cancel in the modal removes nothing and shows the list again', async () => {
    modal(undefined);
    await run('ses_a');
    lastPick().triggerButton(lastPick().buttons[0]);
    await flush();
    expect(mock.notifications[0]?.message).toBe(
      'Remove all listed entries, also those the filter hides: 2 saved approvals and 2 session grants?',
    );
    expect(client?.removed).toEqual([]);
    expect(grants.list('ses_a')).toHaveLength(1);
    expect(picks()).toHaveLength(2);
    expect(lastPick().visible).toBe(true);
  });

  it('removes all of 2,000 saved approvals 4 at a time with progress; Cancel stops the rest and says so', async () => {
    list = Array.from({ length: 2000 }, (_, i) => saved(i));
    modal('Remove');
    await run('ses_a');
    const pick = lastPick();
    expect(labels(pick)[0]).toBe('-- Saved for this project (2000)');
    let calls = 0;
    if (!client) throw new Error('no client');
    const { removeSavedApproval: remove } = client;
    client.removeSavedApproval = async (id) => {
      if (++calls === 100) {
        const progress = mock.progress.at(-1);
        if (progress) progress.token.isCancellationRequested = true;
      }
      await remove(id);
    };
    pick.triggerButton(pick.buttons[0]);
    await vi.waitFor(
      () => {
        expect(mock.notifications.at(-1)?.message).toMatch(/ removed, /);
      },
      { timeout: 5000 },
    );
    expect(mock.notifications[0]?.message).toBe(
      'Remove all listed entries, also those the filter hides: 2000 saved approvals and 2 session grants?',
    );
    const progress = mock.progress[0];
    expect(progress?.options).toMatchObject({
      cancellable: true,
      title: 'Removing saved approvals',
    });
    expect(progress?.reports[0]).toEqual({ message: '1 of 2000', increment: 100 / 2000 });
    const removed = client.removed.length;
    expect(removed).toBeGreaterThanOrEqual(97);
    expect(removed).toBeLessThanOrEqual(103);
    expect(client.most).toBe(4);
    expect(mock.notifications.at(-1)?.message).toBe(
      `${String(removed + 2)} removed, 0 failed, ${String(2000 - removed)} not removed (cancelled).`,
    );
    expect(lines.join('\n')).not.toMatch(/cmd\d|npm test/);
  });

  it('a failure halfway: the others go on, the user is told "N removed, M failed", the log names the IDs', async () => {
    list = Array.from({ length: 30 }, (_, i) => saved(i));
    fail = (id) =>
      ['psv_00014', 'psv_00015'].includes(id)
        ? new OpenCodeError(500, 'UnknownError', 'boom', undefined)
        : undefined;
    modal('Remove');
    await run('ses_a');
    const pick = lastPick();
    pick.selectedItems = entries(pick).filter((item) => item.entry?.kind === 'saved');
    pick.accept();
    await vi.waitFor(
      () => {
        expect(mock.notifications.at(-1)?.message).toMatch(/ removed, /);
      },
      { timeout: 5000 },
    );
    expect(mock.notifications.at(-1)?.message).toBe('28 removed, 2 failed.');
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^info Removed 28 of 30 saved approvals of project prj_a; 2 failed, 0 cancelled \(psv_0001[45] UnknownError, psv_0001[45] UnknownError\)$/,
      ),
    );
    // The list shows the two that are left.
    await flush();
    expect(labels(lastPick())[0]).toBe('-- Saved for this project (2)');
  });

  describe('saved edit approvals: Show and Remove of the header warning (SPEC-PERM-06, #360)', () => {
    const edit = (i: number, action = 'edit', project = 'prj_a'): Json => ({
      ...(saved(i, project, `src/f${String(i)}.ts`) as Record<string, Json>),
      action,
    });
    let changedProjects: string[];
    const show = (...args: unknown[]) =>
      mock.commands.get(COMMANDS.sessionShowSavedEditApprovals)?.(...args) as Promise<void>;
    const remove = (...args: unknown[]) =>
      mock.commands.get(COMMANDS.sessionRemoveSavedEditApprovals)?.(...args) as Promise<void>;

    beforeEach(() => {
      for (const disposable of disposables) disposable.dispose();
      changedProjects = [];
      disposables = registerApprovalsCommand({
        store,
        grants,
        client: () => client,
        activeSessionID: () => active,
        rootFolder: () => '/work',
        log,
        language: () => 'en',
        savedChanged: (projectID) => changedProjects.push(projectID),
      });
    });

    it('Show lists only the saved approvals of the project that allow edits (a wildcard too), no session grants', async () => {
      list = [saved(1), edit(2), edit(3, '*'), edit(4, 'E*'), edit(5, 'edit', 'prj_b'), saved(6)];
      await show('ses_a');
      const pick = lastPick();
      expect(pick.title).toBe('Saved approvals that allow edits');
      expect(labels(pick)[0]).toBe('-- Saved for this project (3)');
      expect(entries(pick).map((item) => item.entry?.key)).toHaveLength(3);
      expect(labels(pick).join('\n')).not.toMatch(/Allowed for/);
    });

    it('Show with 0 edit approvals says so and opens nothing', async () => {
      list = [saved(1), saved(2)];
      await show('ses_a');
      expect(picks()).toEqual([]);
      expect(mock.notifications.at(-1)).toMatchObject({
        kind: 'info',
        message: 'There are no saved approvals for this project that allow edits.',
      });
    });

    it.each([1, 30])(
      'Remove reads the list again and removes all %i after a modal that names the count; the others stay',
      async (n) => {
        list = [saved(1), ...Array.from({ length: n }, (_, i) => edit(100 + i))];
        modal('Remove');
        await remove('ses_a');
        await vi.waitFor(
          () => {
            expect(mock.notifications.at(-1)?.message).toMatch(/ removed\./);
          },
          { timeout: 5000 },
        );
        expect(mock.notifications[0]?.message).toBe(
          n === 1 ? 'Remove 1 saved edit approval?' : `Remove ${String(n)} saved edit approvals?`,
        );
        expect(mock.notifications[0]?.items?.[0]).toMatchObject({ modal: true });
        expect(client?.removed).toHaveLength(n);
        expect(client?.most).toBeLessThanOrEqual(4);
        expect(list.map((entry) => entry.id)).toEqual([saved(1).id]);
        expect(mock.notifications.at(-1)?.message).toBe(`${String(n)} removed.`);
        expect(changedProjects).toEqual(['prj_a']);
        expect(picks()).toEqual([]);
        expect(lines.join('\n')).not.toMatch(/src\/f|cmd\d/);
      },
    );

    it('Remove of 2,000: one DELETE each, at most 4 at a time, with progress', async () => {
      list = Array.from({ length: 2000 }, (_, i) => edit(i));
      modal('Remove');
      await remove('ses_a');
      await vi.waitFor(
        () => {
          expect(mock.notifications.at(-1)?.message).toMatch(/ removed\./);
        },
        { timeout: 10_000 },
      );
      expect(mock.notifications[0]?.message).toBe('Remove 2000 saved edit approvals?');
      expect(client?.removed).toHaveLength(2000);
      expect(client?.most).toBe(4);
      expect(mock.progress[0]?.reports[0]).toEqual({ message: '1 of 2000', increment: 100 / 2000 });
    });

    it('a removal that partly fails: "N removed, M failed", the log names the IDs', async () => {
      list = Array.from({ length: 30 }, (_, i) => edit(i));
      fail = (id) =>
        id === 'psv_00007' ? new OpenCodeError(500, 'UnknownError', 'boom', undefined) : undefined;
      modal('Remove');
      await remove('ses_a');
      await vi.waitFor(
        () => {
          expect(mock.notifications.at(-1)?.message).toMatch(/ removed, /);
        },
        { timeout: 5000 },
      );
      expect(mock.notifications.at(-1)).toMatchObject({
        kind: 'warning',
        message: '29 removed, 1 failed.',
      });
      expect(lines).toContainEqual(
        'info Removed 29 of 30 saved approvals of project prj_a; 1 failed, 0 cancelled (psv_00007 UnknownError)',
      );
      expect(changedProjects).toEqual(['prj_a']);
    });

    it('Show and Remove count the same saved approvals: any action that matches `edit` (`edit *`, `* *`, 65 characters), shown cut (review 1)', async () => {
      const long = `e${'*'.repeat(64)}`;
      list = [
        saved(1),
        edit(2, 'edit *'),
        edit(3, '* *'),
        edit(4, long),
        edit(5, 'ed it'),
        edit(6, 'write *'),
      ];
      await show('ses_a');
      const pick = lastPick();
      expect(labels(pick)[0]).toBe('-- Saved for this project (3)');
      expect(entries(pick).map((item) => item.description)).toContain(`e${'*'.repeat(63)}…`);
      lastPick().hide();
      modal(undefined);
      await remove('ses_a');
      expect(mock.notifications.at(-1)?.message).toBe('Remove 3 saved edit approvals?');
    });

    it.each([
      [MAX_SAVED, false],
      [MAX_SAVED + 5, true],
    ])(
      'Remove with %i saved edit approvals: the modal says that more may remain only past the first 10,000 (review 1)',
      async (n, more) => {
        list = Array.from({ length: n }, (_, i) => edit(i));
        modal(undefined);
        await remove('ses_a');
        const last = mock.notifications.at(-1);
        expect(last?.message).toBe(`Remove ${String(MAX_SAVED)} saved edit approvals?`);
        const detail = (last?.items[0] as unknown as { detail?: string } | undefined)?.detail ?? '';
        expect(detail.startsWith('The requests they allow ask again.')).toBe(true);
        expect(detail.includes('more that allow edits may remain')).toBe(more);
        expect(client?.removed).toEqual([]);
      },
    );

    describe('more saved approvals than were read, none that allows edits among them (r2-m1 of #386, #387)', () => {
      const NONE_READ =
        'None of the saved approvals read for this project allows edits, but OpenCode has more that were not read: some of them may allow edits.';
      const NONE = 'There are no saved approvals for this project that allow edits.';

      it.each([
        [0, NONE],
        [1, NONE],
        [MAX_SAVED, NONE],
        [MAX_SAVED + 5, NONE_READ],
      ])(
        'Show and Remove with %i saved approvals of other tools say what is true',
        async (n, message) => {
          list = Array.from({ length: n }, (_, i) => saved(i));
          await show('ses_a');
          expect(picks()).toEqual([]);
          expect(mock.notifications.map((each) => each.message)).toEqual([message]);
          mock.notifications.length = 0;
          await remove('ses_a');
          expect(mock.notifications.map((each) => each.message)).toEqual([message]);
          expect(client?.removed).toEqual([]);
        },
      );

      it('the one edit approval past the first 10,000 is not read: Show and Remove claim no more than the header', async () => {
        list = [...Array.from({ length: MAX_SAVED }, (_, i) => saved(i)), edit(MAX_SAVED + 1)];
        await show('ses_a');
        await remove('ses_a');
        expect(mock.notifications.map((each) => each.message)).toEqual([NONE_READ, NONE_READ]);
        expect(client?.removed).toEqual([]);
      });
    });

    describe('the header of the list says what the warning says (M1 of the review of #387)', () => {
      const header = (pick: FakeQuickPick<Item>) => labels(pick)[0];

      it.each([
        // [entries, edit approvals at the front, label]
        [1, 1, '-- Saved for this project (1)'],
        [3, 2, '-- Saved for this project (2)'],
        [MAX_SAVED, 1, '-- Saved for this project (1)'],
        [
          MAX_SAVED + 5,
          1,
          `-- Saved for this project (1 among the first ${String(MAX_SAVED)} saved approvals)`,
        ],
        [
          MAX_SAVED + 5,
          MAX_SAVED,
          `-- Saved for this project (${String(MAX_SAVED)} among the first ${String(MAX_SAVED)} saved approvals)`,
        ],
      ])(
        'Show with %i saved approvals and %i edit approvals among the first 10,000',
        async (total, edits, label) => {
          list = Array.from({ length: total }, (_, i) => (i < edits ? edit(i) : saved(i)));
          await show('ses_a');
          expect(header(lastPick())).toBe(label);
        },
      );

      it('the general list too: the entries of the first 10,000, never a total built from the filtered count', async () => {
        list = Array.from({ length: MAX_SAVED + 5 }, (_, i) => saved(i));
        await run('ses_a');
        expect(header(lastPick())).toBe(
          `-- Saved for this project (${String(MAX_SAVED)} among the first ${String(MAX_SAVED)} saved approvals)`,
        );
        list = [saved(1), saved(2)];
        lastPick().hide();
        await run('ses_a');
        expect(header(lastPick())).toBe('-- Saved for this project (2)');
      });
    });

    describe('"more may remain" only for a removal of every listed entry (r2-n3 of #386, #387)', () => {
      const detailOf = () => {
        const modals = mock.notifications.filter((each) => each.message.startsWith('Remove '));
        const last = modals.at(-1);
        return (last?.items[0] as unknown as { detail?: string } | undefined)?.detail ?? '';
      };

      it('one entry of many removed from the list: the modal does not say it; Remove all and Remove do', async () => {
        list = Array.from({ length: MAX_SAVED + 5 }, (_, i) => edit(i));
        modal(undefined);
        await show('ses_a');
        const pick = lastPick();
        const entry = entries(pick)[0];
        if (!entry) throw new Error('no entry');
        pick.triggerItemButton(entry, entry.buttons?.[0]);
        await flush();
        expect(mock.notifications.map((each) => each.message)).toContain(
          'Remove 1 saved edit approval?',
        );
        expect(detailOf().includes('more that allow edits may remain')).toBe(false);
        // The title button takes every listed entry.
        mock.notifications.length = 0;
        const next = lastPick();
        next.triggerButton(next.buttons[0]);
        await flush();
        expect(detailOf().includes('more that allow edits may remain')).toBe(true);
        // Remove of the header.
        mock.notifications.length = 0;
        await remove('ses_a');
        expect(detailOf().includes('more that allow edits may remain')).toBe(true);
        expect(client?.removed).toEqual([]);
      });

      it('the only listed entry, with more not read: removing it removes every listed entry, so the modal says it', async () => {
        list = [...Array.from({ length: MAX_SAVED }, (_, i) => saved(i)), edit(MAX_SAVED + 1)];
        list.splice(3, 1, edit(3));
        modal(undefined);
        await show('ses_a');
        const pick = lastPick();
        expect(entries(pick)).toHaveLength(1);
        const entry = entries(pick)[0];
        if (!entry) throw new Error('no entry');
        pick.triggerItemButton(entry, entry.buttons?.[0]);
        await flush();
        expect(detailOf().includes('more that allow edits may remain')).toBe(true);
      });

      it('Enter with every listed entry selected shows the note; with one fewer it does not', async () => {
        list = Array.from({ length: MAX_SAVED + 5 }, (_, i) => edit(i));
        modal(undefined);
        await show('ses_a');
        let pick = lastPick();
        const all = entries(pick);
        expect(all).toHaveLength(MAX_SAVED);
        pick.selectedItems = all.slice(1);
        pick.accept();
        await flush();
        expect(mock.notifications.map((each) => each.message)).toContain(
          `Remove ${String(MAX_SAVED - 1)} saved edit approvals?`,
        );
        expect(detailOf().includes('more that allow edits may remain')).toBe(false);
        mock.notifications.length = 0;
        pick = lastPick();
        pick.selectedItems = entries(pick);
        pick.accept();
        await flush();
        expect(mock.notifications.map((each) => each.message)).toContain(
          `Remove ${String(MAX_SAVED)} saved edit approvals?`,
        );
        expect(detailOf().includes('more that allow edits may remain')).toBe(true);
      });

      it('without more saved approvals than were read: no note, for one entry or all', async () => {
        list = Array.from({ length: 3 }, (_, i) => edit(i));
        modal(undefined);
        await show('ses_a');
        const pick = lastPick();
        pick.triggerButton(pick.buttons[0]);
        await flush();
        expect(detailOf().includes('may remain')).toBe(false);
      });
    });

    it('a session with neither a project nor a folder has no project to name: no guess from the workspace folder (r2-n2 of #386, #387)', async () => {
      list = [edit(1)];
      await show('ses_b');
      await remove('ses_b');
      expect(projectOf).not.toHaveBeenCalled();
      expect(savedApprovals).not.toHaveBeenCalled();
      expect(picks()).toEqual([]);
      const SESSION =
        'The project of this session is not known: its saved approvals are not listed.';
      expect(mock.notifications.map((each) => each.message)).toEqual([SESSION, SESSION]);
      expect(client?.removed).toEqual([]);
      // The general list of that session: no guess either, only its grants (M3 of the review).
      mock.notifications.length = 0;
      await run('ses_b');
      expect(projectOf).not.toHaveBeenCalled();
      expect(mock.notifications.map((each) => each.message)).toEqual([SESSION]);
      expect(labels(lastPick())[0]).toBe(
        '-- Allowed for this session: \\$(zap) Beta \\u{202E} (1)',
      );
    });

    it('an empty folder is no folder: no lookup, no guess (N6 of the review)', async () => {
      store.applySnapshot({
        sessions: [
          ...SESSIONS,
          { id: 'ses_e', location: { directory: '' }, time: { created: 4, updated: 4 } },
        ],
        active: {},
        permissions: [],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      list = [edit(1)];
      await show('ses_e');
      expect(projectOf).not.toHaveBeenCalled();
      expect(savedApprovals).not.toHaveBeenCalled();
      expect(mock.notifications.map((each) => each.message)).toEqual([
        'The project of this session is not known: its saved approvals are not listed.',
      ]);
    });

    it('Cancel in the modal removes nothing; 0 edit approvals asks nothing; no session says where', async () => {
      list = [edit(1)];
      modal(undefined);
      await remove('ses_a');
      expect(mock.notifications[0]?.message).toBe('Remove 1 saved edit approval?');
      expect(client?.removed).toEqual([]);
      mock.notifications.length = 0;
      list = [saved(2)];
      await remove('ses_a');
      expect(mock.notifications.map((each) => each.message)).toEqual([
        'There are no saved approvals for this project that allow edits.',
      ]);
      mock.notifications.length = 0;
      await remove('ses_unknown');
      expect(mock.notifications.map((each) => each.message)).toEqual([
        'Open the chat editor of a session to remove its saved edit approvals.',
      ]);
      expect(client?.removed).toEqual([]);
    });

    it('a failed read removes nothing and says so; not connected says that', async () => {
      list = [edit(1)];
      savedApprovals.mockRejectedValueOnce(
        new OpenCodeError(500, 'UnknownError', 'boom', undefined),
      );
      await remove('ses_a');
      expect(mock.notifications.at(-1)).toMatchObject({
        kind: 'warning',
        message: 'The saved approvals of the project could not be loaded: boom (UnknownError)',
      });
      client = undefined;
      await remove('ses_a');
      expect(mock.notifications.at(-1)).toMatchObject({
        kind: 'warning',
        message: 'OpenCode is not connected: the saved approvals of the project are not listed.',
      });
      expect(list).toHaveLength(1);
    });
  });

  it('another client removed an entry meanwhile: it counts as removed', async () => {
    modal('Remove');
    await run('ses_a');
    list = list.filter((entry) => entry.id !== 'psv_00002');
    lastPick().triggerButton(lastPick().buttons[0]);
    await vi.waitFor(
      () => {
        expect(mock.notifications.at(-1)?.message).toBe('4 removed.');
      },
      { timeout: 5000 },
    );
  });

  it('while open: follows the grants, keeps the selection, and loads the saved ones again after an `always`', async () => {
    vi.useFakeTimers();
    await run('ses_a');
    const pick = lastPick();
    pick.selectedItems = entries(pick).filter((item) => item.label === 'cmd1 *');
    grants.grant('ses_a', 'shell', ['git status *']);
    expect(labels(pick)).toContain('-- Allowed for this session: Alpha (2)');
    expect(pick.selectedItems.map((item) => item.label)).toEqual(['cmd1 *']);
    list = [...list, saved(9)];
    const event = (type: string, data: Json) => ({
      type,
      id: `evt_${type}`,
      created: 5,
      data,
      raw: {},
    });
    store.applyEvent(
      event('permission.asked', {
        id: 'per_1',
        sessionID: 'ses_b',
        action: 'shell',
        resources: ['cmd9 x'],
        save: ['cmd9 *'],
      }),
    );
    store.applyEvent(
      event('permission.replied', { sessionID: 'ses_b', requestID: 'per_1', reply: 'always' }),
    );
    // Not at once: at most one reload a second.
    expect(labels(pick)[0]).toBe('-- Saved for this project (2)');
    await vi.advanceTimersByTimeAsync(1100);
    expect(labels(pick)[0]).toBe('-- Saved for this project (3)');
    expect(pick.selectedItems.map((item) => item.label)).toEqual(['cmd1 *']);
  });

  it('one list at a time: a second run replaces the first', async () => {
    await run('ses_a');
    await run('ses_a');
    expect(picks()[0]?.disposed).toBe(true);
    expect(picks()[1]?.visible).toBe(true);
  });

  it('revokes all grants of a session (#137): no item for 0 grants, one for 1, and 10,000 at once behind the modal', async () => {
    modal('Remove');
    grants.revoke('ses_c', grants.list('ses_c'));
    await run('ses_a');
    let pick = lastPick();
    const revokeItems = () => pick.items.filter((item) => item.label.includes('Revoke'));
    expect(revokeItems().map((item) => item.label)).toEqual([
      '$(close-all) Revoke the grant of Alpha',
    ]);
    expect(revokeItems()[0]?.alwaysShow).toBe(true);
    // 1: selected and Enter.
    pick.selectedItems = revokeItems();
    pick.accept();
    await flush();
    expect(mock.notifications[0]?.message).toBe('Remove 1 session grant?');
    expect(grants.list('ses_a')).toEqual([]);
    expect(client?.removed).toEqual([]);
    expect(mock.notifications.at(-1)?.message).toBe('1 removed.');
    // 10,000: 50 actions of 200 patterns, with the item's button.
    const patterns = Array.from({ length: 200 }, (_, p) => `p${String(p)}`);
    for (let a = 0; a < 50; a++) {
      expect(grants.grant('ses_a', `tool${String(a)}`, patterns)).toEqual({ ok: true });
    }
    await run('ses_a');
    pick = lastPick();
    expect(labels(pick)).toContain('-- Allowed for this session: Alpha (10000)');
    const [all] = revokeItems();
    if (!all) throw new Error('no item');
    expect(all.label).toBe('$(close-all) Revoke all 10000 grants of Alpha');
    pick.triggerItemButton(all, all.buttons?.[0]);
    await flush();
    expect(mock.notifications.at(-2)?.message).toBe('Remove 10000 session grants?');
    expect(mock.notifications.at(-1)?.message).toBe('10000 removed.');
    expect(grants.list('ses_a')).toEqual([]);
    expect(client?.removed).toEqual([]);
  });

  it('an unknown project, or one that is no plain ID: says so, asks for nothing, lists the grants', async () => {
    projectOf.mockResolvedValueOnce(undefined);
    await run();
    expect(savedApprovals).not.toHaveBeenCalled();
    expect(mock.notifications.at(-1)).toMatchObject({
      kind: 'warning',
      message: 'The project of this workspace is not known: its saved approvals are not listed.',
    });
    expect(labels(lastPick())[0]).toBe('-- Allowed for session: \\$(zap) Beta \\u{202E} (1)');
    projectOf.mockResolvedValueOnce('../prj a');
    await run();
    expect(savedApprovals).not.toHaveBeenCalled();
    expect(mock.notifications.at(-1)?.message).toBe(
      'The project of this workspace is not known: its saved approvals are not listed.',
    );
    expect(lines.join('\n')).not.toContain('../prj');
  });

  it('a server error in the warning: no link, no hidden character, at most 200 characters, a plain type', async () => {
    savedApprovals.mockRejectedValueOnce(
      new OpenCodeError(500, 'Bad\nType', `[x](command:y)\n\u202E${'a'.repeat(10_000)}`, undefined),
    );
    await run('ses_a');
    expect(mock.notifications.at(-1)?.message).toBe(
      `The saved approvals of the project could not be loaded: ［x］(command:y)\\n\\u{202E}${'a'.repeat(176)}… (Error)`,
    );
    expect(lines).toContain('warn Could not list the saved approvals: Error');
  });

  it('while a removal runs, from its modal on: no list opens, also one that was loading', async () => {
    let answer: (value: string | undefined) => void = () => undefined;
    mock.answer = (message, items) =>
      items.includes('Remove')
        ? new Promise<string | undefined>((resolve) => {
            answer = resolve;
          })
        : undefined;
    await run('ses_a');
    const first = lastPick();
    // A second list is loading when the removal starts.
    let loaded: (value: Json[]) => void = () => undefined;
    savedApprovals.mockImplementationOnce(
      () =>
        new Promise<Json[]>((resolve) => {
          loaded = resolve;
        }),
    );
    const loading = run('ses_a');
    first.triggerButton(first.buttons[0]);
    await flush();
    loaded([]);
    await loading;
    await run('ses_a');
    const busy = 'Saved approvals are being removed. Open the list again when that is done.';
    expect(mock.notifications.filter((note) => note.message === busy)).toHaveLength(2);
    expect(picks()).toHaveLength(1);
    answer('Remove');
    await vi.waitFor(
      () => {
        expect(mock.notifications.at(-1)?.message).toBe('4 removed.');
      },
      { timeout: 5000 },
    );
    await flush();
    await run('ses_a');
    expect(mock.notifications.at(-1)?.message).toBe(
      'There are no saved approvals for this project and no session grants.',
    );
  });

  it('while open: a resync reloads, a failed reload keeps the list, a stale reload is dropped', async () => {
    vi.useFakeTimers();
    await run('ses_a');
    const pick = lastPick();
    list = [...list, saved(7)];
    resync();
    await vi.advanceTimersByTimeAsync(1100);
    expect(labels(pick)[0]).toBe('-- Saved for this project (3)');
    // A failed reload: what is listed stays, nothing is said.
    savedApprovals.mockRejectedValueOnce(new Error('down'));
    list = [saved(8)];
    resync();
    await vi.advanceTimersByTimeAsync(1100);
    expect(labels(pick)[0]).toBe('-- Saved for this project (3)');
    expect(mock.notifications).toEqual([]);
    // A reload that ends after a later one is dropped.
    let late: (value: Json[]) => void = () => undefined;
    savedApprovals.mockImplementationOnce(
      () =>
        new Promise<Json[]>((resolve) => {
          late = resolve;
        }),
    );
    resync();
    await vi.advanceTimersByTimeAsync(1100);
    list = [saved(1), saved(2), saved(5), saved(6)];
    resync();
    await vi.advanceTimersByTimeAsync(1100);
    expect(labels(pick)[0]).toBe('-- Saved for this project (4)');
    late([saved(1)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(labels(pick)[0]).toBe('-- Saved for this project (4)');
  });

  it('a session that ends while the list is open loses its group', async () => {
    await run('ses_a');
    expect(labels(lastPick())).toContain('-- Allowed for subagent explore: Child (1)');
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_c' }));
    expect(labels(lastPick()).some((label) => label.includes('Child'))).toBe(false);
    expect(labels(lastPick())).toContain('-- Allowed for this session: Alpha (1)');
  });
});
