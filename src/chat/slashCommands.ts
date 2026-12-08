// The question before one of OpenCode's commands runs (SPEC-CHAT-08, #170, owner decisions of
// 2026-12-06 and the security review of PR #198): a command's template can run shell commands
// (`` !`cmd` ``) while OpenCode renders it, without a permission request, even under `shell: ask`
// or `deny` (probe P4), and `GET /api/command` does not say whether a command is OpenCode's own or
// one of the project, the configuration or a plugin (a project's `review.md` replaces the built-in
// `review`). So every one of OpenCode's commands is asked for; the extension's own (`/new`,
// `/compact`, `/models`, `/agents`) never reach OpenCode and run without it.
//
// - The argument is part of the template: OpenCode puts it into `$ARGUMENTS` and `$1`… (or appends
//   it) and only then runs every `` !`…` `` of the result (`evaluateTemplate` of OpenCode 2.4.1,
//   `packages/core/src/config/plugin/command.ts`). An argument with `` !` `` would be a shell
//   command of its own: it is refused before any question. One with a character a shell reads
//   (`SHELL_CHARACTERS`: operators, quotes, escapes, globs) can change a shell command of the
//   template (`` !`git diff $ARGUMENTS` ``): it is always asked for, with the argument shown. Known
//   limit: plain words still reach such a shell command, as options too (`--pre=sh`).
// - A Run is kept per command name, the session folder and the content of the files that count
//   (`commandSource.ts`): a template changed later asks again. Per name alone only when the walk
//   has no `.opencode` folder and no `opencode.json(c)`; with one and no file that defines the
//   name, or with a file that cannot be checked, nothing is kept. Kept only once the command was
//   delivered.
// - One question at a time per window: while it is open, every other command send is refused.
import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { COMMANDS, WORKSPACE_STATE } from '../ids';
import { plural } from '../plural';
import { notifyText } from '../ui/safeText';
import { type CommandSource, commandSource, fileReader, shownPath } from './commandSource';
import type { SlashCommands } from './editors';
import { AllowedCommands, type AllowedPersistence } from './slash';

const t = vscode.l10n.t;

/** The modal shows at most this many characters of a command's name; the middle is cut with "…". */
export const SHOWN_NAME_LENGTH = 100;
/** The modal shows at most this many characters of an argument; the middle is cut with "…". */
export const SHOWN_ARGUMENT_LENGTH = 500;

/** A SHA-256 of a text, in hex. */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * An argument with `` !` `` is refused (OpenCode's pattern is `` /!`[^`]+`/ ``; the looser one is
 * safer), and so is one with `!` and a backtick apart: `$1$2` of a template joins two words
 * without the space between them (`` ! `id` ``).
 */
export function refusedArgument(argument: string): boolean {
  return argument.includes('!`') || (argument.includes('!') && argument.includes('`'));
}

/**
 * The characters a shell reads (operators, quotes, escapes, globs, `~`, `#`, `!`, `%`, `^`), tabs,
 * line breaks, and typographic quotes: PowerShell reads `‘ ’ ‚ ‛` as single quotes and `“ ” „` as
 * double quotes, and a text copied from a document may have them, or `‹ ›`, for plain ones. An
 * argument with one is always asked for.
 */
