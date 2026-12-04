import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPOSITORY = fileURLToPath(new URL('../..', import.meta.url));
const MANIFEST = 'node_modules/@vscode/vsce/package.json';

/** A step that writes down how it was started. */
const STEP = `const { appendFileSync } = process.getBuiltinModule('node:fs');
const call = { node: process.execPath, file: process.argv[1], args: process.argv.slice(2), cwd: process.cwd() };
appendFileSync(process.env.CALLS, JSON.stringify(call) + '\\n');
`;

const SHA = 'c593eff0123456789abcdef0123456789abcdef0';
/** A source package.json, formatted unlike JSON.stringify: it must come back byte for byte. */
const SOURCE_MANIFEST = '{ "name": "x", "version": "0.1.0",\n  "list": [1, 2] }\n';

describe('package.mjs', () => {
  let root: string;

  function write(name: string, text: string) {
    const file = join(root, name);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    return file;
  }

  /** As in `npm run package`: node_modules/.bin is first on PATH. */
  function run(args: string[] = []) {
    const calls = join(root, 'calls');
    const path = [join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter);
    const { status, signal, stderr } = spawnSync(
      process.execPath,
      [join(root, 'scripts/package.mjs'), ...args],
      {
        cwd: tmpdir(),
        encoding: 'utf8',
        env: { ...process.env, PATH: path, CALLS: calls },
      },
    );
    const lines = existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : [];
    return { status, signal, stderr, calls: lines.map((line) => JSON.parse(line) as unknown) };
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'package-')));
    mkdirSync(join(root, 'scripts'));
    copyFileSync(join(REPOSITORY, 'scripts/package.mjs'), join(root, 'scripts/package.mjs'));
    write('esbuild.mjs', STEP);
    write('package.json', SOURCE_MANIFEST);
    write(MANIFEST, JSON.stringify({ bin: { other: 'other.js', vsce: 'bin/vsce.js' } }));
    write('node_modules/@vscode/vsce/bin/vsce.js', STEP);
    for (const name of ['node', 'vsce', 'sh', 'bash', 'npm', 'npx']) {
      chmodSync(
        write(`node_modules/.bin/${name}`, '#!/bin/sh\necho \'"planted"\' >> "$CALLS"\n'),
        0o755,
      );
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true });
  });

  it('starts esbuild.mjs and vsce by their path with its own Node, nothing from PATH', () => {
    const { status, stderr, calls } = run();
    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(calls).toEqual([
      { node: process.execPath, file: join(root, 'esbuild.mjs'), args: [], cwd: root },
      {
        node: process.execPath,
        file: join(root, 'node_modules/@vscode/vsce/bin/vsce.js'),
        args: ['package', '--no-dependencies'],
        cwd: root,
      },
    ]);
  });

  describe('--commit (ci.yml)', () => {
    /** vsce, writing down the package.json it packages. */
    const VSCE = `const { appendFileSync, readFileSync } = process.getBuiltinModule('node:fs');
appendFileSync(process.env.CALLS, readFileSync('package.json', 'utf8').trimEnd().split('\\n').join(' ') + '\\n');
`;

    beforeEach(() => {
      write('node_modules/@vscode/vsce/bin/vsce.js', VSCE);
    });

    it('packages package.json with build.commit and writes the original back', () => {
      const { status, stderr, calls } = run(['--commit', SHA]);
      expect(stderr).toBe('');
      expect(status).toBe(0);
      expect(calls).toEqual([
        expect.objectContaining({ file: join(root, 'esbuild.mjs') }),
        { ...(JSON.parse(SOURCE_MANIFEST) as object), build: { commit: SHA } },
      ]);
      expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(SOURCE_MANIFEST);
    });

    it('writes the original back when vsce fails', () => {
      write('node_modules/@vscode/vsce/bin/vsce.js', `${VSCE}process.exit(2);`);
      const { status, stderr, calls } = run(['--commit', SHA]);
      expect(status).toBe(1);
      expect(stderr).toBe('vsce failed (exit 2)\n');
      expect(calls[1]).toMatchObject({ build: { commit: SHA } });
      expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(SOURCE_MANIFEST);
    });

    // Ctrl+C or a cancelled job: the file comes back, and the script ends by the signal, not with
    // success. The stub signals this script and waits; the script passes the signal on to it.
    it.skipIf(process.platform === 'win32')(
      'writes the original back on an interrupt and ends by that signal',
      () => {
        write(
          'node_modules/@vscode/vsce/bin/vsce.js',
          `${VSCE}process.kill(process.ppid, 'SIGTERM'); setTimeout(() => process.exit(1), 10_000);`,
        );
        const { status, signal, calls } = run(['--commit', SHA]);
        expect(signal).toBe('SIGTERM');
        expect(status).toBeNull();
        expect(calls[1]).toMatchObject({ build: { commit: SHA } });
        expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(SOURCE_MANIFEST);
      },
    );

    it('packages package.json unchanged without --commit (a local or release build)', () => {
      const { status, calls } = run();
      expect(status).toBe(0);
      expect(calls[1]).toEqual(JSON.parse(SOURCE_MANIFEST));
    });

    it.each([
      ['--commit'],
      ['--commit', 'c593eff'],
      ['--commit', SHA.toUpperCase()],
      ['--commit', SHA, 'extra'],
      ['--sha', SHA],
      [SHA],
    ])('starts nothing on wrong arguments: %j', (...args) => {
      const { status, stderr, calls } = run(args);
      expect(status).toBe(1);
      expect(stderr).toBe(
        'usage: node scripts/package.mjs [--dev] [--commit <40-character commit SHA>]\n',
      );
      expect(calls).toEqual([]);
      expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(SOURCE_MANIFEST);
    });
  });

  // The dev build (SPEC-DIST-06): esbuild.mjs --dev, the dev commands and name in the packaged
  // package.json only, a file name of its own.
  describe('--dev', () => {
    const SOURCE = JSON.stringify(
      {
        name: 'x',
        displayName: 'OpenCode',
        version: '0.1.0',
        contributes: { commands: [{ command: 'opencode.showVersion', title: '%t%' }] },
      },
      undefined,
      2,
    );
    const DEV = {
      displayName: 'OpenCode (dev build)',
      category: 'OpenCode Dev',
      commands: [
        { command: 'opencode.dev.one', title: 'One' },
        { command: 'opencode.dev.two', title: 'Two' },
      ],
    };
    /** vsce, writing down the package.json it packages. */
    const VSCE = `const { appendFileSync, readFileSync } = process.getBuiltinModule('node:fs');
const call = { args: process.argv.slice(2), manifest: JSON.parse(readFileSync('package.json', 'utf8')) };
appendFileSync(process.env.CALLS, JSON.stringify(call) + '\\n');
`;

    beforeEach(() => {
      write('package.json', `${SOURCE}\n`);
      write('src/dev/manifest.json', JSON.stringify(DEV));
      write('node_modules/@vscode/vsce/bin/vsce.js', VSCE);
    });

    it('builds with --dev and packages the dev commands, the name and the file of the dev build', () => {
      const { status, stderr, calls } = run(['--dev']);
      expect(stderr).toBe('');
      expect(status).toBe(0);
      expect(calls[0]).toEqual({
        node: process.execPath,
        file: join(root, 'esbuild.mjs'),
        args: ['--dev'],
        cwd: root,
      });
      const source = JSON.parse(SOURCE) as { contributes: { commands: unknown[] } };
      expect(calls[1]).toEqual({
        args: ['package', '--no-dependencies', '--out', 'dev-vscode-ext-opencode-0.1.0.vsix'],
        manifest: {
          ...source,
          displayName: 'OpenCode (dev build)',
          contributes: {
            commands: [
              ...source.contributes.commands,
              { command: 'opencode.dev.one', title: 'One', category: 'OpenCode Dev' },
              { command: 'opencode.dev.two', title: 'Two', category: 'OpenCode Dev' },
            ],
          },
        },
      });
    });

    it('writes the original package.json back, byte for byte', () => {
      run(['--dev']);
      expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(`${SOURCE}\n`);
    });

    it('writes it back when vsce fails', () => {
      write('node_modules/@vscode/vsce/bin/vsce.js', `${VSCE}process.exit(2);`);
      const { status, stderr } = run(['--dev']);
      expect(status).toBe(1);
      expect(stderr).toBe('vsce failed (exit 2)\n');
      expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(`${SOURCE}\n`);
    });

    it('also names the commit with --commit, in either order', () => {
      for (const args of [
        ['--dev', '--commit', SHA],
        ['--commit', SHA, '--dev'],
      ]) {
        const { status, calls } = run(args);
        expect(status).toBe(0);
        expect(calls[0]).toMatchObject({ args: ['--dev'] });
        expect(calls[1]).toMatchObject({
          manifest: { build: { commit: SHA }, displayName: 'OpenCode (dev build)' },
        });
      }
    });

    it('does not touch a build without --dev: no dev command, no dev name, the usual file', () => {
      const { status, calls } = run();
      expect(status).toBe(0);
      expect(calls[0]).toMatchObject({ args: [] });
      expect(calls[1]).toEqual({
        args: ['package', '--no-dependencies'],
        manifest: JSON.parse(SOURCE) as unknown,
      });
      const { calls: withCommit } = run(['--commit', SHA]);
      expect(JSON.stringify(withCommit[1])).not.toContain('opencode.dev.');
      expect(JSON.stringify(withCommit[1])).not.toContain('dev build');
    });

    it.each([['--dev', '--dev'], ['--dev', 'extra'], ['--Dev'], ['--dev', '--commit']])(
      'starts nothing on wrong arguments: %j',
      (...args) => {
        const { status, calls } = run(args);
        expect(status).toBe(1);
        expect(calls).toEqual([]);
      },
    );
  });

  it('stops after a failed build', () => {
    write('esbuild.mjs', `${STEP}process.exit(3);`);
    const { status, stderr, calls } = run();
    expect(status).toBe(1);
    expect(stderr).toBe('esbuild.mjs failed (exit 3)\n');
    expect(calls).toHaveLength(1);
  });

  it('fails when vsce fails', () => {
    write('node_modules/@vscode/vsce/bin/vsce.js', 'process.exit(2);');
    const { status, stderr } = run();
    expect(status).toBe(1);
    expect(stderr).toBe('vsce failed (exit 2)\n');
  });

  it.each([{}, { bin: 'vsce' }, { bin: { other: 'other.js' } }])(
    'starts nothing when vsce has no command of that name: %j',
    (manifest) => {
      write(MANIFEST, JSON.stringify(manifest));
      const { status, stderr, calls } = run();
      expect(status).toBe(1);
      expect(stderr).toContain('@vscode/vsce has no command vsce');
      expect(calls).toEqual([]);
    },
  );

  it('starts nothing when vsce is not installed', () => {
    rmSync(join(root, 'node_modules/@vscode'), { recursive: true });
    const { status, calls } = run();
    expect(status).toBe(1);
    expect(calls).toEqual([]);
  });

  it('finds the command of the installed vsce', () => {
    const manifest = JSON.parse(readFileSync(join(REPOSITORY, MANIFEST), 'utf8')) as {
      bin: { vsce: string };
    };
    expect(existsSync(join(REPOSITORY, 'node_modules/@vscode/vsce', manifest.bin.vsce))).toBe(true);
  });
});

