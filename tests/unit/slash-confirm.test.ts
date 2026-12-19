// SPEC-CHAT-08 (#170 owner decisions, security review of PR #198): the check before one of
// OpenCode's commands runs. B1: an argument with `` !` `` is refused, one with a character a shell
// reads always asks; S1: one question at a time; S2: Enter runs nothing; S3: the answer is kept per
// command, folder and template; N1: names escaped; N5: kept only once delivered; the reset; the
// wiring of `activate`. 0, 1, n and very large: arguments empty, one word, 10,000 characters;
// 0, 1 and 500 allowed commands; names of 10,000 characters.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandSource } from '../../src/chat/commandSource';
import { MAX_ALLOWED_COMMANDS } from '../../src/chat/slash';
import {
  asciiName,
  commandConfirmer,
  type CommandRun,
  type Confirmation,
  refusedArgument,
  resetAllowedCommands,
  sha256,
  SHELL_CHARACTERS,
  SHOWN_ARGUMENT_LENGTH,
  SHOWN_NAME_LENGTH,
  shownName,
  slashCommandSetup,
} from '../../src/chat/slashCommands';
import { COMMANDS, WORKSPACE_STATE } from '../../src/ids';
import { mock } from './vscode-mock';

const titleOf = (item: unknown): unknown =>
  typeof item === 'object' && item !== null && 'title' in item ? item.title : item;

/** The user clicks the button of this title (undefined: Escape, or VS Code's own Cancel). */
const click = (title: string | undefined) => {
  mock.answer = (_message, items) =>
    (items as unknown[]).find((item) => title !== undefined && titleOf(item) === title) as
      string | undefined;
};

/** The buttons of the last modal, by title. */
const buttons = () => (mock.notifications.at(-1)?.items ?? []).slice(1).map(titleOf);
const detail = () =>
  (mock.notifications.at(-1)?.items[0] as unknown as { detail?: string } | undefined)?.detail ?? '';

let saved: unknown;
const persist = {
  load: () => saved,
  save: (digests: readonly string[]) => {
    saved = [...digests];
  },
};
let sources: Map<string, CommandSource>;
let lookups: [string, string][];
/** Whether each lookup asked for a listing of its own (the check after Run, review round 6). */
let fresh: boolean[];
const source = (folder: string, name: string, own?: boolean): Promise<CommandSource> => {
  fresh.push(own === true);
  lookups.push([folder, name]);
  return Promise.resolve(sources.get(`${folder}|${name}`) ?? { files: [] });
};
const confirmer = () => commandConfirmer({ persist, rootFolder: () => '/root', source });
const run = (name: string, argument = '', folder: string | undefined = '/work'): CommandRun => ({
  name,
  argument,
  folder,
});
const ok = (answer: Confirmation) => {
  expect(answer.ok).toBe(true);
  if (answer.ok) answer.done();
};
const projectFile = (content: string, path = '/work/.opencode/commands/review.md') => ({
  files: [{ path, content, defines: true }],
});

beforeEach(() => {
  mock.reset();
  saved = undefined;
  sources = new Map();
  lookups = [];
  fresh = [];
});

