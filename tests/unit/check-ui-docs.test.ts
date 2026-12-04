// scripts/check-ui-docs.mjs: the CI check of docs/ui/ (issue #110), without a browser.
import { describe, expect, it } from 'vitest';
import {
  MAX_BYTES,
  catalogIds,
  manifestDifference,
  parseArgs,
  problems,
  shownImages,
} from '../../scripts/check-ui-docs.mjs';

const manifest = (images: Record<string, { state?: string; ids: string[] }>) => ({
  theme: 'Dark Modern',
  images: Object.fromEntries(
    Object.entries(images).map(([name, image]) => [name, { state: 'a state', ...image }]),
  ),
});

const base = {
  committed: manifest({ 'a.png': { ids: ['chat.app', 'chat.header'] } }),
  catalog: ['chat.app', 'chat.header', 'chat.code-token'],
  sizes: { 'a.png': 1000 },
  shown: ['a.png'],
};

describe('catalogIds and shownImages', () => {
  it('reads the webview rows of the catalog and the pictures', () => {
    const markdown = [
      '| `chat.app` | Chat | x | y | – |',
      '| `view.opencode.sessions` | Sessions | x | y | – |',
      '| `chat.send` | Send | x | y | – |',
      '![The page](ui/overview.png)',
      '![](https://example.com/x.png)',
    ].join('\n');
    expect(catalogIds(markdown)).toEqual(['chat.app', 'chat.send']);
    expect(shownImages(markdown)).toEqual(['overview.png']);
  });

  it('finds nothing in an empty text', () => {
    expect(catalogIds('')).toEqual([]);
    expect(shownImages('')).toEqual([]);
  });
});

describe('problems', () => {
  it('accepts a manifest, images and catalog that agree (chat.code-token needs no image)', () => {
    expect(problems(base)).toEqual([]);
    expect(problems({ ...base, fresh: base.committed, freshSizes: { 'a.png': 1200 } })).toEqual([]);
  });

  it('names a webview ID that is in no image', () => {
    expect(problems({ ...base, catalog: [...base.catalog, 'chat.jump-to-latest'] })).toEqual([
      'chat.jump-to-latest is in docs/ui-elements.md but in no image: add a state that shows it',
    ]);
  });

  it('names an ID of an image that the catalog does not know', () => {
    const committed = manifest({ 'a.png': { ids: ['chat.app', 'chat.header', 'chat.gone'] } });
    expect(problems({ ...base, committed })).toEqual([
      'chat.gone is in an image but not in docs/ui-elements.md',
    ]);
  });

  it('fails when the manifest of the new images differs, and says how', () => {
    const fresh = manifest({
      'a.png': { ids: ['chat.app'] },
      'b.png': { ids: ['chat.header'] },
    });
    const found = problems({ ...base, fresh, freshSizes: {}, shown: ['a.png', 'b.png'] });
    expect(found).toContain('a.png: no longer shows chat.header');
    expect(found).toContain('b.png is new');
    expect(found.some((line) => line.includes('out of date'))).toBe(true);
  });

  it('fails when only the state of an image changed', () => {
    const fresh = manifest({ 'a.png': { state: 'another', ids: ['chat.app', 'chat.header'] } });
    expect(problems({ ...base, fresh, freshSizes: {} })).toContain('a.png: the state changed');
  });

  it('ignores the order of the IDs', () => {
    const fresh = manifest({ 'a.png': { ids: ['chat.header', 'chat.app'] } });
    expect(problems({ ...base, fresh, freshSizes: {} })).toEqual([]);
  });

  it('fails on an image above 150 KB, committed or new, and accepts exactly 150 KB', () => {
    expect(problems({ ...base, sizes: { 'a.png': MAX_BYTES } })).toEqual([]);
    expect(problems({ ...base, sizes: { 'a.png': MAX_BYTES + 1 } })).toEqual([
      'docs/ui/a.png is 150 KB, above 150 KB: crop or split it',
    ]);
    expect(
      problems({ ...base, fresh: base.committed, freshSizes: { 'a.png': 200 * 1024 } }),
    ).toEqual(['the new a.png is 200 KB, above 150 KB: crop or split it']);
  });

  it('fails on a missing image, a stray image and a picture that is not shown', () => {
    const found = problems({ ...base, sizes: { 'stray.png': 10 }, shown: ['ghost.png'] });
    expect(found).toContain('docs/ui/a.png is in the manifest but not committed');
    expect(found).toContain('docs/ui/stray.png is committed but not in the manifest');
    expect(found).toContain('docs/ui-elements.md does not show ui/a.png');
    expect(found).toContain('docs/ui-elements.md shows ui/ghost.png, not in the manifest');
  });

  it('copes with a manifest without images', () => {
    expect(
      problems({ ...base, committed: manifest({}), sizes: {}, shown: [], catalog: [] }),
    ).toEqual([]);
  });
});

describe('manifestDifference', () => {
  it('names a theme change and a vanished image', () => {
    const before = manifest({ 'a.png': { ids: ['chat.app'] } });
    const after = { ...manifest({}), theme: 'Light Modern' };
    expect(manifestDifference(before, after)).toEqual([
      'theme: Dark Modern is now Light Modern',
      'a.png is gone',
    ]);
  });
});

describe('parseArgs', () => {
  it('takes no argument, or --fresh and a directory', () => {
    expect(parseArgs([])).toEqual({ fresh: undefined });
    expect(parseArgs(['--fresh', 'out'])).toEqual({ fresh: 'out' });
    expect(() => parseArgs(['--fresh'])).toThrow(/usage/);
    expect(() => parseArgs(['out'])).toThrow(/usage/);
  });
});
