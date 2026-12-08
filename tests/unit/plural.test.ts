// SPEC-PLAT-01, issue #248: the singular and plural forms of every text that names a count, in
// English and German, for 0, 1, 2 and 1,000 (and the edges of the helper itself).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chatStrings } from '../../src/chat/strings';
import type { Translate } from '../../src/instance/messages';
import { removalPhrase } from '../../src/permissions/approvals';
import { type Plural, plural, pluralForm, textLanguage } from '../../src/plural';
import { statusBarView } from '../../src/ui/statusBarText';
import { leftOut } from '../../src/chat/pickerCommands';
import { counted } from '../../src/webview/format';

const ROOT = join(import.meta.dirname, '..', '..');
const bundle = (file: string) =>
  JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as Record<string, string>;
const BUNDLES = { en: bundle('l10n/bundle.l10n.json'), de: bundle('l10n/bundle.l10n.de.json') };

/** `vscode.l10n.t` with a real bundle: the text of the language, `{0}`, `{1}` filled in. */
function translate(language: 'en' | 'de'): Translate {
  return (message, ...args) =>
    (BUNDLES[language][message] ?? message).replace(/\{(\d+)\}/g, (_, index: string) =>
      String(args[Number(index)]),
    );
}

const COUNTS = [0, 1, 2, 1000];

describe('the helper (SPEC-PLAT-01)', () => {
  const forms: Plural = { one: 'one', other: 'other' };

  it('takes one for exactly 1, other for 0, 2, 1,000 and very large counts', () => {
    for (const language of ['en', 'en-us', 'de', 'de-AT']) {
      expect(pluralForm(1, language), language).toBe('one');
      for (const count of [0, 2, 3, 1000, 1_000_000, Number.MAX_SAFE_INTEGER]) {
        expect(pluralForm(count, language), `${language} ${String(count)}`).toBe('other');
      }
    }
  });

  it('takes other for what is no whole number', () => {
    for (const count of [Number.NaN, Infinity, -Infinity, 1.5, 0.5]) {
      expect(pluralForm(count, 'en')).toBe('other');
    }
  });

  it('follows the language of the texts: every language but German shows the English texts', () => {
    expect(textLanguage('de')).toBe('de');
    expect(textLanguage('DE-ch')).toBe('de');
    expect(textLanguage('de_AT')).toBe('de');
    for (const language of ['en', 'fr', 'ru', 'pl', 'deu', 'dex', '', 'not a language!']) {
      expect(textLanguage(language), language).toBe('en');
    }
    // French calls 0 "one" ("0 fichier"); the English texts it shows do not.
    expect(pluralForm(0, 'fr')).toBe('other');
    expect(pluralForm(1, 'fr')).toBe('one');
    expect(pluralForm(0, '')).toBe('other');
  });

  it('picks the form of a pair, also for texts that are no strings', () => {
    expect(plural(1, forms, 'en')).toBe('one');
    expect(plural(0, forms, 'de')).toBe('other');
    expect(plural(2, { one: 1, other: 2 }, 'en')).toBe(2);
  });

  it('writes the count into the text of the webview', () => {
    const files: Plural = { one: '{0} file', other: '{0} files' };
    expect(COUNTS.map((count) => counted(files, count, 'en'))).toEqual([
      '0 files',
      '1 file',
      '2 files',
      '1000 files',
    ]);
    expect(counted(files, 1000, 'en', '1,000')).toBe('1,000 files');
    expect(counted(files, 1, 'en', '999+')).toBe('999+ file');
    expect(counted({ one: '{0} of {1} was', other: '{0} of {1} were' }, 3, 'en', '1', '3')).toBe(
      '1 of 3 were',
    );
  });
});

/** Every pair of texts in an object, by its path. */
function pairs(value: unknown, path = ''): [string, Plural][] {
  if (typeof value !== 'object' || value === null) return [];
  const record = value as Record<string, unknown>;
  if (typeof record['one'] === 'string' && typeof record['other'] === 'string') {
    return [[path, { one: record['one'], other: record['other'] }]];
  }
  return Object.entries(record).flatMap(([key, child]) =>
    pairs(child, path === '' ? key : `${path}.${key}`),
  );
}