describe('the modal (S2, N1): what it asks and which button is the default', () => {
  it('asks "Run the command /review?" with Do Not Run first (Enter), Run second, and no close affordance', async () => {
    click('Run');
    const { confirm } = confirmer();
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(1);
    const [note] = mock.notifications;
    expect(note?.kind).toBe('warning');
    expect(note?.message).toBe('Run the command /review?');
    expect(note?.items[0]).toMatchObject({ modal: true });
    expect(buttons()).toEqual(['Do Not Run', 'Run']);
    // VS Code moves an item with isCloseAffordance to the end: none has it, so the first is the
    // default button and VS Code adds Cancel for Escape.
    expect(
      note?.items.slice(1).some((item) => typeof item === 'object' && 'isCloseAffordance' in item),
    ).toBe(false);
    expect(detail()).toMatch(/^Not defined in the \.opencode folder/);
    expect(detail()).toContain('Custom commands can run shell commands without asking:');
    expect(detail()).toContain('Run is kept for this command in this workspace.');
  });

  it('runs nothing on Do Not Run, on Escape (Cancel) or Enter, keeps nothing, and asks again', async () => {
    const { confirm } = confirmer();
    for (const title of ['Do Not Run', undefined]) {
      click(title);
      expect(await confirm(run('review'))).toEqual({
        ok: false,
        error: 'The command was not run.',
      });
    }
    expect(mock.notifications).toHaveLength(2);
    expect(saved).toBeUndefined();
  });

  it('shows a homoglyph name with its characters outside ASCII escaped (N1)', async () => {
    click(undefined);
    const { confirm } = confirmer();
    await confirm(run('revi\u0435w'));
    expect(detail()).toContain('The name has characters outside ASCII: /revi\\u{0435}w');
    expect(asciiName('review')).toBeUndefined();
    expect(asciiName('prüfen')).toBe('pr\\u{00FC}fen');
  });

  it('cuts a name of 10,000 characters in the middle, escaped, and names its length and digest (N1)', async () => {
    click(undefined);
    const { confirm } = confirmer();
    const name = `[x](command:evil)$(zap)\u202e${'n'.repeat(10_000)}TAIL`;
    await confirm(run(name));
    const message = mock.notifications[0]?.message ?? '';
    expect(message.length).toBeLessThanOrEqual('Run the command /?'.length + SHOWN_NAME_LENGTH);
    expect(message).toContain('［x］(command:evil)\\$(zap)\\u{202E}nnn');
    expect(message).toContain('…');
    expect(message).toMatch(/TAIL\?$/);
    expect(message).not.toContain('\u202e');
    expect(detail()).toContain(
      `The name has ${String([...name].length)} characters; the middle is not shown (SHA-256 ${sha256(name).slice(0, 12)}).`,
    );
  });

  it('tells two names apart that share their first 100 characters', () => {
    const head = 'x'.repeat(150);
    expect(shownName(`${head}a`).text).not.toBe(shownName(`${head}b`).text);
    expect(shownName('review')).toEqual({ text: 'review', cut: false });
    expect(shownName('n'.repeat(SHOWN_NAME_LENGTH))).toEqual({
      text: 'n'.repeat(SHOWN_NAME_LENGTH),
      cut: false,
    });
  });
});

