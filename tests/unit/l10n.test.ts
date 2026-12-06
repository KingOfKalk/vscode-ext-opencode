// SPEC-PLAT-01: English and German bundles with the same keys, and every string in them.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { duplicateKeys } from './json-keys';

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

describe('duplicate keys (SPEC-PLAT-01)', () => {
  it.each([
    'package.nls.json',
    'package.nls.de.json',
    'l10n/bundle.l10n.json',
    'l10n/bundle.l10n.de.json',
  ])('%s has no key twice', (file) => {
    expect(duplicateKeys(readFileSync(join(ROOT, file), 'utf8'))).toEqual([]);
  });

  it('finds nothing in 0, 1 and n keys, also 1000', () => {
    expect(duplicateKeys('{}')).toEqual([]);
    expect(duplicateKeys('{ "a": "x" }')).toEqual([]);
    expect(duplicateKeys('{ "a": "1", "b": "1", "c": "1" }')).toEqual([]);
    const many = Object.fromEntries(Array.from({ length: 1000 }, (_, n) => [`key.${n}`, 'text']));
    expect(duplicateKeys(JSON.stringify(many, null, 2))).toEqual([]);
  });

  it('finds a key twice, also with the same value, and once per extra occurrence', () => {
    expect(duplicateKeys('{ "a": "x", "b": "y", "a": "x" }')).toEqual(['a']);
    expect(duplicateKeys('{ "a": "x", "a": "y", "a": "z" }')).toEqual(['a', 'a']);
  });

  it('finds the repeat among 1000 keys and in a very long line', () => {
    const lines = Array.from({ length: 1000 }, (_, n) => `  "key.${n}": "text"`);
    const text = `{\n${[...lines, '  "key.7": "other"'].join(',\n')}\n}`;
    expect(duplicateKeys(text)).toEqual(['key.7']);
    const long = 'x'.repeat(100_000);
    expect(duplicateKeys(`{"a":"${long}","a":"${long}"}`)).toEqual(['a']);
  });

  it('counts a key once per object, not across objects or arrays', () => {
    expect(duplicateKeys('{ "a": { "a": "x" }, "b": [{ "a": 1 }, { "a": 2 }] }')).toEqual([]);
    expect(duplicateKeys('{ "o": { "a": 1, "a": 2 }, "a": 3 }')).toEqual(['a']);
  });

  it('takes only a string before a colon for a key, and reads escapes', () => {
    expect(duplicateKeys('{ "a": "a", "b": "a" }')).toEqual([]);
    expect(duplicateKeys('{ "a\\"b": 1, "c": "a\\"b" }')).toEqual([]);
    expect(duplicateKeys('{ "a" : 1, "\\u0061"\n: 2 }')).toEqual(['a']);
  });
});
