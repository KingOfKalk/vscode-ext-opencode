// The filter of the model list (SPEC-CFG-07, #204, #218), shared by both sides: the host filters
// the catalog for a query (`viewModels`), and a page whose host does not (an older one) filters
// the answer itself. Pure: no VS Code API, no DOM.

/**
 * The words of the filter, lower case; empty for none. Every word must be in the model's name, its
 * provider or its ID ("anthropic sonnet"), or in the name of a provider that is not set up.
 */
export function filterWords(filter: string): string[] {
  return filter
    .toLocaleLowerCase()
    .split(/\s+/u)
    .filter((word) => word !== '');
}

/** Whether every word is in the texts (joined): no words match everything. */
export function matchesWords(words: readonly string[], ...texts: string[]): boolean {
  if (words.length === 0) return true;
  const text = texts.join('\n').toLocaleLowerCase();
  return words.every((word) => text.includes(word));
}