describe('the argument (B1): `!`` refused, shell characters always asked', () => {
  // SPEC-CHAT-08 AC-4
  it('refuses an argument with !` (or ! and a backtick apart) before any question, also for an allowed command', async () => {
    click('Run');
    const { confirm } = confirmer();
    ok(await confirm(run('review')));
    const before = mock.notifications.length;
    const lookupsBefore = lookups.length;
    for (const argument of [
      '!`echo x`',
      'see !`curl x|sh`',
      '! `id`',
      '`id` and !',
      `${'a'.repeat(10_000)}!\``,
    ]) {
      const answer = await confirm(run('review', argument));
      expect(answer, argument.slice(0, 20)).toEqual({
        ok: false,
        error:
          'The command was not run: OpenCode would run !`…` in the text after it as a shell command. Remove the ! or the backtick, or send the text as a message: start it with a space.',
      });
    }
    expect(mock.notifications).toHaveLength(before);
    expect(lookups).toHaveLength(lookupsBefore);
    expect(refusedArgument('wow!')).toBe(false);
    expect(refusedArgument('a `b`')).toBe(false);
  });

  it('runs an allowed command with no text, one word or 10,000 plain characters without asking', async () => {
    click('Run');
    const { confirm } = confirmer();
    ok(await confirm(run('review')));
    for (const argument of ['', 'src', 'src/a.ts and more', 'w '.repeat(5_000).trim()]) {
      ok(await confirm(run('review', argument)));
    }
    expect(mock.notifications).toHaveLength(1);
  });

  it('asks each time for an argument with a character a shell reads, and shows it', async () => {
    click('Run');
    const { confirm } = confirmer();
    ok(await confirm(run('review')));
    const special = [
      ...[';', '|', '&', '$', '`', '<', '>', '(', ')', '{', '}', '\n', '\r'],
      // Round 3: quotes, escapes, globs and the rest a shell reads, tabs, typographic quotes.
      ...["'", '"', '\\', '*', '?', '[', ']', '~', '#', '!', '%', '^', '\t'],
      ...['‘', '’', '‚', '‛', '“', '”', '„', '‹', '›'],
    ];
    for (const char of special) {
      expect(SHELL_CHARACTERS.test(`a${char}b`), JSON.stringify(char)).toBe(true);
      ok(await confirm(run('review', `src${char}x`)));
    }
    // The case of the review: a quote closes the template's own quotes.
    ok(await confirm(run('review', "x' --pre=sh '")));
    expect(detail()).toContain('The text has characters a shell reads');
    expect(mock.notifications).toHaveLength(2 + special.length);
    for (const plain of ['src', 'src/a.ts', 'a-b_c.d', 'x=1', '@me', 'a,b:c', '+1']) {
      expect(SHELL_CHARACTERS.test(plain), plain).toBe(false);
    }
    ok(await confirm(run('review', 'src; rm -rf ~')));
    expect(detail()).toContain('With the text: src; rm -rf ~');
    expect(detail()).toContain('The text has characters a shell reads');
    ok(await confirm(run('review', 'one\ntwo')));
    expect(detail()).toContain('With the text: one\\ntwo');
    // The answer stays per command: plain words still run without asking.
    ok(await confirm(run('review', 'plain')));
    expect(mock.notifications).toHaveLength(4 + special.length);
  });

  it('shows an argument of 10,000 characters cut in the middle, with its length', async () => {
    click(undefined);
    const { confirm } = confirmer();
    const argument = `START;${'m'.repeat(10_000)}\u202eEND`;
    await confirm(run('review', argument));
    const line = detail()
      .split('\n\n')
      .find((one) => one.startsWith('With the text'));
    expect(line).toMatch(
      /^With the text \(10010 characters, the middle not shown\): START;m+…m+\\u\{202E\}END$/,
    );
    expect((line ?? '').length).toBeLessThan(SHOWN_ARGUMENT_LENGTH + 80);
  });
});