describe('setup action', () => {
  const action = readFileSync(join(REPOSITORY, '.github/actions/setup/action.yml'), 'utf8');

  // --ignore-scripts alone does not cover git dependencies.
  it('installs without lifecycle scripts and without git dependencies', () => {
    const commands = [...action.matchAll(/^ *run: (.*)$/gm)].map((match) => match[1]);
    expect(commands).toEqual(['npm ci --ignore-scripts --allow-git=none']);
  });
});

describe('release workflow', () => {
  const workflow = readFileSync(join(REPOSITORY, '.github/workflows/release-please.yml'), 'utf8');
  const withoutComments = (text: string) => text.replaceAll(/^ *#.*$/gm, '');
  const job = (name: string) => {
    const match = new RegExp(`\\n {2}${name}:\\n(.+?)(?:\\n {2}[a-z-]+:\\n|$)`, 's').exec(workflow);
    return withoutComments(match?.[1] ?? '');
  };

  // `npm run` and `npx` put the commands of all installed packages first on PATH.
  it('builds and tests the .vsix without npm run', () => {
    const code = job('package');
    expect(code).toContain('node scripts/package.mjs');
    expect(code).toContain('node scripts/check-vsix.mjs');
    expect(code).toContain('node tests/smoke/run.mjs');
    expect(code).not.toMatch(/\b(npm|npx|node_modules)\b/);
  });

  // A release shows the plain version: no build commit, and check-vsix makes sure of it.
  it('packages and checks without a build commit', () => {
    expect(job('package')).not.toContain('--commit');
  });

  // Dev code never reaches a release (SPEC-DIST-06): the release workflow never builds the dev
  // build, and check-vsix, called without --dev, fails on dev code.
  it('never builds or checks the dev build', () => {
    const code = withoutComments(workflow);
    expect(code).not.toMatch(/--dev|package:dev|build:dev|dev-vscode-ext-opencode|vsix-dev/);
    expect(job('package')).toMatch(/node scripts\/check-vsix\.mjs "vscode-ext-opencode-/);
  });

  it('runs the smoke tests in the minimum and the latest stable VS Code', () => {
    const code = job('package');
    expect(code).toContain('node scripts/vscode-version.mjs min');
    expect(code).toContain('node scripts/vscode-version.mjs stable');
    expect(code.match(/node tests\/smoke\/run\.mjs/g)).toHaveLength(2);
  });

  it('downloads VS Code instead of taking it from a cache', () => {
    const code = job('package');
    expect(code).not.toContain('actions/cache');
    expect(code).toMatch(/cache: 'false'/);
  });

  it('names the .vsix like the package', () => {
    const name = (
      JSON.parse(readFileSync(join(REPOSITORY, 'package.json'), 'utf8')) as {
        name: string;
      }
    ).name;
    expect(job('find-release')).toContain(`${name}-\${tag#v}.vsix`);
    expect(job('package')).toContain(`${name}-\${TAG#v}.vsix`);
    expect(job('publish')).toContain(`${name}-\${TAG#v}.vsix`);
  });

  it('attaches the .vsix in a job without checkout and npm', () => {
    const code = job('publish');
    expect(code).toContain('gh release upload');
    expect(code).not.toMatch(/\b(checkout|setup|npm|npx|node|node_modules)\b/);
  });

  it('lets only the publish job write to the contents', () => {
    expect(withoutComments(workflow).match(/^ +contents: write$/gm)).toHaveLength(1);
    expect(job('publish')).toMatch(/^ +contents: write$/m);
    expect(withoutComments(workflow)).toMatch(/^permissions: \{\}$/m);
  });
});

describe('CI workflow: the Build job', () => {
  const workflow = readFileSync(join(REPOSITORY, '.github/workflows/ci.yml'), 'utf8');
  const build = /\n {2}build:\n(.+?)\n {2}[a-z-]+:\n/s.exec(workflow)?.[1] ?? '';

  // Show Version names the build (SPEC-SES-06); the artifact vsix-<sha7> is named after the same
  // commit.
  it('packages and checks the .vsix with the commit that names the artifact', () => {
    expect(build).toContain('npm run package -- --commit "$COMMIT"');
    expect(build).toContain('npm run check:vsix -- --commit "$COMMIT"');
    // Two steps each for the release .vsix and the dev one.
    expect(build.match(/COMMIT: \$\{\{ steps\.artifact\.outputs\.commit \}\}/g)).toHaveLength(4);
    expect(build).toContain('echo "commit=$full" >> "$GITHUB_OUTPUT"');
    expect(build).toContain('echo "name=vsix-${full:0:7}" >> "$GITHUB_OUTPUT"');
    expect(build.indexOf('id: artifact')).toBeLessThan(build.indexOf('id: package'));
  });

  // The dev build (SPEC-DIST-06): the same commit, uploaded for 7 days next to the release build,
  // checked with --dev; the release .vsix is still checked without it.
  describe('the dev build', () => {
    it('is packaged, checked with --dev and uploaded as vsix-dev-<sha7> for 7 days', () => {
      expect(build).toContain('npm run package:dev -- --commit "$COMMIT"');
      expect(build).toContain('npm run check:vsix -- --dev --commit "$COMMIT"');
      expect(build).toContain('echo "dev-name=vsix-dev-${full:0:7}" >> "$GITHUB_OUTPUT"');
      const upload = /name: Upload the dev \.vsix\n(.+?)\n {6}- name:/s.exec(build)?.[1] ?? '';
      expect(upload).toContain('name: ${{ steps.artifact.outputs.dev-name }}');
      expect(upload).toContain('path: dev-vscode-ext-opencode-*.vsix');
      expect(upload).toContain('if-no-files-found: error');
      expect(upload).toContain('retention-days: 7');
    });

    it('comes after the release .vsix is packaged, checked and uploaded: it rewrites dist/', () => {
      const order = [
        'id: package\n',
        'id: check\n',
        'id: upload\n',
        'id: package-dev',
        'id: check-dev',
        'id: upload-dev',
      ];
      const at = order.map((id) => build.indexOf(id));
      expect(at.every((index) => index > 0)).toBe(true);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    });

    it('checks the release .vsix without --dev, and no step takes both files', () => {
      const release = /name: Check the \.vsix\n(.+?)\n {6}- name:/s.exec(build)?.[1] ?? '';
      expect(release).toContain('npm run check:vsix -- --commit "$COMMIT" "${files[0]}"');
      expect(release).not.toContain('--dev');
      expect(release).toContain('files=(vscode-ext-opencode-*.vsix)');
      // The dev file's name does not match the release glob, so every release step finds one file.
      expect('dev-vscode-ext-opencode-0.2.0.vsix').not.toMatch(/^vscode-ext-opencode-.*\.vsix$/);
    });

    it('is no input of the other jobs', () => {
      const others = workflow.replace(build, '');
      expect(others).not.toMatch(/dev-name|vsix-dev|dev-vscode-ext-opencode|package:dev/);
      expect(workflow).toMatch(/needs\.build\.outputs\.artifact/);
    });
  });
});
