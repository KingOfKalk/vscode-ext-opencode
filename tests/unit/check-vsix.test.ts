import { describe, expect, it } from 'vitest';
import {
  CHUNK,
  OPTIONAL_FILES,
  REQUIRED_FILES,
  TAB_ICONS,
  buildCommitProblem,
  compareListing,
  parseArgs,
  splitChunks,
} from '../../scripts/check-vsix.mjs';

describe('compareListing', () => {
  it('accepts exactly the required files', () => {
    expect(compareListing(['b', 'a'], ['a', 'b'], [])).toEqual({ missing: [], unexpected: [] });
  });

  it('reports every missing file, sorted', () => {
    expect(compareListing(['c'], ['c', 'b', 'a'], [])).toEqual({
      missing: ['a', 'b'],
      unexpected: [],
    });
  });

  it('reports every unexpected file, sorted', () => {
    expect(compareListing(['a', 'z', 'y'], ['a'], [])).toEqual({
      missing: [],
      unexpected: ['y', 'z'],
    });
  });

  it('reports missing and unexpected files together', () => {
    expect(compareListing(['a', 'x'], ['a', 'b'], [])).toEqual({
      missing: ['b'],
      unexpected: ['x'],
    });
  });

  it('allows optional files to be present or absent', () => {
    expect(compareListing(['a', 'opt'], ['a'], ['opt'])).toEqual({ missing: [], unexpected: [] });
    expect(compareListing(['a'], ['a'], ['opt'])).toEqual({ missing: [], unexpected: [] });
  });

  it('ignores directory entries', () => {
    expect(compareListing(['a', 'dir/'], ['a'], [])).toEqual({ missing: [], unexpected: [] });
  });

  it('does not treat duplicates as a different set', () => {
    expect(compareListing(['a', 'a'], ['a'], [])).toEqual({ missing: [], unexpected: [] });
  });
});

describe('expected vsix contents', () => {
  it('rejects the UI screenshots of docs/ui: they never go into the .vsix (issue #110)', () => {
    const listing = [
      ...REQUIRED_FILES,
      'extension/docs/ui/overview.png',
      'extension/docs/ui/manifest.json',
    ];
    expect(compareListing(listing, REQUIRED_FILES, OPTIONAL_FILES)).toEqual({
      missing: [],
      unexpected: ['extension/docs/ui/manifest.json', 'extension/docs/ui/overview.png'],
    });
  });

  it('requires the manifest, its l10n files, the icons, the user guide, the bundles, the notices, the shipped default client instructions, readme, license and vsce metadata', () => {
    expect([...REQUIRED_FILES].sort()).toEqual(
      [
        '[Content_Types].xml',
        'extension.vsixmanifest',
        'extension/LICENSE.txt',
        'extension/dist/extension.js',
        'extension/dist/webview/main.js',
        'extension/dist/webview/main.css',
        'extension/dist/webview/codicon.ttf',
        'extension/dist/THIRD-PARTY-NOTICES.txt',
        'extension/dist/instructions/default.md',
        ...TAB_ICONS,
        'extension/package.json',
        'extension/package.nls.json',
        'extension/package.nls.de.json',
        'extension/l10n/bundle.l10n.json',
        'extension/l10n/bundle.l10n.de.json',
        'extension/media/icon.png',
        'extension/media/opencode.woff',
        'extension/media/opencode.svg',
        'extension/docs/user-guide.md',
        'extension/readme.md',
      ].sort(),
    );
  });

  it('treats only the changelog as optional', () => {
    expect(OPTIONAL_FILES).toEqual(['extension/changelog.md']);
  });
});

describe('tab icons of the chat editor (SPEC-CHAT-01)', () => {
  it('has a light and a dark icon for every status icon and the OpenCode icon', () => {
    const names = [
      'circle',
      'sync',
      'shield',
      'question',
      'diff',
      'check',
      'circle-slash',
      'debug-disconnect',
      'error',
      'opencode',
    ];
    expect(TAB_ICONS).toEqual(
      names
        .flatMap((name) => [
          `extension/dist/icons/${name}-light.svg`,
          `extension/dist/icons/${name}-dark.svg`,
        ])
        .sort(),
    );
  });
});

// The build commit that Show Version names (SPEC-SES-06): ci.yml passes it, a release passes none.
describe('buildCommitProblem', () => {
  const SHA = 'c593eff0123456789abcdef0123456789abcdef0';

  it('accepts the expected commit', () => {
    expect(buildCommitProblem({ build: { commit: SHA } }, SHA)).toBeUndefined();
  });

  it('reports another or a missing commit', () => {
    const other = SHA.replace('c', 'd');
    expect(buildCommitProblem({ build: { commit: other } }, SHA)).toBe(
      `build.commit: expected ${SHA}, found "${other}"`,
    );
    expect(buildCommitProblem({ name: 'x' }, SHA)).toBe(
      `build.commit: expected ${SHA}, found none`,
    );
    expect(buildCommitProblem({ build: {} }, SHA)).toBe(
      `build.commit: expected ${SHA}, found none`,
    );
  });

  it('accepts no build field when no commit is expected (a local or release build)', () => {
    expect(buildCommitProblem({ name: 'x' }, undefined)).toBeUndefined();
  });

  it('reports a build field when no commit is expected', () => {
    expect(buildCommitProblem({ build: { commit: SHA } }, undefined)).toBe(
      `build: expected none, found {"commit":"${SHA}"}`,
    );
  });
});

