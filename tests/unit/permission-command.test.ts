// SPEC-PERM-02 (#138): the whole command of a shell request in pieces, what OpenCode asks about
// (its `resources`) and what runs besides, for the permission card. The resources here are those
// OpenCode 2.4.1–2.4.3 sends (`probes-permissions`): one per command of a chain, no `cd`, no
// declarations.
import { describe, expect, it } from 'vitest';
import {
  asksAboutAll,
  type CommandPart,
  commandParts,
  shellInputOfCall,
} from '../../src/permissions/command';
import type { ToolPart } from '../../src/store/model';

/** The parts OpenCode does not ask about. */
const alsoOf = (parts: CommandPart[]) =>
  parts.filter((part) => part.kind === 'also').map((part) => part.text);
const askedOf = (parts: CommandPart[]) =>
  parts.filter((part) => part.kind === 'asked').map((part) => part.text);

describe('commandParts (SPEC-PERM-02, #138)', () => {
  it('one command: all of it is asked about', () => {
    expect(commandParts('npm test', ['npm test'])).toEqual([{ text: 'npm test', kind: 'asked' }]);
    expect(commandParts('  npm test  ', ['npm test'])).toEqual([
      { text: '  ' },
      { text: 'npm test', kind: 'asked' },
      { text: '  ' },
    ]);
  });

  it('a chain: each command asked about, the operators between them plain', () => {
    expect(commandParts('echo hi && ls -la', ['echo hi', 'ls -la'])).toEqual([
      { text: 'echo hi', kind: 'asked' },
      { text: ' && ' },
      { text: 'ls -la', kind: 'asked' },
    ]);
    expect(commandParts('(a; b) | c', ['a', 'b', 'c'])).toEqual([
      { text: '(' },
      { text: 'a', kind: 'asked' },
      { text: '; ' },
      { text: 'b', kind: 'asked' },
      { text: ') | ' },
      { text: 'c', kind: 'asked' },
    ]);
  });

  it('what OpenCode leaves out runs besides: a `cd`, declarations', () => {
    expect(commandParts('export X=1; npm test', ['npm test'])).toEqual([
      { text: 'export X=1', kind: 'also' },
      { text: '; ' },
      { text: 'npm test', kind: 'asked' },
    ]);
    expect(alsoOf(commandParts('cd sub && ls', ['ls']))).toEqual(['cd sub']);
    expect(alsoOf(commandParts('readonly Z=3 && echo ho', ['echo ho']))).toEqual(['readonly Z=3']);
    expect(alsoOf(commandParts('ls; cd /tmp', ['ls']))).toEqual(['cd /tmp']);
  });

  it('a chain of 30, every other command left out', () => {
    const commands = Array.from({ length: 30 }, (_, index) =>
      index % 2 === 0 ? `export A${String(index)}=1` : `task-${String(index)}`,
    );
    const asked = commands.filter((_, index) => index % 2 === 1);
    const parts = commandParts(commands.join(' && '), asked);
    expect(askedOf(parts)).toEqual(asked);
    expect(alsoOf(parts)).toEqual(commands.filter((_, index) => index % 2 === 0));
    expect(parts.map((part) => part.text).join('')).toBe(commands.join(' && '));
  });

  it('a chain of 30 OpenCode asks about whole: nothing runs besides', () => {
    const commands = Array.from({ length: 30 }, (_, index) => `task-${String(index)}`);
    const parts = commandParts(commands.join('; '), commands);
    expect(alsoOf(parts)).toEqual([]);
    expect(askedOf(parts)).toEqual(commands);
  });

  it('a resource stands as a command of its own: not inside a word or an assignment', () => {
    // `ls` inside `X=ls` is not the command `ls`.
    const parts = commandParts('export X=ls; ls', ['ls']);
    expect(parts).toEqual([
      { text: 'export X=ls', kind: 'also' },
      { text: '; ' },
      { text: 'ls', kind: 'asked' },
    ]);
  });

  it('when in doubt, more runs: a resource not found, or found out of order, marks nothing', () => {
    expect(commandParts('npm  test', ['npm test'])).toEqual([{ text: 'npm  test', kind: 'also' }]);
    expect(alsoOf(commandParts('b; a', ['a', 'b']))).toEqual(['b']);
    // No resources: all of it runs besides.
    expect(commandParts('cd sub', [])).toEqual([{ text: 'cd sub', kind: 'also' }]);
    expect(commandParts('', ['x'])).toEqual([]);
  });

  it('hidden characters are never operators: a line break or a tab separates, a bidi control, a zero-width space or a carriage return runs besides', () => {
    expect(alsoOf(commandParts('npm test\nrm -rf x', ['npm test']))).toEqual(['rm -rf x']);
    expect(alsoOf(commandParts('npm test\u202E', ['npm test']))).toEqual(['npm test\u202E']);
    expect(alsoOf(commandParts('npm test \u202E', ['npm test']))).toEqual(['\u202E']);
    expect(alsoOf(commandParts('npm test\r', ['npm test']))).toEqual(['npm test\r']);
    expect(alsoOf(commandParts('npm\u200Btest', ['npm test']))).toEqual(['npm\u200Btest']);
  });

  it('very large: a command of 100 000 characters and 1000 resources stays fast and whole', () => {
    const commands = Array.from(
      { length: 1000 },
      (_, index) => `t${String(index)} ${'x'.repeat(90)}`,
    );
    const command = commands.join(' && ');
    const started = performance.now();
    const parts = commandParts(command, commands);
    expect(performance.now() - started).toBeLessThan(500);
    expect(askedOf(parts)).toHaveLength(1000);
    expect(parts.map((part) => part.text).join('')).toBe(command);
  });
});

