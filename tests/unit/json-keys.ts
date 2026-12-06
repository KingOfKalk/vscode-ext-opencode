// A raw-text scan of JSON for repeated keys: JSON.parse keeps the last one and hides the rest
// (SPEC-PLAT-01), and `jq empty` does not report them either.

/**
 * Every key that occurs more than once in the same object of `text`, once per extra occurrence, in
 * file order. `text` is valid JSON (JSON.parse has accepted it).
 */
export function duplicateKeys(text: string): string[] {
  const found: string[] = [];
  // One entry per open container: the keys of an object seen so far, null for an array.
  const scopes: (Set<string> | null)[] = [];
  let i = 0;
  while (i < text.length) {
    const char = text.charAt(i);
    if (char === '"') {
      let end = i + 1;
      while (text.charAt(end) !== '"') end += text.charAt(end) === '\\' ? 2 : 1;
      const value = JSON.parse(text.slice(i, end + 1)) as string;
      i = end + 1;
      const scope = scopes[scopes.length - 1];
      let next = i;
      while (/\s/.test(text.charAt(next))) next++;
      // A string followed by a colon, inside an object, is a key.
      if (scope && text.charAt(next) === ':') {
        if (scope.has(value)) found.push(value);
        scope.add(value);
      }
      continue;
    }
    if (char === '{') scopes.push(new Set());
    else if (char === '[') scopes.push(null);
    else if (char === '}' || char === ']') scopes.pop();
    i++;
  }
  return found;
}