describe.each(['en', 'de'] as const)(
  'the texts of the chat editor, %s (issue #248)',
  (language) => {
    const all = pairs(chatStrings(translate(language)));

    it('has every count text as a pair of its own, in the bundle of the language', () => {
      expect(all.length).toBeGreaterThanOrEqual(25);
      for (const [path, forms] of all) {
        expect(forms.one, path).not.toBe('');
        expect(forms.other, path).not.toBe('');
        // The host passes `{0}` through: the webview fills it in.
        expect(forms.one, path).toMatch(/\{\d\}/);
        expect(forms.other, path).toMatch(/\{\d\}/);
        if (language === 'en') expect(forms.one, path).not.toBe(forms.other);
      }
    });

    it.each(COUNTS)('writes %i with the form of that count', (count) => {
      for (const [path, forms] of all) {
        const text = counted(forms, count, language);
        // `one` for 1 only; German 0 takes the plural, like 2 and 1,000.
        const expected = (count === 1 ? forms.one : forms.other).replaceAll('{0}', String(count));
        expect(text, path).toBe(expected);
        expect(text, path).toContain(String(count));
      }
    });
  },
);

describe('the texts people read (SPEC-PLAT-01, issue #248)', () => {
  // [path, language, count, text]: the lines added, removed, files, changes, messages, ...
  const strings = (language: 'en' | 'de') => chatStrings(translate(language));
  const say = (language: 'en' | 'de', path: string, count: number, ...more: string[]) => {
    const found = pairs(strings(language)).find(([name]) => name === path);
    if (found === undefined) throw new Error(`no pair ${path}`);
    return counted(found[1], count, language, String(count), ...more);
  };

  it('the lines of a diff row: "1 line added", never "1 lines added"', () => {
    expect([0, 1, 2, 1000].map((count) => say('en', 'changes.lines', count, '3'))).toEqual([
      '0 lines added, 3 removed',
      '1 line added, 3 removed',
      '2 lines added, 3 removed',
      '1000 lines added, 3 removed',
    ]);
    expect([0, 1, 2, 1000].map((count) => say('de', 'changes.lines', count, '3'))).toEqual([
      '0 Zeilen hinzugefügt, 3 entfernt',
      '1 Zeile hinzugefügt, 3 entfernt',
      '2 Zeilen hinzugefügt, 3 entfernt',
      '1000 Zeilen hinzugefügt, 3 entfernt',
    ]);
  });

  it('the files an answer changed', () => {
    expect(COUNTS.map((count) => say('en', 'answerFinishedFiles', count))).toEqual([
      'Answer finished, 0 files changed',
      'Answer finished, 1 file changed',
      'Answer finished, 2 files changed',
      'Answer finished, 1000 files changed',
    ]);
    expect(COUNTS.map((count) => say('de', 'answerFinishedFiles', count))).toEqual([
      'Antwort fertig, 0 Dateien geändert',
      'Antwort fertig, 1 Datei geändert',
      'Antwort fertig, 2 Dateien geändert',
      'Antwort fertig, 1000 Dateien geändert',
    ]);
  });

  it('subagents, queued messages and suggestions: the verb follows too', () => {
    expect(COUNTS.map((count) => say('en', 'subagentsWorking', count))).toEqual([
      '0 subagents are working',
      '1 subagent is working',
      '2 subagents are working',
      '1000 subagents are working',
    ]);
    expect(COUNTS.map((count) => say('de', 'subagentsWorking', count))).toEqual([
      '0 Subagenten arbeiten',
      '1 Subagent arbeitet',
      '2 Subagenten arbeiten',
      '1000 Subagenten arbeiten',
    ]);
    expect(COUNTS.map((count) => say('en', 'queue.count', count))).toEqual([
      '0 queued messages',
      '1 queued message',
      '2 queued messages',
      '1000 queued messages',
    ]);
    expect(COUNTS.map((count) => say('de', 'completion.count', count))).toEqual([
      '0 Vorschläge',
      '1 Vorschlag',
      '2 Vorschläge',
      '1000 Vorschläge',
    ]);
  });

  it('the permission card: what is not shown', () => {
    expect(COUNTS.map((count) => say('en', 'permission.unlistedCommands', count))).toEqual([
      '0 commands are not shown.',
      '1 command is not shown.',
      '2 commands are not shown.',
      '1000 commands are not shown.',
    ]);
    expect(COUNTS.map((count) => say('de', 'permission.unlistedTargets', count))).toEqual([
      '0 Ziele werden nicht angezeigt.',
      '1 Ziel wird nicht angezeigt.',
      '2 Ziele werden nicht angezeigt.',
      '1000 Ziele werden nicht angezeigt.',
    ]);
    expect(COUNTS.map((count) => say('en', 'permission.commandCut', count))).toEqual([
      'Long command: 0 more characters are not shown.',
      'Long command: 1 more character is not shown.',
      'Long command: 2 more characters are not shown.',
      'Long command: 1000 more characters are not shown.',
    ]);
  });

  it('a count that is not the first placeholder: the form follows the count, not {0}', () => {
    const tooMany = strings('en').context?.tooMany;
    if (tooMany === undefined) throw new Error('no tooMany');
    expect(COUNTS.map((count) => counted(tooMany, count, 'en', '100', String(count)))).toEqual([
      'At most 100 context items go with one message; 0 were not added.',
      'At most 100 context items go with one message; 1 was not added.',
      'At most 100 context items go with one message; 2 were not added.',
      'At most 100 context items go with one message; 1000 were not added.',
    ]);
  });

  it('the limits of the picker lists and the metrics', () => {
    expect(COUNTS.map((count) => say('en', 'pickers.moreAgents', count))).toEqual([
      '0 more agents are not listed.',
      '1 more agent is not listed.',
      '2 more agents are not listed.',
      '1000 more agents are not listed.',
    ]);
    expect(COUNTS.map((count) => say('de', 'metrics.tokens', count))).toEqual([
      '0 Tokens',
      '1 Token',
      '2 Tokens',
      '1000 Tokens',
    ]);
    expect(COUNTS.map((count) => say('en', 'metrics.steps', count))).toEqual([
      '0 answer steps',
      '1 answer step',
      '2 answer steps',
      '1000 answer steps',
    ]);
  });
});

