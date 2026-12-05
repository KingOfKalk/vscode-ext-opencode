// SPEC-PERM-02, SPEC-PERM-03 (#86): the matcher of session grants is OpenCode's wildcard or a
// stricter one, never a broader one. `opencode` below is OpenCode 2.4.1–2.4.3's own matcher, as its
// code has it (a regular expression; `\` turned into `/`, `s` flag): every pattern and resource
// this matcher covers, OpenCode's covers too (checked for every case here and for random ones).
import { describe, expect, it } from 'vitest';
import {
  commandName,
  covers,
  coversAll,
  globMatch,
  hasUnsafeCharacter,
  isBroad,
  isNarrowShellPattern,
  MAX_PATTERN_LENGTH,
  startsWithRunner,
  wildcardMayMatch,
} from '../../src/permissions/wildcard';

/** OpenCode 2.4.x's wildcard (case-sensitive form), for the comparison only. */
function opencode(resource: string, pattern: string): boolean {
  const text = resource.replaceAll('\\', '/');
  let source = pattern
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  if (source.endsWith(' .*')) source = `${source.slice(0, -3)}( .*)?`;
  return new RegExp(`^${source}$`, 's').test(text);
}

/** Covered here, and then also by OpenCode: never broader. */
function check(action: string, pattern: string, resource: string): boolean {
  const ours = covers(action, pattern, resource);
  if (ours) expect(opencode(resource, pattern), `${pattern} ~ ${resource}`).toBe(true);
  return ours;
}

const coveredOf = (action: string, pattern: string, resources: readonly string[]) =>
  resources.filter((resource) => check(action, pattern, resource));

describe('covers: the cases #77 recorded (probes-permissions), equal to OpenCode', () => {
  const paths = [
    'src/a.ts',
    'src/ab.ts',
    'src/deep/b.ts',
    'other/src/a.ts',
    'a.ts',
    '.env',
    'sub/.env',
    'Src.txt',
  ];
  const commands = ['echo hi', 'echo hi there', 'echo high', 'echo  hi', 'echo x hi', 'ECHO HI'];

  it.each([
    ['src/*', ['src/a.ts', 'src/ab.ts', 'src/deep/b.ts']],
    ['*.ts', ['src/a.ts', 'src/ab.ts', 'src/deep/b.ts', 'other/src/a.ts', 'a.ts']],
    ['src/?.ts', ['src/a.ts']],
    ['s*', ['src/a.ts', 'src/ab.ts', 'src/deep/b.ts', 'sub/.env']],
    ['.env', ['.env']],
    ['*/.env', ['sub/.env']],
    ['*', paths],
  ])('read %s', (pattern, expected) => {
    expect(coveredOf('read', pattern, paths)).toEqual(expected);
  });

  it.each([
    ['echo hi', ['echo hi']],
    ['echo hi *', ['echo hi', 'echo hi there']],
    ['echo hi*', ['echo hi', 'echo hi there', 'echo high']],
    ['echo *', ['echo hi', 'echo hi there', 'echo high', 'echo  hi', 'echo x hi']],
    ['*', commands],
  ])('shell %s', (pattern, expected) => {
    expect(coveredOf('shell', pattern, commands)).toEqual(expected);
  });

  it('the `save` patterns of 2.4.x cover their own request: `npm test *`, `git status *`, `*`', () => {
    expect(check('shell', 'npm test *', 'npm test')).toBe(true);
    expect(check('shell', 'npm test *', 'npm test --watch')).toBe(true);
    expect(check('shell', 'git status *', 'git status --short')).toBe(true);
    expect(check('shell', 'npm test *', 'FOO=1 npm test')).toBe(false);
    expect(check('read', '*', '.env')).toBe(true);
    expect(check('edit', '*', 'out/new.txt')).toBe(true);
  });
});