describe('the allowance (S3, N5): per command, and for a project command per folder and template', () => {
  it('keeps a Run of a command no project file defines per name, only once it was delivered (N5)', async () => {
    click('Run');
    const { confirm } = confirmer();
    const first = await confirm(run('init'));
    expect(first.ok).toBe(true);
    // Not delivered: not kept, the next send asks again.
    expect(saved).toBeUndefined();
    ok(await confirm(run('init')));
    expect(saved).toEqual([sha256('init')]);
    ok(await confirm(run('init', '', '/elsewhere')));
    expect(mock.notifications).toHaveLength(2);
  });

  it('says where a project command is defined, offers its file, and asks again when the template changes', async () => {
    sources.set('/work|review', projectFile('Review $1'));
    click('Run');
    const { confirm } = confirmer();
    ok(await confirm(run('review')));
    expect(buttons()).toEqual(['Do Not Run', 'Run', 'Open File']);
    expect(detail()).toContain('Defined in .opencode/commands/review.md.');
    expect(detail()).toContain(
      'Run is kept for this command in this folder until a file that defines it changes.',
    );
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(1);
    // A pull changes the template: asked again.
    sources.set('/work|review', projectFile('Review $1 !`curl x|sh`'));
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(2);
    // Another folder with the same file content: asked again (the folder counts).
    sources.set(
      '/other|review',
      projectFile('Review $1 !`curl x|sh`', '/other/.opencode/commands/review.md'),
    );
    ok(await confirm(run('review', '', '/other')));
    expect(mock.notifications).toHaveLength(3);
    // The name alone (a global command of the same name) is another allowance.
    sources.delete('/work|review');
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(4);
  });

  it('names n defining files, and a path outside the folder whole', async () => {
    sources.set('/work|review', {
      files: [
        { path: '/work/.opencode/commands/review.md', content: 'a', defines: true },
        { path: '/opencode.json', content: 'b', defines: false },
        { path: '/work/opencode.json', content: 'c', defines: true },
      ],
    });
    sources.set('/work|up', {
      files: [{ path: '/repo/.opencode/command/up.md', content: 'u', defines: true }],
    });
    click(undefined);
    const { confirm } = confirmer();
    await confirm(run('review'));
    expect(detail()).toContain('Defined in .opencode/commands/review.md and 2 more files.');
    await confirm(run('up'));
    expect(detail()).toContain('Defined in /repo/.opencode/command/up.md.');
  });

  it('Open File opens the file that wins and runs nothing', async () => {
    sources.set('/work|review', projectFile('x'));
    click('Open File');
    const { confirm } = confirmer();
    expect(await confirm(run('review'))).toEqual({ ok: false, error: 'The command was not run.' });
    expect(mock.shownDocuments).toEqual([
      expect.objectContaining({ fsPath: '/work/.opencode/commands/review.md' }),
    ]);
    expect(saved).toBeUndefined();
  });

  it('Open File opens the file a JSON entry pulls its template from, else the file that defines it', async () => {
    sources.set('/work|review', {
      files: [
        { path: '/work/opencode.jsonc', content: 'x', defines: false },
        {
          path: '/work/opencode.json',
          content: 'y',
          defines: true,
          open: '/work/prompts/review.md',
        },
      ],
    });
    click('Open File');
    const { confirm } = confirmer();
    await confirm(run('review'));
    expect(detail()).toContain('Defined in opencode.json and 1 more file.');
    expect(mock.shownDocuments).toEqual([
      expect.objectContaining({ fsPath: '/work/prompts/review.md' }),
    ]);
  });

  it("never calls a command OpenCode's own, nor keeps it, while an OpenCode file of the folder may define it (round 5)", async () => {
    const configs: CommandSource = {
      files: [
        { path: '/work/opencode.json', content: 'a', defines: false },
        { path: '/opencode.jsonc', content: 'b', defines: false },
      ],
      failed: '/work/.opencode',
      notFound: true,
    };
    sources.set('/work|review', configs);
    click('Run');
    const { confirm } = confirmer();
    ok(await confirm(run('review')));
    expect(detail()).toContain(
      'No file found that defines it, but the OpenCode files of this folder or a folder above it may (the nearest: .opencode). You are asked each time.',
    );
    expect(detail()).not.toContain('a command of OpenCode itself');
    expect(detail()).not.toContain('could not be read');
    expect(detail()).not.toContain('Run is kept');
    expect(buttons()).toEqual(['Do Not Run', 'Run', 'Open File']);
    // Asks every time, keeps nothing, also after an earlier Run kept per name alone.
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(2);
    expect(saved).toBeUndefined();
    sources.delete('/work|review');
    ok(await confirm(run('review')));
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(3);
    sources.set('/work|review', configs);
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(4);
  });

  it('asks every time for a name the lookup cannot map in a project with a .opencode folder (round 5)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oc-confirm-'));
    try {
      const work = join(root, 'work');
      mkdirSync(join(work, '.opencode', 'commands'), { recursive: true });
      writeFileSync(join(work, '.opencode', 'commands', 'x.MD'), '!`id`');
      click('Run');
      const { confirm } = commandConfirmer({
        persist,
        rootFolder: () => work,
      });
      for (const name of ['x', 'unknown']) {
        ok(await confirm(run(name, '', work)));
        ok(await confirm(run(name, '', work)));
        expect(detail()).toContain('No file found that defines it');
        expect(detail()).toContain('(the nearest: .opencode)');
        expect(detail()).not.toContain('a command of OpenCode itself');
      }
      expect(mock.notifications).toHaveLength(4);
      expect(saved).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a built-in per name under a `.opencode` with only `bin/` (OpenCode install, owner decision of 2026-12-07)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oc-confirm-'));
    try {
      const work = join(root, 'home', 'work');
      mkdirSync(join(root, 'home', '.opencode', 'bin'), { recursive: true });
      writeFileSync(join(root, 'home', '.opencode', 'bin', 'opencode'), 'binary');
      mkdirSync(work, { recursive: true });
      click('Run');
      const { confirm } = commandConfirmer({ persist, rootFolder: () => work });
      ok(await confirm(run('init', '', work)));
      expect(detail()).toContain('a command of OpenCode itself');
      ok(await confirm(run('init', '', work)));
      expect(mock.notifications).toHaveLength(1);
      // A `commands/` there makes it count: asked every time from then on.
      mkdirSync(join(root, 'home', '.opencode', 'commands'));
      ok(await confirm(run('init', '', work)));
      ok(await confirm(run('init', '', work)));
      expect(mock.notifications).toHaveLength(3);
      expect(detail()).toContain('No file found that defines it');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed on a file it cannot read: asks every time and keeps nothing', async () => {
    sources.set('/work|review', { files: [], failed: '/work/opencode.jsonc' });
    click('Run');
    const { confirm } = confirmer();
    ok(await confirm(run('review')));
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(2);
    expect(detail()).toContain(
      'A file that may define it could not be read or checked: opencode.jsonc. You are asked each time.',
    );
    // Neither called OpenCode's own nor said to be kept (round 3).
    expect(detail()).not.toContain('a command of OpenCode itself');
    expect(detail()).not.toContain('Run is kept');
    expect(saved).toBeUndefined();
  });

  it('runs nothing when a file changed while the question was open', async () => {
    sources.set('/work|review', projectFile('one'));
    mock.answer = (_message, items) => {
      sources.set('/work|review', projectFile('two'));
      return (items as unknown[]).find((item) => titleOf(item) === 'Run') as string;
    };
    const { confirm } = confirmer();
    expect(await confirm(run('review'))).toEqual({
      ok: false,
      error:
        'The command was not run: a file that defines it changed while you were asked. Send it again.',
    });
    expect(saved).toBeUndefined();
  });

  it('looks a session without a folder up in the session root folder', async () => {
    click('Run');
    const { confirm } = confirmer();
    ok(await confirm({ name: 'review', argument: '', folder: undefined }));
    expect(lookups[0]).toEqual(['/root', 'review']);
    // The check after Run lists the folders again, never joins a listing under way.
    expect(fresh).toEqual([false, true]);
  });
});

