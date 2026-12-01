// SPEC-PLAT-01: English and German bundles with the same keys, and every string in them.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (file: string) =>
  JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as Record<string, string>;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : name.endsWith('.ts') ? [path] : [];
  });
}

/** The literal first argument of every `t('...')` and `l10n.t('...')` call in src/. */
function runtimeStrings(): Set<string> {
  const found = new Set<string>();
  for (const file of sources(join(ROOT, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) {
      found.add((match[1] ?? '').replace(/\\(.)/g, '$1'));
    }
    // A text in a template or double-quoted literal would not be found above.
    expect(text, file).not.toMatch(/\bt\(\s*[`"]/);
  }
  return found;
}

/** The `%key%` placeholders in package.json. */
function manifestKeys(): Set<string> {
  const text = readFileSync(join(ROOT, 'package.json'), 'utf8');
  return new Set([...text.matchAll(/"%([^%"]+)%"/g)].map((match) => match[1] ?? ''));
}

const sorted = (values: Iterable<string>) => [...values].sort();

describe('localization (SPEC-PLAT-01)', () => {
  it('has the same keys in the English and German package.nls files', () => {
    expect(sorted(Object.keys(read('package.nls.de.json')))).toEqual(
      sorted(Object.keys(read('package.nls.json'))),
    );
  });

  it('has the same keys in the English and German runtime bundles', () => {
    expect(sorted(Object.keys(read('l10n/bundle.l10n.de.json')))).toEqual(
      sorted(Object.keys(read('l10n/bundle.l10n.json'))),
    );
  });

  it('defines every %key% of package.json, and no other', () => {
    expect(sorted(Object.keys(read('package.nls.json')))).toEqual(sorted(manifestKeys()));
  });

  it('has every runtime string of src/ in the bundle, and no other', () => {
    const strings = runtimeStrings();
    expect(strings.size).toBeGreaterThan(0);
    expect(sorted(Object.keys(read('l10n/bundle.l10n.json')))).toEqual(sorted(strings));
  });

  it('keeps the English bundle identical to its keys', () => {
    for (const [key, value] of Object.entries(read('l10n/bundle.l10n.json')))
      expect(value).toBe(key);
  });

  it('keeps the placeholders of every German text', () => {
    const placeholders = (text: string) => sorted(text.match(/\{\d+\}/g) ?? []);
    for (const [key, value] of Object.entries(read('l10n/bundle.l10n.de.json'))) {
      expect(placeholders(value), key).toEqual(placeholders(key));
      expect(value.trim(), key).not.toBe('');
    }
    for (const value of Object.values(read('package.nls.de.json')))
      expect(value.trim()).not.toBe('');
  });

  it('points the manifest at the bundles', () => {
    expect(read('package.json').l10n).toBe('./l10n');
  });
});
