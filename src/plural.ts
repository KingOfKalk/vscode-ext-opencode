// Singular and plural forms of a text that names a count (SPEC-PLAT-01, issue #248). Pure and
// shared: the extension host (`vscode.l10n.t`) and the chat editor webview (`ChatStrings`) both use
// it, so no text says "1 lines". No `vscode` import.

/** The two forms of a text: English and German have no others. */
export interface Plural<T = string> {
  /** The text for a count of exactly one ("1 line added"). */
  readonly one: T;
  /** The text for every other count: 0, 2 and more, and a count that is no whole number. */
  readonly other: T;
}

/**
 * The language the texts are written in: German for `de` and `de-*`, English for every other
 * display language (SPEC-PLAT-01: a language without a bundle shows the English texts, so the
 * English rules apply to them, not those of the display language: French would call 0 "one").
 */
export function textLanguage(language: string): 'en' | 'de' {
  return /^de(?:[-_]|$)/i.test(language) ? 'de' : 'en';
}

const rules = new Map<string, Intl.PluralRules | null>();

function rulesOf(language: 'en' | 'de'): Intl.PluralRules | null {
  const known = rules.get(language);
  if (known !== undefined) return known;
  let made: Intl.PluralRules | null;
  try {
    made = new Intl.PluralRules(language);
  } catch {
    made = null;
  }
  rules.set(language, made);
  return made;
}

/**
 * Which form a count takes in the language of the texts (`Intl.PluralRules`): `one` for 1 only,
 * `other` for 0 ("0 Zeilen"), 2, 1000 and anything that is no whole number (NaN, 1.5).
 */
export function pluralForm(count: number, language: string): keyof Plural {
  if (!Number.isFinite(count)) return 'other';
  const found = rulesOf(textLanguage(language));
  if (found === null) return count === 1 ? 'one' : 'other';
  return found.select(count) === 'one' ? 'one' : 'other';
}

/**
 * The form of `forms` that a count takes. `language` is the display language (`env.language`).
 * Each form is its own text of the l10n bundle (both with `{0}`, so a count like 1,000 is written
 * the same way in either), translated on their own. The bundle test (`tests/unit/l10n.test.ts`)
 * finds them, and fails for a count text that skips this:
 *
 *     plural(n, { one: t(textForOne, n), other: t(textForOther, n) }, vscode.env.language)
 */
export function plural<T>(count: number, forms: Plural<T>, language: string): T {
  return forms[pluralForm(count, language)];
}