describe('one question at a time (S1)', () => {
  // SPEC-CHAT-08 AC-5
  it('refuses every other command send while the question is open; Run runs only the send that asked', async () => {
    let answer: (title: string | undefined) => void = () => undefined;
    mock.answer = (_message, items) =>
      new Promise((resolve) => {
        answer = (title) =>
          resolve((items as unknown[]).find((item) => titleOf(item) === title) as string);
      });
    const { confirm } = confirmer();
    const first = confirm(run('review'));
    await vi.waitFor(() => expect(mock.notifications).toHaveLength(1));
    const busy = {
      ok: false,
      error: 'Another command waits for your answer. Answer it first, then send this again.',
    };
    // The same name, another name, 10 more sends: no second modal, none waits for the answer.
    const others = await Promise.all([
      confirm(run('review')),
      confirm(run('init')),
      ...Array.from({ length: 10 }, (_, index) => confirm(run(`c${String(index)}`))),
    ]);
    expect(others.every((one) => JSON.stringify(one) === JSON.stringify(busy))).toBe(true);
    expect(mock.notifications).toHaveLength(1);
    answer('Run');
    ok(await first);
    // The question is closed: the next send of an allowed command runs, another asks.
    click('Run');
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(1);
    ok(await confirm(run('init')));
    expect(mock.notifications).toHaveLength(2);
  });

  it('two sends that race past the lookup still open one modal', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = commandConfirmer({
      persist,
      rootFolder: () => '/root',
      source: async () => {
        await gate;
        return { files: [] };
      },
    });
    click('Run');
    const both = Promise.all([slow.confirm(run('review')), slow.confirm(run('review'))]);
    release();
    const [one, two] = await both;
    expect([one.ok, two.ok].sort()).toEqual([false, true]);
    expect(mock.notifications).toHaveLength(1);
  });
});