describe('the texts of the extension host (issue #248)', () => {
  const grants = (count: number) => ({
    saved: [],
    grants: new Map(),
    grantCount: count,
  });

  it('the saved approvals and session grants of a confirmation', () => {
    for (const language of ['en', 'de'] as const) {
      const t = translate(language);
      const phrase = (count: number) => removalPhrase(grants(count), t, language);
      expect(COUNTS.map(phrase)).toEqual(
        language === 'en'
          ? ['0 session grants', '1 session grant', '2 session grants', '1000 session grants']
          : [
              '0 Sitzungsfreigaben',
              '1 Sitzungsfreigabe',
              '2 Sitzungsfreigaben',
              '1000 Sitzungsfreigaben',
            ],
      );
    }
  });

  it('the models and providers a Quick Pick leaves out', () => {
    const picks = (moreModels: number, moreProviders: number) =>
      ({ moreModels, moreProviders }) as Parameters<typeof leftOut>[0];
    expect(leftOut(picks(0, 0), 'en')).toBeUndefined();
    expect(COUNTS.map((count) => leftOut(picks(count, 0), 'en'))).toEqual([
      undefined,
      '1 more model is not listed.',
      '2 more models are not listed.',
      '1000 more models are not listed.',
    ]);
    expect(leftOut(picks(1, 1), 'en')).toBe(
      '1 more model is not listed. 1 more provider that is not set up is not listed.',
    );
    expect(COUNTS.map((count) => leftOut(picks(0, count), 'de'))).toEqual([
      undefined,
      '1 more provider that is not set up is not listed.',
      '2 more providers that are not set up are not listed.',
      '1000 more providers that are not set up are not listed.',
    ]);
  });

  it('the subagents of the Status Bar', () => {
    const summary = (subagents: number) => ({
      open: 3,
      working: 0,
      waiting: 0,
      subagents,
      hidden: 0,
      lines: [],
    });
    const connected = { state: 'connected' } as Parameters<typeof statusBarView>[0];
    for (const language of ['en', 'de'] as const) {
      const labels = COUNTS.map(
        (count) => statusBarView(connected, translate(language), summary(count), language).label,
      );
      const words =
        language === 'en'
          ? ['subagent running', 'subagents running']
          : ['Subagent aktiv', 'Subagenten aktiv'];
      expect(labels[1]).toContain(`1 ${words[0] ?? ''}`);
      expect(labels[2]).toContain(`2 ${words[1] ?? ''}`);
      expect(labels[3]).toContain(`1000 ${words[1] ?? ''}`);
      // 0: no subagent part at all.
      expect(labels[0]).not.toContain(words[1] ?? '');
    }
  });
});
