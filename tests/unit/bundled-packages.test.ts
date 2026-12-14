// The license notices of the webview bundle (esbuild.mjs): every bundled package, a nested one as
// itself.
import { describe, expect, it } from 'vitest';
import {
  bundledPackages,
  DECLARED_LICENSES,
  isLicenseFile,
  isNoticeFile,
  licenseOf,
  sourceOf,
} from '../../scripts/bundled-packages.mjs';

describe('bundledPackages', () => {
  it('names every package of the inputs once, a nested package as itself in its own directory', () => {
    expect(
      bundledPackages([
        'src/webview/app.tsx',
        'node_modules/markdown-it/dist/index.cjs.js',
        'node_modules/markdown-it/lib/x.mjs',
        'node_modules/markdown-it/node_modules/entities/dist/esm/decode.js',
        'node_modules/entities/lib/index.js',
        'node_modules/@mdit/plugin-tasklist/dist/index.js',
        'node_modules/@scope/a/node_modules/@other/b/index.js',
      ]),
    ).toEqual([
      { name: '@mdit/plugin-tasklist', dir: 'node_modules/@mdit/plugin-tasklist' },
      { name: '@other/b', dir: 'node_modules/@scope/a/node_modules/@other/b' },
      { name: 'entities', dir: 'node_modules/entities' },
      { name: 'entities', dir: 'node_modules/markdown-it/node_modules/entities' },
      { name: 'markdown-it', dir: 'node_modules/markdown-it' },
    ]);
  });
});

// Issue 390: Mermaid's packages name their license files in other ways, and khroma declares none.
describe('license notices', () => {
  it.each([
    'LICENSE',
    'LICENSE.txt',
    'LICENSE.md',
    'LICENSE-MIT',
    'LICENSE.BSD',
    'LICENCE',
    'LICENCE.md',
    'license',
    'license.txt',
    'License',
    'COPYING',
  ])('takes %s as a license file', (file) => {
    expect(isLicenseFile(file)).toBe(true);
  });

  it.each(['NOTICE', 'README.md', 'license.js', 'licenses.json', 'package.json', 'LICENSE.ts'])(
    'does not take %s',
    (file) => {
      expect(isLicenseFile(file)).toBe(false);
    },
  );

  it.each([
    'NOTICE',
    'NOTICE.txt',
    'notice.md',
    'THIRD_PARTY_NOTICES',
    'THIRD-PARTY-NOTICES.md',
    'ThirdPartyNotices.txt',
  ])('takes %s as a notice that goes with the license (mermaid: THIRD_PARTY_NOTICES)', (file) => {
    expect(isNoticeFile(file)).toBe(true);
  });

  it.each(['LICENSE', 'README.md', 'notice.js', 'NOTICES.json', 'third_party', 'package.json'])(
    'does not take %s as a notice',
    (file) => {
      expect(isNoticeFile(file)).toBe(false);
    },
  );

  it('takes the license of package.json, the old list, else a declared one, else fails', () => {
    expect(licenseOf('a', { license: 'MIT' })).toBe('MIT');
    expect(licenseOf('a', { licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] })).toBe(
      'MIT OR Apache-2.0',
    );
    expect(licenseOf('khroma', {})).toBe(DECLARED_LICENSES.khroma);
    expect(() => licenseOf('unknown', {})).toThrow('unknown declares no license');
    expect(() => licenseOf('unknown', { license: '' })).toThrow();
  });

  it('names the source of a package as a web URL', () => {
    expect(sourceOf({ repository: { url: 'git+https://github.com/kieler/elkjs.git' } })).toBe(
      'https://github.com/kieler/elkjs',
    );
    expect(sourceOf({ repository: 'github:cure53/DOMPurify' })).toBe(
      'https://github.com/cure53/DOMPurify',
    );
    expect(sourceOf({ repository: 'owner/name' })).toBe('https://github.com/owner/name');
    expect(sourceOf({ repository: 'git://github.com/a/b.git' })).toBe('https://github.com/a/b');
    expect(sourceOf({ repository: 'git@github.com:a/b.git' })).toBe('https://github.com/a/b');
    expect(sourceOf({})).toBeUndefined();
    expect(sourceOf({ repository: '' })).toBeUndefined();
  });
});
