import { describe, expect, it } from 'vitest';
import {
  OPTIONAL_FILES,
  REQUIRED_FILES,
  TAB_ICONS,
  compareListing,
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
  it('requires the manifest, its l10n files, the icons, the user guide, the bundles, the notices, readme, license and vsce metadata', () => {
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
        ...TAB_ICONS,
        'extension/package.json',
        'extension/package.nls.json',
        'extension/package.nls.de.json',
        'extension/l10n/bundle.l10n.json',
        'extension/l10n/bundle.l10n.de.json',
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
