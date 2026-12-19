// SPEC-DIST-03, NFR-DOC-01, issue #432: the user guide names every command of the extension.
// Every command of `package.json` that is not a dev command has a title in `package.nls.json`;
// the guide writes it as its name in bold, "**OpenCode: Title**" (the Command Palette's form) or
// "**Title**" (a button's or a menu entry's), and this test fails when a title is missing, in either
// form: a renamed command, a new one nobody wrote down, or a title that only occurs inside another.
// A dev command is one of the dev build (SPEC-DIST-06): its ID starts with the `commandPrefix`, or
// its category is the `category`, of `src/dev/manifest.json`; the release manifest has none.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

interface CommandEntry {
  command: string;
  title: string;
  category?: string;
}

interface DevManifest {
  commandPrefix: string;
  category: string;
}

const manifest = JSON.parse(read('package.json')) as { contributes: { commands: CommandEntry[] } };
const nls = JSON.parse(read('package.nls.json')) as Record<string, string>;
const dev = JSON.parse(read('src/dev/manifest.json')) as DevManifest;
const guide = read('docs/user-guide.md');

/** A command of the dev build: never in the release manifest, never in the guide. */
export function isDevCommand(entry: CommandEntry, devManifest: DevManifest): boolean {
  return (
    entry.command.startsWith(devManifest.commandPrefix) || entry.category === devManifest.category
  );
}

/** The title of a command in English: `%key%` of `package.json` looked up in `package.nls.json`. */
export function titleOf(entry: CommandEntry, strings: Record<string, string>): string {
  const key = /^%(.+)%$/.exec(entry.title)?.[1];
  if (key === undefined) throw new Error(`the title of ${entry.command} is no %key%`);
  const title = strings[key];
  if (title === undefined || title === '') throw new Error(`no title ${key} in package.nls.json`);
  return title;
}

/** Whether the guide writes the title as a name in bold, with or without the "OpenCode: " category. */
export function isNamed(text: string, title: string): boolean {
  return text.includes(`**OpenCode: ${title}**`) || text.includes(`**${title}**`);
}

/** The titles of the commands that are not dev commands and are not named in `text`. */
export function missingTitles(
  text: string,
  commands: readonly CommandEntry[],
  strings: Record<string, string>,
  devManifest: DevManifest,
): string[] {
  return commands
    .filter((entry) => !isDevCommand(entry, devManifest))
    .map((entry) => titleOf(entry, strings))
    .filter((title) => !isNamed(text, title));
}

const entry = (name: string, category?: string): CommandEntry => ({
  command: `opencode.${name}`,
  title: `%command.${name}.title%`,
  ...(category === undefined ? {} : { category }),
});

describe('the commands in the user guide (SPEC-DIST-03, NFR-DOC-01)', () => {
  const commands = manifest.contributes.commands;

  it('has no dev command in the release manifest, and a prefix and a category to tell them apart', () => {
    expect(dev.commandPrefix).toMatch(/^opencode\.\w+\.$/);
    expect(dev.category).not.toBe('');
    expect(commands.filter((each) => isDevCommand(each, dev))).toEqual([]);
  });

  it('has a non-empty title in package.nls.json for every command', () => {
    expect(commands.length).toBeGreaterThan(80);
    for (const each of commands) expect(titleOf(each, nls), each.command).not.toBe('');
    // A title once: two commands with one name cannot be told apart in the guide.
    const titles = commands.map((each) => titleOf(each, nls));
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('names every command title of the extension: 0 missing', () => {
    expect(missingTitles(guide, commands, nls, dev)).toEqual([]);
  });
});

describe('what the check finds (the real guide is never edited here)', () => {
  const commands = manifest.contributes.commands;

  it('finds a renamed title', () => {
    const renamed = guide.replaceAll('**OpenCode: Copy Code**', '**OpenCode: Copy Snippet**');
    expect(renamed).not.toBe(guide);
    expect(missingTitles(renamed, commands, nls, dev)).toEqual(['Copy Code']);
  });

  it('finds a title that the guide dropped, whichever way it is written', () => {
    const dropped = guide
      .replaceAll('**OpenCode: Retry Message**', 'Retry Message')
      .replaceAll('**Fix with OpenCode**', 'Fix with OpenCode');
    expect(missingTitles(dropped, commands, nls, dev).sort()).toEqual([
      'Fix with OpenCode',
      'Retry Message',
    ]);
  });

  it('finds a command nobody wrote down', () => {
    const added = [...commands, entry('some.newCommand')];
    expect(
      missingTitles(guide, added, { ...nls, 'command.some.newCommand.title': 'Brand New' }, dev),
    ).toEqual(['Brand New']);
  });

  it('does not take a title inside a longer one, or in plain words, for its name', () => {
    const strings = {
      'command.a.title': 'Open User Guide',
      'command.b.title': 'Open User Guide: Status',
    };
    const commandsAB = [entry('a'), entry('b')];
    const onlyLonger = 'See **OpenCode: Open User Guide: Status**.';
    expect(missingTitles(onlyLonger, commandsAB, strings, dev)).toEqual(['Open User Guide']);
    expect(
      missingTitles('Open User Guide and Open User Guide: Status', commandsAB, strings, dev),
    ).toEqual(['Open User Guide', 'Open User Guide: Status']);
    expect(
      missingTitles(
        '**Open User Guide** and **OpenCode: Open User Guide: Status**',
        commandsAB,
        strings,
        dev,
      ),
    ).toEqual([]);
  });

  it('skips a dev command, by its ID or by its category', () => {
    const strings = { 'command.dev.a.title': 'Dev A', 'command.dev.b.title': 'Dev B' };
    const byId = { command: `${dev.commandPrefix}a`, title: '%command.dev.a.title%' };
    const byCategory = {
      command: 'opencode.other',
      title: '%command.dev.b.title%',
      category: dev.category,
    };
    expect(isDevCommand(byId, dev)).toBe(true);
    expect(isDevCommand(byCategory, dev)).toBe(true);
    expect(isDevCommand(entry('chat.close', 'OpenCode'), dev)).toBe(false);
    expect(missingTitles('', [byId, byCategory], strings, dev)).toEqual([]);
  });

  it('fails loudly on a title that package.nls.json does not have', () => {
    expect(() => missingTitles('', [entry('lost')], {}, dev)).toThrow(
      'no title command.lost.title',
    );
    expect(() => titleOf({ command: 'opencode.x', title: 'Plain' }, {})).toThrow('no %key%');
  });

  it('handles 0, 1 and very many commands', () => {
    expect(missingTitles('', [], {}, dev)).toEqual([]);
    expect(
      missingTitles('**OpenCode: One**', [entry('one')], { 'command.one.title': 'One' }, dev),
    ).toEqual([]);
    expect(missingTitles('', [entry('one')], { 'command.one.title': 'One' }, dev)).toEqual(['One']);
    const many = Array.from({ length: 1_000 }, (_, index) => `item${String(index)}`);
    const strings = Object.fromEntries(
      many.map((name) => [`command.${name}.title`, `Title ${name}`]),
    );
    const text = many
      .filter((name) => name !== 'item777')
      .map((name) => `**OpenCode: Title ${name}**`)
      .join('\n');
    expect(
      missingTitles(
        text,
        many.map((name) => entry(name)),
        strings,
        dev,
      ),
    ).toEqual(['Title item777']);
  });
});
