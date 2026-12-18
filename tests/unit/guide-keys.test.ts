// SPEC-PLAT-02, NFR-UX-01.1, issue #429: the user guide's section "Keyboard and screen readers"
// lists every default keybinding of `package.json` (the table "Default keys": command, key on
// Windows and Linux, key on macOS) and every command of the chat editor that has no key (the table
// "Commands without a key"), and nothing else: this test fails when the guide and the manifest
// differ, in either direction.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

interface Manifest {
  contributes: {
    commands: { command: string; title: string; category?: string }[];
    keybindings: { command: string; key: string; mac?: string; when?: string }[];
    menus: { commandPalette: { command: string; when?: string }[] };
  };
}

const manifest = JSON.parse(read('package.json')) as Manifest;
const nls = JSON.parse(read('package.nls.json')) as Record<string, string>;
const guide = read('docs/user-guide.md');

const SECTION = '## Keyboard and screen readers';
const KEYS = '### Default keys';
const WITHOUT = '### Commands without a key';

/** The palette name of a command: "OpenCode: Focus Next Pending Request". */
function nameOf(command: string): string {
  const entry = manifest.contributes.commands.find((each) => each.command === command);
  if (!entry) throw new Error(`no command ${command}`);
  const key = /^%(.+)%$/.exec(entry.title)?.[1] ?? '';
  const title = nls[key];
  if (title === undefined) throw new Error(`no title ${key} in package.nls.json`);
  return entry.category === undefined ? title : `${entry.category}: ${title}`;
}

/** A key as the guide writes it: `ctrl+alt+p` is "Ctrl+Alt+P", `f2` is "F2", `ctrl+.` is "Ctrl+.". */
export function writeKey(key: string): string {
  return key
    .split('+')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('+');
}

/** The text between a heading and the next heading of its level or above. */
export function between(text: string, heading: string): string {
  const level = /^#+/.exec(heading)?.[0].length ?? 1;
  const start = text.indexOf(`\n${heading}\n`);
  if (start < 0) return '';
  const rest = text.slice(start + heading.length + 2);
  const end = new RegExp(`^#{1,${String(level)}} `, 'm').exec(rest);
  return end ? rest.slice(0, end.index) : rest;
}

/** The body rows of the first table of `text`: the cells of each, trimmed; the header and rule are skipped. */
export function rowsOf(text: string): string[][] {
  const lines = text.split('\n').filter((line) => line.startsWith('|'));
  return lines.slice(2).map((line) =>
    line
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((cell) => cell.trim()),
  );
}

/** The names a cell lists, written "**OpenCode: A**, **OpenCode: B**". */
export function namesIn(cell: string): string[] {
  return [...cell.matchAll(/\*\*([^*]+)\*\*/g)].map((match) => match[1] ?? '');
}

const section = between(guide, SECTION);
const keyRows = rowsOf(between(section, KEYS));
const withoutRows = rowsOf(between(section, WITHOUT));

/** What `package.json` binds: one `name | Windows and Linux | macOS` per keybinding, sorted. */
const BOUND = manifest.contributes.keybindings
  .map(
    (binding) =>
      `${nameOf(binding.command)} | ${writeKey(binding.key)} | ${writeKey(binding.mac ?? binding.key)}`,
  )
  .sort();

/** The commands of the chat editor (the Command Palette shows them there only) without a key. */
const UNBOUND = manifest.contributes.menus.commandPalette
  .filter((entry) => entry.when === "activeWebviewPanelId == 'opencode.chat'")
  .map((entry) => entry.command)
  .filter((command) => !manifest.contributes.keybindings.some((each) => each.command === command))
  .map(nameOf)
  .sort();

describe('the keys in the user guide (SPEC-PLAT-02)', () => {
  it('has its section and both tables', () => {
    expect(section).not.toBe('');
    expect(keyRows.length).toBeGreaterThan(0);
    expect(withoutRows.length).toBeGreaterThan(0);
  });

  it('lists every default keybinding of package.json with its keys, and no other', () => {
    const written = keyRows.map(([command, windows, mac]) => `${command} | ${windows} | ${mac}`);
    // The guide writes the command as **Name**: the stars are not part of the name.
    expect(written.map((row) => row.replace(/\*\*/g, '')).sort()).toEqual(BOUND);
    // Each row says where the key works.
    for (const row of keyRows) expect(row[3] ?? '', `where ${row[0] ?? ''}`).not.toBe('');
  });

  it('lists every command of the chat editor without a key, and no other', () => {
    const written = withoutRows.flatMap((row) => namesIn(row[1] ?? ''));
    expect(written.sort()).toEqual(UNBOUND);
    // A name once: no command is listed twice.
    expect(new Set(written).size).toBe(written.length);
    // Each row names its area.
    for (const row of withoutRows) expect(row[0] ?? '', 'the area of a row').not.toBe('');
  });

  it('lists no command with a key as one without', () => {
    const bound = new Set(manifest.contributes.keybindings.map((each) => nameOf(each.command)));
    const written = withoutRows.flatMap((row) => namesIn(row[1] ?? ''));
    expect(written.filter((name) => bound.has(name))).toEqual([]);
  });
});

describe('the helpers of this test', () => {
  it('writes a key the way the guide does', () => {
    expect(writeKey('enter')).toBe('Enter');
    expect(writeKey('escape')).toBe('Escape');
    expect(writeKey('ctrl+alt+p')).toBe('Ctrl+Alt+P');
    expect(writeKey('cmd+alt+o')).toBe('Cmd+Alt+O');
    expect(writeKey('ctrl+.')).toBe('Ctrl+.');
    expect(writeKey('f2')).toBe('F2');
    expect(writeKey('cmd+backspace')).toBe('Cmd+Backspace');
  });

  it('reads a table of 0, 1 and n rows', () => {
    const table = (rows: string[]) =>
      ['## A', '', '| Name | Key |', '| --- | --- |', ...rows, '', 'Text.'].join('\n');
    expect(rowsOf(table([]))).toEqual([]);
    expect(rowsOf(table(['| **A** | X |']))).toEqual([['**A**', 'X']]);
    expect(
      rowsOf(table(Array.from({ length: 50 }, (_, index) => `| ${String(index)} | k |`))),
    ).toHaveLength(50);
  });

  it('cuts a section at the next heading of its level and keeps its sub-headings', () => {
    const text = '\n## One\n\ntext\n\n### Sub\n\nmore\n\n## Two\n\nrest\n';
    expect(between(text, '## One')).toContain('### Sub');
    expect(between(text, '## One')).not.toContain('rest');
    expect(between(between(text, '## One'), '### Sub')).toBe('\nmore\n\n');
    expect(between(text, '## Absent')).toBe('');
  });

  it('finds the names of a cell', () => {
    expect(namesIn('**OpenCode: A**, **OpenCode: B**')).toEqual(['OpenCode: A', 'OpenCode: B']);
    expect(namesIn('')).toEqual([]);
  });
});