export const SHELL_CHARACTERS =
  /[;|&$`<>(){}'"\\*?[\]~#!%^\t\n\r\u0085\u2028\u2029\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u2039\u203A]/;

/** What a command send asks for. */
export interface CommandRun {
  /** The command's name, without the slash. */
  name: string;
  /** The text after it (its argument), trimmed; may be empty. */
  argument: string;
  /** The session's folder (`location.directory`), where OpenCode runs the command. */
  folder: string | undefined;
}

/** The answer: run it, and `done()` once it was delivered (keeps a Run), or not, and why. */
export type Confirmation = { ok: true; done: () => void } | { ok: false; error: string };

export interface ConfirmerOptions {
  persist: AllowedPersistence;
  /** The session root folder: the folder of a session that names none. */
  rootFolder: () => string;
  /** Overrides for the tests. */
  source?: (folder: string, name: string, fresh?: boolean) => Promise<CommandSource>;
}

/** Shown pieces cut in the middle (`head…tail`) to at most `max` characters, never in a piece. */
function middleCut(pieces: readonly string[], max: number): { text: string; cut: boolean } {
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0);
  if (total <= max) return { text: pieces.join(''), cut: false };
  const room = max - 1;
  let head = '';
  let at = 0;
  for (; at < pieces.length; at++) {
    const piece = pieces[at] ?? '';
    if (head.length + piece.length > Math.ceil(room / 2)) break;
    head += piece;
  }
  let tail = '';
  for (let back = pieces.length - 1; back > at; back--) {
    const piece = pieces[back] ?? '';
    if (head.length + tail.length + piece.length > room) break;
    tail = piece + tail;
  }
  return { text: `${head}…${tail}`, cut: true };
}

/** `$(` (an icon) or one code point. */
const TOKENS = /\$\(|[\s\S]/gu;

/** Text from outside as pieces a modal shows: hidden characters escaped, no link, no icon. */
const piecesOf = (text: string): string[] =>
  [...text.matchAll(TOKENS)].map((match) => notifyText(match[0], 16));

/** A command name for the modal: hidden characters escaped, cut in the middle past `max`. */
export function shownName(name: string, max = SHOWN_NAME_LENGTH): { text: string; cut: boolean } {
  return middleCut(piecesOf(name), max);
}

/**
 * A name with every character outside printable ASCII as `\u{…}`, so that a homoglyph (`reviеw`
 * with a Cyrillic `е`) shows as one; undefined if it has none.
 */
export function asciiName(name: string, max = SHOWN_NAME_LENGTH): string | undefined {
  if (/^[\x21-\x7e]*$/.test(name)) return undefined;
  const pieces = [...name].map((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code >= 0x21 && code <= 0x7e
      ? notifyText(char, 16)
      : `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}`;
  });
  return middleCut(pieces, max).text;
}

/** An argument for the modal: hidden characters and line breaks escaped, cut in the middle. */
export function shownArgument(argument: string): { text: string; cut: boolean } {
  return middleCut(piecesOf(argument), SHOWN_ARGUMENT_LENGTH);
}

/**
 * What is allowed: the name alone (no project file in the walk; a `failed` lookup keeps nothing),
 * or the name, the folder and the files that define it. A name has no control character
 * (`isCommandName`), so the second, which starts with one, is never a name.
 */
export function allowanceKey(name: string, folder: string, source: CommandSource): string {
  if (source.files.length === 0) return name;
  return `\u0000${JSON.stringify({
    name,
    folder,
    files: source.files.map((file) => [file.path, sha256(file.content)]),
  })}`;
}

/** The detail of the modal: where the command comes from, the argument, the risk, what is kept. */
function modalDetail(
  run: CommandRun & { folder: string },
  source: CommandSource,
  special: boolean,
): string {
  const lines: string[] = [];
  const ascii = asciiName(run.name);
  if (ascii !== undefined) lines.push(t('The name has characters outside ASCII: /{0}', ascii));
  if (shownName(run.name).cut) {
    lines.push(
      t(
        'The name has {0} characters; the middle is not shown (SHA-256 {1}).',
        [...run.name].length,
        sha256(run.name).slice(0, 12),
      ),
    );
  }
  const winner = source.files.find((file) => file.defines);
  if (winner) {
    const where = notifyText(shownPath(run.folder, winner.path), 300);
    const more = source.files.length - 1;
    lines.push(
      more === 0
        ? t('Defined in {0}.', where)
        : plural(
            more,
            {
              one: t('Defined in {0} and {1} more file.', where, more),
              other: t('Defined in {0} and {1} more files.', where, more),
            },
            vscode.env.language,
          ),
    );
  } else if (source.notFound && source.failed !== undefined) {
    // The project's OpenCode files can define it in ways the lookup does not see: never "OpenCode's".
    lines.push(
      t(
        'No file found that defines it, but the OpenCode files of this folder or a folder above it may (the nearest: {0}). You are asked each time.',
        notifyText(shownPath(run.folder, source.failed), 300),
      ),
    );
  } else if (source.failed === undefined) {
    // Only with no `.opencode` folder and no opencode.json(c) in the whole walk.
    lines.push(
      t(
        'Not defined in the .opencode folder or the opencode.json of this folder or a folder above it: a command of OpenCode itself, of its global configuration or of a plugin.',
      ),
    );
  }
  if (source.failed !== undefined && !source.notFound) {
    lines.push(
      t(
        'A file that may define it could not be read or checked: {0}. You are asked each time.',
        notifyText(shownPath(run.folder, source.failed), 300),
      ),
    );
  }
  if (run.argument !== '') {
    const argument = shownArgument(run.argument);
    lines.push(
      argument.cut
        ? t(
            'With the text ({0} characters, the middle not shown): {1}',
            [...run.argument].length,
            argument.text,
          )
        : t('With the text: {0}', argument.text),
    );
  }
  if (special) {
    lines.push(
      t(
        'The text has characters a shell reads (; | & $ ` < > ( ) { } \' " \\ * ? [ ] ~ # ! % ^, a tab, a typographic quote ‘ ’ ‚ ‛ “ ” „ ‹ › or a line break): a shell command of the template that takes the text runs them. You are asked each time for such a text.',
      ),
    );
  }
  lines.push(
    t(
      'Custom commands can run shell commands without asking: OpenCode runs the shell commands of a command (!`…`) while it prepares the message, with the text after the command in them, without a permission request, even when shell commands are set to ask or deny. Run it only if you trust where it comes from.',
    ),
  );
  // A failed lookup keeps nothing: its line says so.
  if (source.failed === undefined) {
    lines.push(
      winner
        ? t('Run is kept for this command in this folder until a file that defines it changes.')
        : t('Run is kept for this command in this workspace.'),
    );
  }
  return lines.join('\n\n');
}