describe('shellInputOfCall (SPEC-PERM-02, #138)', () => {
  const call = (input: unknown, name = 'shell') => ({ kind: 'tool', name, input }) as ToolPart;

  it('the command, `cmd` where there is no `command`; nothing for another tool or no text', () => {
    expect(shellInputOfCall(call({ command: 'ls' }))).toEqual({ command: 'ls' });
    expect(shellInputOfCall(call({ cmd: 'ls' }, 'bash'))).toEqual({ command: 'ls' });
    expect(shellInputOfCall(call({ command: 'ls', cmd: 'ls' }))).toEqual({ command: 'ls' });
    expect(shellInputOfCall(call({ command: 'ls', cmd: 'rm' }))).toBeUndefined();
    expect(shellInputOfCall(call({ command: 'ls' }, 'read'))).toBeUndefined();
    expect(shellInputOfCall(call('ls'))).toBeUndefined();
    expect(shellInputOfCall(undefined)).toBeUndefined();
    // `command` there but no text: not available, never `cmd` in its place.
    for (const command of [1, null, ['ls'], { text: 'ls' }, true]) {
      expect(shellInputOfCall(call({ command, cmd: 'ls' })), JSON.stringify(command)).toBe(
        undefined,
      );
    }
  });

  it('the folder (`workdir`), the working directory of the grants (`workdir` or `cwd`), the other keys in order', () => {
    expect(shellInputOfCall(call({ command: 'ls', workdir: '/w' }))).toEqual({
      command: 'ls',
      workdir: '/w',
      folder: '/w',
    });
    expect(shellInputOfCall(call({ command: 'ls', cwd: '/c' }))).toEqual({
      command: 'ls',
      workdir: '/c',
      other: [['cwd', '/c']],
    });
    expect(shellInputOfCall(call({ command: 'ls', workdir: '/w', cwd: '/c' }))).toEqual({
      command: 'ls',
      workdir: '/w',
      folder: '/w',
      other: [['cwd', '/c']],
    });
    expect(
      shellInputOfCall(
        call({ command: 'ls', description: 'd', timeout: 1, background: true, x: 1, cmd: 'ls' }),
      ),
    ).toEqual({ command: 'ls', other: [['x', 1]] });
    const many = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${String(i)}`, i]));
    expect(shellInputOfCall(call({ command: 'ls', ...many }))?.other).toHaveLength(1000);
  });
});

describe('asksAboutAll: Save of a shell request (#138)', () => {
  it('only a known command OpenCode asks about in full', () => {
    expect(asksAboutAll({ command: 'ls' }, ['ls'])).toBe(true);
    expect(asksAboutAll({ command: 'a && b' }, ['a', 'b'])).toBe(true);
    expect(asksAboutAll({ command: 'ls', other: [['cwd', '/']] }, ['ls'])).toBe(true);
    expect(asksAboutAll({ command: 'cd x && ls' }, ['ls'])).toBe(false);
    expect(asksAboutAll({ command: 'ls' }, [])).toBe(false);
    expect(asksAboutAll(undefined, ['ls'])).toBe(false);
    const long = `npm run ${'x'.repeat(5000)}`;
    expect(asksAboutAll({ command: `${long}; rm -rf ~` }, [long])).toBe(false);
  });
});