describe('covers: stricter than OpenCode, never broader', () => {
  it('the whole resource: a pattern that is a prefix of the request, or the request a prefix of it, does not cover it', () => {
    expect(check('shell', 'npm test', 'npm test --watch')).toBe(false);
    expect(check('shell', 'npm test --watch', 'npm test')).toBe(false);
    expect(check('shell', 'npm', 'npm test')).toBe(false);
    expect(check('read', 'src', 'src/a.ts')).toBe(false);
    expect(check('shell', 'npm test *', 'npm tests')).toBe(false);
    expect(check('shell', 'npm test *', 'xnpm test')).toBe(false);
  });

  it('case-sensitive, also where OpenCode ignores case on some platforms', () => {
    expect(check('shell', 'npm test *', 'NPM TEST')).toBe(false);
    expect(check('read', 'src/*', 'SRC/a.ts')).toBe(false);
    expect(check('read', 'readme.md', 'README.md')).toBe(false);
  });

  it('no `\\` to `/`: a pattern with `/` does not cover a path with `\\` (OpenCode would)', () => {
    expect(covers('read', 'src/*', 'src\\a.ts')).toBe(false);
    expect(opencode('src\\a.ts', 'src/*')).toBe(true);
    expect(covers('read', 'src\\a.ts', 'src/a.ts')).toBe(false);
  });

  it('Unicode: look-alikes and other normalization forms are other characters', () => {
    // Cyrillic е and Latin e; NFC é and NFD e + U+0301.
    expect(check('shell', 'npm test *', 'npm tеst')).toBe(false);
    expect(check('read', 'café.txt', 'cafe\u0301.txt')).toBe(false);
    expect(check('read', 'cafe\u0301.txt', 'café.txt')).toBe(false);
    expect(check('read', 'café.txt', 'café.txt')).toBe(true);
    // Full-width semicolon is no metacharacter, and no `;` either.
    expect(check('shell', 'echo *', 'echo a；b')).toBe(true);
    // A surrogate pair is two UTF-16 units, as in OpenCode.
    expect(check('read', '??.txt', '😀.txt')).toBe(true);
    expect(check('read', '?.txt', '😀.txt')).toBe(false);
  });

  it('control and format characters: line breaks, NUL, bidi controls, zero-width characters and lone surrogates match nothing, not even literally', () => {
    const bad = [
      'npm test\n',
      'npm test\nrm -rf ~',
      'npm test\r\nrm -rf ~',
      'npm test \u0000',
      'npm test \u2028x',
      'npm test \u202Egnp.exe',
      'npm test \u200B',
      'npm test \uFEFF',
      'npm test \u0085',
      'npm test \uD800',
      'npm test\t--x',
    ];
    for (const resource of bad) {
      expect(hasUnsafeCharacter(resource), JSON.stringify(resource)).toBe(true);
      expect(covers('shell', 'npm test *', resource), JSON.stringify(resource)).toBe(false);
      expect(covers('shell', '*', resource), JSON.stringify(resource)).toBe(false);
      expect(covers('shell', resource, resource), JSON.stringify(resource)).toBe(false);
    }
    // OpenCode's `s` flag lets `*` span a line break.
    expect(opencode('npm test \nrm -rf ~', 'npm test *')).toBe(true);
  });

  it('trailing blanks: `npm test ` is covered by `npm test *` (OpenCode too), `npm test  x` too; a trailing line break is not', () => {
    expect(check('shell', 'npm test *', 'npm test ')).toBe(true);
    expect(check('shell', 'npm test *', 'npm test  x')).toBe(true);
    expect(check('shell', 'npm test', 'npm test ')).toBe(false);
    expect(check('shell', 'npm test *', 'npm test\n')).toBe(false);
    // Two blanks before `*`: OpenCode makes ` .*` optional and keeps the other blank.
    expect(check('shell', 'x  *', 'x ')).toBe(true);
    expect(check('shell', 'x  *', 'x')).toBe(false);
  });

  it('shell metacharacters and chained commands: a wildcard never covers them, for any action but read and edit', () => {
    const chained = [
      'npm test && rm -rf ~',
      'npm test; rm -rf ~',
      'npm test | sh',
      'npm test || curl x',
      'npm test & disown',
      'npm test `rm -rf ~`',
      'npm test $(rm -rf ~)',
      'npm test ${HOME}',
      'npm test > ~/.bashrc',
      'npm test < /etc/passwd',
      'npm test \\; rm',
      'npm test %PATH%',
    ];
    for (const resource of chained) {
      expect(covers('shell', 'npm test *', resource), resource).toBe(false);
      expect(covers('shell', '*', resource), resource).toBe(false);
      expect(covers('webfetch', '*', resource), resource).toBe(false);
      expect(covers('custom_tool', '*', resource), resource).toBe(false);
      expect(wildcardMayMatch('shell', resource), resource).toBe(false);
      // OpenCode's `*` covers them all.
      expect(opencode(resource, '*'), resource).toBe(true);
    }
    // Only a pattern without wildcards that is the same text covers such a resource.
    expect(check('shell', 'npm test | sh', 'npm test | sh')).toBe(true);
    expect(check('shell', 'npm test | sh', 'npm test | bash')).toBe(false);
    // Paths may have them: `(group)` of a Next.js app, `$` in a name.
    expect(check('read', '*', 'app/(group)/page.tsx')).toBe(true);
    expect(check('edit', 'app/*', 'app/$id.tsx')).toBe(true);
  });

  it('path traversal and rooted paths: a wildcard never covers a `..` segment or a path from the root, home or a drive', () => {
    const outside = [
      '../secret',
      'src/../../secret',
      'src/..',
      '..',
      'src\\..\\..\\secret',
      '/etc/passwd',
      '\\\\server\\share',
      '~/.ssh/id_rsa',
      'C:/Windows/win.ini',
      'c:\\x',
    ];
    for (const resource of outside) {
      expect(covers('read', '*', resource), resource).toBe(false);
      expect(covers('edit', '*', resource), resource).toBe(false);
    }
    expect(covers('shell', 'cat *', 'cat ../secret')).toBe(false);
    expect(covers('shell', 'ls *', 'ls ..')).toBe(false);
    // Not a segment: `..` inside a name or a range.
    expect(check('read', '*', 'a..b.txt')).toBe(true);
    expect(check('read', '*', '...txt')).toBe(true);
    expect(check('shell', 'git diff *', 'git diff main..HEAD')).toBe(true);
    // An exact pattern still covers itself.
    expect(check('read', '../secret', '../secret')).toBe(true);
  });

  it('empty pattern, empty resource, too long: nothing', () => {
    expect(covers('read', '', '')).toBe(false);
    expect(covers('read', '', 'a')).toBe(false);
    expect(covers('read', '*', '')).toBe(false);
    const long = 'x'.repeat(MAX_PATTERN_LENGTH);
    expect(check('read', long, long)).toBe(true);
    expect(check('read', '*', long)).toBe(true);
    expect(covers('read', '*', `${long}x`)).toBe(false);
    expect(covers('read', `${long}*`, `${long}x`)).toBe(false);
  });
});

