// SPEC-PLAT-01: English and German bundles with the same keys, and every string in them.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { textLanguage } from '../../src/plural';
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

interface CountText {
  file: string;
  /** `one` or `other` when the text is a form in `{ one: t('...'), other: t('...') }`. */
  form: 'one' | 'other' | undefined;
  text: string;
}

/** Every literal `t('...')` of src/ in source order, with the `one:` or `other:` it stands for. */
function countTexts(): CountText[] {
  return sources(join(ROOT, 'src')).flatMap((file) =>
    [
      ...readFileSync(file, 'utf8').matchAll(/(?:\b(one|other):\s*)?\bt\(\s*'((?:[^'\\]|\\.)*)'/g),
    ].map((match) => ({
      file: file.slice(ROOT.length + 1),
      form: match[1] as 'one' | 'other' | undefined,
      text: (match[2] ?? '').replace(/\\(.)/g, '$1'),
    })),
  );
}

/**
 * The nouns of a text that names a count. A text with `{n}` and then one of them (a few words
 * between: "{0} held messages", "Deny all {0} requests") must be a form of a pair (issue #248),
 * so "1 lines" cannot come back; or be listed in `ALWAYS_PLURAL`.
 */
const COUNT_NOUN =
  /\{\d+\}(?: [A-Za-z-]+){0,3}? (?:characters|lines|files|folders|entries|requests|sessions|subagents|messages|attachments|patterns|commands|targets|items|models|agents|providers|tokens|steps|suggestions|approvals|grants)\b/;

/**
 * The count texts that stay plain, each with the reason its count is never 1 (or 0): a limit that
 * is a constant above 1, a count shown only from a threshold, or a branch that has the one case
 * apart. A new one needs a reason here; a text that can be 1 gets a pair instead.
 */