/**
 * The check of `SlashCommands.confirm` (see the file comment), and the kept answers for the reset.
 * One per window: its question is the window's one question.
 */
export function commandConfirmer(options: ConfirmerOptions): {
  confirm: (run: CommandRun) => Promise<Confirmation>;
  allowed: AllowedCommands;
} {
  const allowed = new AllowedCommands(options.persist, sha256);
  const lookup =
    options.source ??
    ((folder: string, name: string, fresh?: boolean) =>
      commandSource(folder, name, fileReader, { fresh: fresh === true }));
  let asking = false;
  const notRun: Confirmation = { ok: false, error: t('The command was not run.') };
  const busy: Confirmation = {
    ok: false,
    error: t('Another command waits for your answer. Answer it first, then send this again.'),
  };

  const confirm = async (request: CommandRun): Promise<Confirmation> => {
    if (refusedArgument(request.argument)) {
      return {
        ok: false,
        error: t(
          'The command was not run: OpenCode would run !`…` in the text after it as a shell command. Remove the ! or the backtick, or send the text as a message: start it with a space.',
        ),
      };
    }
    // A send while the question is open never waits for it, and never runs on its answer.
    if (asking) return busy;
    const run = { ...request, folder: request.folder ?? options.rootFolder() };
    const source = await lookup(run.folder, run.name);
    const key = allowanceKey(run.name, run.folder, source);
    const keep = source.failed === undefined;
    const special = SHELL_CHARACTERS.test(run.argument);
    if (keep && !special && allowed.allowed(key)) return { ok: true, done: () => undefined };
    // Checked and set with no await in between: one question at a time.
    if (asking) return busy;
    asking = true;
    // VS Code (`MainThreadMessageService._showModalMessage`) makes an item with `isCloseAffordance`
    // the dialog's cancel button and puts it last; the first other item is the default button, the
    // one Enter presses (`massageMessageBoxOptions`: `defaultId` 0; the custom dialog focuses its
    // first button). So "Do Not Run" comes first and is no close affordance: Enter runs nothing.
    // VS Code adds its own Cancel, the one Escape presses, which answers undefined.
    const dontRun: vscode.MessageItem = { title: t('Do Not Run') };
    const runItem: vscode.MessageItem = { title: t('Run') };
    const openItem: vscode.MessageItem = { title: t('Open File') };
    const winner = source.files.find((file) => file.defines) ?? source.files[0];
    let answer: vscode.MessageItem | undefined;
    try {
      answer = await vscode.window.showWarningMessage(
        t('Run the command /{0}?', shownName(run.name).text),
        { modal: true, detail: modalDetail(run, source, special) },
        dontRun,
        runItem,
        ...(winner ? [openItem] : []),
      );
    } finally {
      asking = false;
    }
    if (answer === openItem && winner) {
      void vscode.window.showTextDocument(vscode.Uri.file(winner.open ?? winner.path), {
        preview: true,
      });
      return notRun;
    }
    if (answer !== runItem) return notRun;
    // The files may have changed while the question was open: what was shown is what runs.
    // A listing of its own: one under way may have started before the change.
    const again = await lookup(run.folder, run.name, true);
    if (allowanceKey(run.name, run.folder, again) !== key || again.failed !== source.failed) {
      return {
        ok: false,
        error: t(
          'The command was not run: a file that defines it changed while you were asked. Send it again.',
        ),
      };
    }
    return {
      ok: true,
      done: () => {
        if (keep) allowed.allow(key);
      },
    };
  };
  return { confirm, allowed };
}