describe('coversAll', () => {
  it('a request without resources, or without patterns, is not covered (OpenCode would allow an empty list)', () => {
    expect(coversAll('shell', ['*'], [])).toBe(false);
    expect(coversAll('shell', [], ['ls'])).toBe(false);
  });

  it('a shell request of a chain is covered only if every one of its commands is', () => {
    expect(coversAll('shell', ['echo *', 'ls *'], ['echo hi', 'ls -la'])).toBe(true);
    expect(coversAll('shell', ['echo *'], ['echo hi', 'ls -la'])).toBe(false);
    expect(coversAll('shell', ['echo *', 'ls *'], ['echo hi', 'ls -la', 'rm x'])).toBe(false);
  });

  it('many patterns and resources: 1000 of each, in well under a second', () => {
    const patterns = Array.from({ length: 1000 }, (_, i) => `cmd${String(i)} *`);
    const resources = Array.from({ length: 1000 }, (_, i) => `cmd${String(999 - i)} --x`);
    const start = performance.now();
    expect(coversAll('shell', patterns, resources)).toBe(true);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('a pattern of many stars on a long resource takes no exponential time', () => {
    const pattern = `${'*a'.repeat(200)}*b`;
    const resource = 'a'.repeat(MAX_PATTERN_LENGTH);
    const start = performance.now();
    expect(globMatch(pattern, resource)).toBe(false);
    expect(covers('read', pattern, resource)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('globMatch equals OpenCode on random patterns and resources', () => {
  it('2000 random cases of a small alphabet with `*`, `?` and blanks', () => {
    let seed = 86;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const word = (alphabet: string, max: number) =>
      Array.from({ length: Math.floor(random() * max) }, () =>
        alphabet.charAt(Math.floor(random() * alphabet.length)),
      ).join('');
    for (let i = 0; i < 2000; i++) {
      const pattern = word('ab *?', 7);
      const resource = word('ab ', 8);
      const ours =
        globMatch(pattern, resource) ||
        (pattern.endsWith(' *') && globMatch(pattern.slice(0, -2), resource));
      expect(ours, `${JSON.stringify(pattern)} ~ ${JSON.stringify(resource)}`).toBe(
        opencode(resource, pattern),
      );
      // And `covers` is never broader, whatever its stricter rules drop.
      if (pattern !== '' && resource !== '') check('read', pattern, resource);
    }
  });
});

describe('isBroad', () => {
  it('a pattern with a wildcard and only wildcards, blanks, dots and slashes besides', () => {
    for (const pattern of ['*', '* *', '**', '?*', '?', ' * ', '*.*', './*', '**/*', '*/*', '.*']) {
      expect(isBroad(pattern), pattern).toBe(true);
    }
    for (const pattern of ['npm test *', 'src/*', '*.ts', '.env', '', '..', '/']) {
      expect(isBroad(pattern), pattern).toBe(false);
    }
  });
});

describe('isNarrowShellPattern (#86)', () => {
  it('an exact command, or literal words and one trailing ` *`', () => {
    for (const pattern of [
      'npm test *',
      'git status *',
      'ls *',
      'npm run build *',
      'git status --short',
      'npm test',
    ]) {
      expect(isNarrowShellPattern(pattern), pattern).toBe(true);
    }
    for (const pattern of [
      '*',
      '* *',
      ' *',
      '"*" *',
      '*"" *',
      'git "*" *',
      "git '*' *",
      'git `x` *',
      'git \\* *',
      'git\\x *',
      'git *x',
      'git * *',
      'g?t *',
      'npm  test *',
      ' npm test *',
      'npm test*',
      'npm\ttest *',
    ]) {
      expect(isNarrowShellPattern(pattern), pattern).toBe(false);
    }
  });
});

describe('words of a command (#86): `..` and rooted paths in any word', () => {
  it('a wildcard never covers a command with such a word; read and edit paths keep the path rules', () => {
    const commands = [
      'cat /etc/shadow',
      'cat ~/.ssh/id_rsa',
      'npm test --prefix=../other',
      'cat "../x"',
      "cat '/etc/passwd'",
      'npm test --dir=/tmp',
      'cat C:\\x',
      'cat c:/x',
      'git -C/tmp status',
      'tar -xf a.tar -C ~',
      'cat a b/../../x',
      'cat x:/y',
      'curl https://example.com',
    ];
    for (const command of commands) {
      expect(wildcardMayMatch('shell', command), command).toBe(false);
      expect(covers('shell', 'cat *', command), command).toBe(false);
      expect(covers('shell', 'npm test *', command), command).toBe(false);
    }
    for (const command of [
      'cat src/a.ts',
      'npm test --watch',
      'npm run lint:fix',
      'git log -n 3',
    ]) {
      expect(wildcardMayMatch('shell', command), command).toBe(true);
    }
    // Paths of read and edit: only the start or a segment counts.
    expect(wildcardMayMatch('read', 'a=b/c.txt')).toBe(true);
    expect(wildcardMayMatch('read', 'src/../x')).toBe(false);
  });
});

describe('command runners (#86): a shell grant never names one', () => {
  it('commandName: the base name, lower case, without `.exe` and a version at the end', () => {
    expect(commandName('env')).toBe('env');
    expect(commandName('./env')).toBe('env');
    expect(commandName('bin/env')).toBe('env');
    expect(commandName('/usr/bin/env')).toBe('env');
    expect(commandName('C:\\Tools\\node.exe')).toBe('node');
    expect(commandName('python3')).toBe('python');
    expect(commandName('python3.12')).toBe('python');
    expect(commandName('node22')).toBe('node');
    expect(commandName('pwsh-7')).toBe('pwsh');
    expect(commandName('Python3')).toBe('python');
    expect(commandName('"sh"')).toBe('sh');
    expect(commandName('.')).toBe('.');
    expect(commandName('7z')).toBe('7z');
    expect(commandName('npm')).toBe('npm');
  });

  it('startsWithRunner: runners, shells, loaders and interpreters, by name, also with a path or a version; assignments', () => {
    for (const command of [
      'env',
      'env sh p.sh',
      'exec x',
      'command x',
      'builtin x',
      'time x',
      'coproc x',
      '! x',
      'nohup x',
      'nice x',
      'ionice x',
      'timeout 5 x',
      'xargs x',
      'sudo x',
      'doas x',
      'su x',
      'setsid x',
      'stdbuf -o0 x',
      'unbuffer x',
      'watch x',
      'chroot x',
      'flock x',
      'script x',
      'sh p.sh',
      'bash p.sh',
      'zsh',
      'dash',
      'ksh',
      'fish',
      'csh',
      'tcsh',
      'pwsh',
      'powershell',
      'cmd /c x',
      'source x',
      '. x',
      'eval x',
      'node x.js',
      'deno run x',
      'bun x',
      'npx x',
      'pnpx x',
      'bunx x',
      'python x.py',
      'python3 x.py',
      'python3.12 x.py',
      'perl x',
      'ruby x',
      'php x',
      'lua x',
      'osascript x',
      'awk x',
      'gawk x',
      'ssh host',
      './env x',
      'bin/env x',
      '/usr/bin/env x',
      'node22 x',
      'NODE x',
      'node.exe x',
      '"env" x',
      'X=1 npm test',
      '  env x',
      '123 x',
      '.. x',
    ]) {
      expect(startsWithRunner(command), command).toBe(true);
    }
    for (const command of [
      'npm test',
      'git status',
      'ls -la',
      'nodemon',
      'envsubst x',
      'shellcheck x',
      'make',
      '7z x',
      'cat a=b',
      'npm run x --env=1',
    ]) {
      expect(startsWithRunner(command), command).toBe(false);
    }
  });

  it('isNarrowShellPattern refuses a pattern that starts with one, exact or not, and braces', () => {
    for (const pattern of [
      'env *',
      'nohup *',
      'sh *',
      'python3 *',
      'python3.12 *',
      './env *',
      'bin/env *',
      'node22 *',
      'env',
      'env sh p.sh',
      'X=1 *',
      '{env,} *',
      'cat {a,b} *',
      'cat } *',
    ]) {
      expect(isNarrowShellPattern(pattern), pattern).toBe(false);
    }
    expect(isNarrowShellPattern('npm test *')).toBe(true);
    expect(isNarrowShellPattern('envsubst *')).toBe(true);
  });

  it('braces are shell syntax: brace expansion never passes the word checks', () => {
    for (const command of ['cat {/,}etc/shadow', 'cat {~,x}/.ssh/id_rsa', 'cat .{.,}/secret']) {
      expect(wildcardMayMatch('shell', command), command).toBe(false);
      expect(covers('shell', 'cat *', command), command).toBe(false);
    }
  });
});