const ALWAYS_PLURAL: Record<string, string> = {
  'A message with more than {0} attachments can only be removed, not edited.':
    'limit MAX_CONTEXT_ITEMS',
  'Allow for this session ({0} patterns)': 'only on a card with more than one pattern',
  'At most {0} requests can be answered at once.': 'limit MAX_STEP',
  'Deny all {0} requests of this step': 'a step of more than one request',
  'Deny these {0} requests': 'a card of several requests',
  'More than {0} requests of this step are waiting: they cannot be denied at once. Use Stop to end the turn.':
    'limit MAX_STEP',
  'OpenCode changed {0} files with unsaved changes.':
    'the branch for two or more; one has its own text',
  'Saved edit approvals bypass review ({0} among the first {1} saved approvals)':
    'limit MAX_SAVED (10,000)',
  'Saved for this project ({0} among the first {1} saved approvals)': 'limit MAX_SAVED (10,000)',
  'Show all {0} files': 'the block lists 50 first',
  'Show the previous {0} files': 'a page of the changes panel holds 1,000 files',
  'Use OpenCode’s version of {0} files? Your unsaved changes to them will be discarded.':
    'the branch for two or more; one has its own text',
  'Show all {0} lines': 'the output is cut after 200 lines',
  'The answers are too long: {0} characters at most.': 'limit MAX_ANSWER_LENGTH',
  'The draft would be too long: {0} characters at most.': 'limit MAX_PROMPT_LENGTH',
  'The feedback is too long: {0} characters at most.': 'limit MAX_FEEDBACK_LENGTH',
  'The first {0} files of the workspace. Send others from the Explorer.': 'limit MAX_PICK_FILES',
  'The message is too long: {0} characters at most.': 'limit MAX_PROMPT_LENGTH',
  'The message with the lines and unsaved files as text is too long: {0} characters at most.':
    'limit MAX_PROMPT_LENGTH',
  'The name has {0} characters; the middle is not shown (SHA-256 {1}).':
    'a name cut past 100 characters',
  'The reason is too long: {0} characters at most.': 'limit MAX_FEEDBACK_LENGTH',
  'The title is too long: {0} characters, {1} at most.': 'more than the title limit',
  'The workspace path is {0} characters long, but Windows starts OpenCode in a folder of at most {1} characters (MAX_PATH). Move the workspace to a shorter path.':
    'more than MAX_PATH (260)',
  'With the text ({0} characters, the middle not shown): {1}':
    'an argument cut past 500 characters',
  '{0} context items added': 'announced by count only from four chips',
  '{0} has more than {1} entries. Send a folder inside it instead.': 'limit of a folder',
  '{0} of these files changed in the editor since the warning. Discard all their unsaved changes too?':
    '"1 of these files": the noun names the group of two or more',
  '{0} other files lost their unsaved changes too ({1}); Undo in their editors brings them back.':
    'the branch for two or more; one has its own text',
  '{0} attachments did not pass the check; the message stays in the queue. The first: {1}':
    'the branch for two or more; one says its own text',
  '{0} items were not added. The first: {1}': 'the branch for two or more; one says its own text',
  '{0} items were not added in this chat editor and do not go along. They stay here. The first: {1}':
    'the branch for two or more; one says its own text',
  '{0} items stay in this chat editor. The first: {1}':
    'the branch for two or more; one says its own text',
  '{0} of {1} tokens': 'the context limit of a model, in thousands',
  '{0} requests': 'the heading of a card of several requests',
  '{0} requests are waiting': 'shown from COUNT_FROM (4) requests',
  '{0} requests: {1}': 'a group of two or more; one says its own text',
  '{0} sessions need you': 'more than MAX_NOTIFICATIONS (3)',
  '{0} sessions were set to unattended outside this window. Their requests are not approved automatically; set a session to unattended here to allow it.':
    'more than MAX_WIDENED_NOTICES',
};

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

  it('has every text that names a count as singular and plural form, or says why not (#248)', () => {
    const texts = countTexts();
    const unlisted = texts.filter(
      (entry) =>
        entry.form === undefined && COUNT_NOUN.test(entry.text) && !(entry.text in ALWAYS_PLURAL),
    );
    // A text such as "{0} lines added" without its other form: the helper `plural` picks one of two.
    expect(unlisted.map((entry) => `${entry.file}: ${entry.text}`)).toEqual([]);
    // No stale entry: the text of the list still is a plain `t(...)` somewhere.
    const plain = new Set(texts.filter((entry) => entry.form === undefined).map((e) => e.text));
    expect(Object.keys(ALWAYS_PLURAL).filter((text) => !plain.has(text))).toEqual([]);
    for (const text of Object.keys(ALWAYS_PLURAL)) expect(text, text).toMatch(COUNT_NOUN);
  });

  it('writes the two forms of a count text side by side, `one` first, and they differ (#248)', () => {
    const forms = countTexts().filter((entry) => entry.form !== undefined);
    expect(forms.length).toBeGreaterThanOrEqual(60);
    for (const file of new Set(forms.map((entry) => entry.file))) {
      const mine = forms.filter((entry) => entry.file === file);
      mine.forEach((entry, index) => {
        expect(entry.form, `${file}: ${entry.text}`).toBe(index % 2 === 0 ? 'one' : 'other');
        const other = mine[index + 1];
        if (entry.form === 'one' && other) {
          expect(entry.text, file).not.toBe(other.text);
          // The `other` form names the count; `one` may say "the" (no `{0}`).
          expect(other.text, other.text).toMatch(/\{\d\}/);
        }
      });
      expect(mine.length % 2, file).toBe(0);
    }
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

  // SPEC-PLAT-01 AC-2
  describe('display language French shows English (the fallback of the bundles)', () => {
    /** The language tags of the files `<prefix>.<tag>.json` in `dir`; `''` for the English default. */
    const tagsOf = (dir: string, prefix: string) =>
      readdirSync(join(ROOT, dir))
        .map((name) =>
          new RegExp(`^${prefix.replace('.', '\\.')}(?:\\.([A-Za-z-]+))?\\.json$`).exec(name),
        )
        .filter((match) => match !== null)
        .map((match) => match[1] ?? '')
        .sort();

    it('ships the English default and German only, so every other language falls back to English', () => {
      expect(tagsOf('l10n', 'bundle.l10n')).toEqual(['', 'de']);
      expect(tagsOf('.', 'package.nls')).toEqual(['', 'de']);
      // The default files are the English source: the runtime bundle's texts are their keys.
      for (const [key, value] of Object.entries(read('l10n/bundle.l10n.json'))) {
        expect(value).toBe(key);
      }
    });

    it.each(['fr', 'fr-FR', 'fr-CA', 'fr-BE', 'FR', 'fr_FR'])(
      'no file of %s, none that a French tag would pick; the plural and number forms are English',
      (language) => {
        for (const [dir, prefix] of [
          ['l10n', 'bundle.l10n'],
          ['.', 'package.nls'],
        ] as const) {
          const picked = tagsOf(dir, prefix).filter(
            (tag) =>
              tag !== '' &&
              (language.toLowerCase() === tag || language.toLowerCase().startsWith(`${tag}-`)),
          );
          expect(picked, `${prefix} for ${language}`).toEqual([]);
        }
        expect(textLanguage(language)).toBe('en');
      },
    );

    it('picks German for de and de-*, and nothing else', () => {
      for (const language of ['de', 'de-AT', 'DE-ch', 'de_DE']) {
        expect(textLanguage(language), language).toBe('de');
      }
      for (const language of ['en', 'en-GB', 'fr', 'es', 'deu', 'dex', 'zh-cn', '']) {
        expect(textLanguage(language), language).toBe('en');
      }
    });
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