/**
 * "OpenCode: Reset Allowed Slash Commands" (#170 owner decision 3): after a modal, forgets every
 * Run kept in this workspace, so each of OpenCode's commands asks again.
 */
export async function resetAllowedCommands(allowed: AllowedCommands): Promise<void> {
  const count = allowed.size;
  if (count === 0) {
    void vscode.window.showInformationMessage(
      t('No slash commands are allowed in this workspace.'),
    );
    return;
  }
  const reset = t('Reset');
  const answer = await vscode.window.showWarningMessage(
    plural(
      count,
      {
        one: t('Reset the allowed slash command of this workspace?'),
        other: t('Reset the {0} allowed slash commands of this workspace?', count),
      },
      vscode.env.language,
    ),
    { modal: true, detail: t('Each command of OpenCode asks again before it runs.') },
    reset,
  );
  if (answer !== reset) return;
  allowed.clear();
  void vscode.window.showInformationMessage(t('The allowed slash commands were reset.'));
}

/**
 * The slash commands of the chat editors as `activate` wires them (SPEC-CHAT-08): OpenCode's
 * catalog, the check before a command runs with its answers in the workspace state
 * (`opencode.chat.allowedCommands`, digests only), and "OpenCode: Reset Allowed Slash Commands".
 */
export function slashCommandSetup(deps: {
  catalog: SlashCommands['catalog'];
  state: Pick<vscode.Memento, 'get' | 'update'>;
  rootFolder: () => string;
  source?: ConfirmerOptions['source'];
}): { commands: SlashCommands; disposable: vscode.Disposable } {
  const { confirm, allowed } = commandConfirmer({
    persist: {
      load: () => deps.state.get(WORKSPACE_STATE.allowedCommands),
      save: (digests) => {
        void deps.state.update(WORKSPACE_STATE.allowedCommands, digests);
      },
    },
    rootFolder: () => deps.rootFolder(),
    ...(deps.source ? { source: deps.source } : {}),
  });
  return {
    commands: { catalog: deps.catalog, confirm },
    disposable: vscode.commands.registerCommand(COMMANDS.resetAllowedCommands, () =>
      resetAllowedCommands(allowed),
    ),
  };
}