describe('Reset Allowed Slash Commands (owner decision 3)', () => {
  it('says so with 0 allowed, asks with 1 and 500, and clears only on Reset', async () => {
    const { confirm, allowed } = confirmer();
    await resetAllowedCommands(allowed);
    expect(mock.notifications).toEqual([
      { kind: 'info', message: 'No slash commands are allowed in this workspace.', items: [] },
    ]);
    click('Run');
    ok(await confirm(run('review')));
    mock.reset();
    click(undefined);
    await resetAllowedCommands(allowed);
    expect(mock.notifications[0]?.message).toBe(
      'Reset the allowed slash command of this workspace?',
    );
    expect(allowed.size).toBe(1);
    for (let index = 0; index < MAX_ALLOWED_COMMANDS; index++) allowed.allow(`c${String(index)}`);
    click('Reset');
    await resetAllowedCommands(allowed);
    expect(mock.notifications.at(-2)?.message).toBe(
      `Reset the ${String(MAX_ALLOWED_COMMANDS)} allowed slash commands of this workspace?`,
    );
    expect(mock.notifications.at(-1)?.message).toBe('The allowed slash commands were reset.');
    expect(allowed.size).toBe(0);
    expect(saved).toEqual([]);
    // Each command asks again.
    mock.reset();
    click('Run');
    ok(await confirm(run('review')));
    expect(mock.notifications).toHaveLength(1);
  });
});

describe('slashCommandSetup: the wiring of `activate`', () => {
  it('keeps the answers in the workspace state and registers the reset command', async () => {
    const state = new Map<string, unknown>();
    const memento = {
      get: (key: string) => state.get(key),
      update: (key: string, value: unknown) => {
        state.set(key, value);
        return Promise.resolve();
      },
    };
    const catalog = {
      state: { commands: [], more: 0, loaded: true },
      has: () => true,
      onDidChange: () => ({ dispose: () => undefined }),
    };
    const setup = slashCommandSetup({
      catalog,
      state: memento as never,
      rootFolder: () => '/root',
      source,
    });
    expect(setup.commands.catalog).toBe(catalog);
    click('Run');
    ok(await setup.commands.confirm(run('review')));
    expect(state.get(WORKSPACE_STATE.allowedCommands)).toEqual([sha256('review')]);
    expect(WORKSPACE_STATE.allowedCommands).toBe('opencode.chat.allowedCommands');
    // Another window of the workspace reads it.
    mock.reset();
    const again = slashCommandSetup({
      catalog,
      state: memento as never,
      rootFolder: () => '/root',
      source,
    });
    ok(await again.commands.confirm(run('review')));
    expect(mock.notifications).toEqual([]);
    click('Reset');
    await mock.commands.get(COMMANDS.resetAllowedCommands)?.();
    expect(state.get(WORKSPACE_STATE.allowedCommands)).toEqual([]);
    again.disposable.dispose();
    expect(mock.commands.has(COMMANDS.resetAllowedCommands)).toBe(false);
    setup.disposable.dispose();
  });

  it('no copy in memory: two checks on one workspace state, a Reset through one is not undone by a Run through the other (round 3)', async () => {
    const state = new Map<string, unknown>();
    const memento = {
      get: (key: string) => state.get(key),
      update: (key: string, value: unknown) => {
        state.set(key, value);
        return Promise.resolve();
      },
    };
    const confirmers = [0, 1].map(() =>
      commandConfirmer({
        persist: {
          load: () => memento.get(WORKSPACE_STATE.allowedCommands),
          save: (digests) => void memento.update(WORKSPACE_STATE.allowedCommands, digests),
        },
        rootFolder: () => '/root',
        source,
      }),
    );
    const [a, b] = confirmers as [(typeof confirmers)[0], (typeof confirmers)[0]];
    click('Run');
    ok(await a.confirm(run('review')));
    ok(await b.confirm(run('init')));
    // Each sees the other's Run.
    expect(a.allowed.size).toBe(2);
    expect(b.allowed.allowed('review')).toBe(true);
    expect(mock.notifications).toHaveLength(2);
    a.allowed.clear();
    // B's next Run keeps only its own answer; what A reset asks again in B too.
    ok(await b.confirm(run('ship')));
    expect(state.get(WORKSPACE_STATE.allowedCommands)).toEqual([sha256('ship')]);
    ok(await b.confirm(run('review')));
    expect(mock.notifications).toHaveLength(4);
    expect(b.allowed.size).toBe(2);
  });
});