describe('parseArgs', () => {
  const SHA = 'c593eff0123456789abcdef0123456789abcdef0';

  it('takes a file, with or without --commit', () => {
    expect(parseArgs(['a.vsix'])).toEqual({ vsixPath: 'a.vsix', commit: undefined, dev: false });
    expect(parseArgs(['--commit', SHA, 'a.vsix'])).toEqual({
      vsixPath: 'a.vsix',
      commit: SHA,
      dev: false,
    });
  });

  it('takes --dev (SPEC-DIST-06), with or without --commit, in either order', () => {
    expect(parseArgs(['--dev', 'a.vsix'])).toEqual({
      vsixPath: 'a.vsix',
      commit: undefined,
      dev: true,
    });
    expect(parseArgs(['--dev', '--commit', SHA, 'a.vsix'])).toEqual({
      vsixPath: 'a.vsix',
      commit: SHA,
      dev: true,
    });
    expect(parseArgs(['--commit', SHA, '--dev', 'a.vsix'])).toEqual({
      vsixPath: 'a.vsix',
      commit: SHA,
      dev: true,
    });
  });

  it.each([
    [],
    ['--commit'],
    ['--commit', SHA],
    ['--commit', 'c593eff', 'a.vsix'],
    ['a.vsix', '--commit', SHA],
    ['a.vsix', 'b.vsix'],
    ['--commit', SHA, '-a.vsix'],
    ['-a.vsix'],
    ['--dev'],
    ['--dev', '--dev', 'a.vsix'],
    ['--dev', 'a.vsix', 'b.vsix'],
    ['a.vsix', '--dev'],
    ['--commit', SHA, '--commit', SHA, 'a.vsix'],
    ['--develop', 'a.vsix'],
  ])('rejects %j', (...args) => {
    expect(parseArgs(args)).toBeUndefined();
  });
});

// Issue 390: the chunks of the webview (Mermaid), named by esbuild with a hash.
describe('splitChunks', () => {
  const chunk = (name: string) => `extension/dist/webview/chunks/${name}.js`;

  it('takes 1 and many chunks out of the listing, and leaves the rest', () => {
    const one = [...REQUIRED_FILES, chunk('mermaid.core-ABCDEFGH')];
    expect(splitChunks(one)).toEqual({
      chunks: [chunk('mermaid.core-ABCDEFGH')],
      rest: REQUIRED_FILES,
      problems: [],
    });
    const many = Array.from({ length: 150 }, (_, index) =>
      chunk(`chunk-${String(index).padStart(8, '0')}`),
    );
    const split = splitChunks([...REQUIRED_FILES, ...many, 'extension/dist/webview/chunks/']);
    expect(split.chunks).toHaveLength(150);
    expect(split.problems).toEqual([]);
    expect(compareListing(split.rest, REQUIRED_FILES, OPTIONAL_FILES)).toEqual({
      missing: [],
      unexpected: [],
    });
  });

  it('fails without any chunk: a build without code splitting or without Mermaid', () => {
    expect(splitChunks(REQUIRED_FILES).problems).toEqual([
      'missing: extension/dist/webview/chunks/*.js',
    ]);
  });

  it('fails on any other file in chunks/', () => {
    const listing = [
      ...REQUIRED_FILES,
      chunk('chunk-ABCDEFGH'),
      'extension/dist/webview/chunks/chunk-ABCDEFGH.js.map',
      'extension/dist/webview/chunks/a.js',
      'extension/dist/webview/chunks/sub/chunk-ABCDEFGH.js',
    ];
    const split = splitChunks(listing);
    expect(split.problems).toEqual([
      'unexpected: extension/dist/webview/chunks/chunk-ABCDEFGH.js.map',
      'unexpected: extension/dist/webview/chunks/a.js',
      'unexpected: extension/dist/webview/chunks/sub/chunk-ABCDEFGH.js',
    ]);
    expect(split.rest).toEqual(REQUIRED_FILES);
  });

  it('matches only the pattern of scripts/build-options.mjs', () => {
    expect(CHUNK.test(chunk('chunk-ABCDEFGH'))).toBe(true);
    expect(CHUNK.test(chunk('flowDiagram-v2-Z9Y8X7W6'))).toBe(true);
    expect(CHUNK.test('extension/dist/webview/chunk-ABCDEFGH.js')).toBe(false);
    expect(CHUNK.test(chunk('chunk-abcdefgh'))).toBe(false);
  });
});
