// A style sheet of the chat editor as jsdom can apply it: jsdom reads no native nesting and
// resolves no `var()` in a shorthand and no `calc()`, so the sheet is flattened first (esbuild, in
// a child process: it does not run inside jsdom), its tokens filled in from `tokens.css` and the
// arithmetic done. A browser lays out nothing here: one line (`1lh`) is a fixed `LINE` and the unit
// of the layout grid (#132), half a line, `UNIT`; the E2E tests measure the real page.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const STYLES = join(import.meta.dirname, '..', '..', 'src', 'webview', 'styles');

/** What `1lh` is in these tests, in px. */
export const LINE = 20;
/** The unit of the grid, half a line (`--oc-grid`), in px. */
export const UNIT = LINE / 2;

/** The tokens of `tokens.css`, by name, as written. */
export function tokens(): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of readFileSync(join(STYLES, 'tokens.css'), 'utf8').matchAll(
    /(--oc-[\w-]+):\s*([^;]+);/g,
  )) {
    found.set(match[1] ?? '', (match[2] ?? '').replace(/\s+/g, ' ').trim());
  }
  return found;
}

/** A number with or without px; `undefined` for anything else (another unit, a word). */
function number(token: string): { value: number; px: boolean } | undefined {
  const match = /^(-?\d*\.?\d+)(px)?$/.exec(token);
  return match ? { value: Number(match[1]), px: match[2] === 'px' } : undefined;
}

/** The arithmetic of a `calc()` without parentheses: `*` and `/` first, then `+` and `-`. */
function arithmetic(expression: string): string | undefined {
  const tokens = expression.match(/-?\d*\.?\d+(?:px)?|[+\-*/]|\S+/g) ?? [];
  const values: { value: number; px: boolean }[] = [];
  const operators: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (index % 2 === 1) {
      if (!/^[+\-*/]$/.test(token)) return undefined;
      operators.push(token);
      continue;
    }
    const value = number(token);
    if (!value) return undefined;
    values.push(value);
  }
  if (values.length !== operators.length + 1) return undefined;
  for (let index = 0; index < operators.length;) {
    const operator = operators[index];
    if (operator !== '*' && operator !== '/') {
      index++;
      continue;
    }
    const [left, right] = [values[index], values[index + 1]];
    if (!left || !right) return undefined;
    values.splice(index, 2, {
      value: operator === '*' ? left.value * right.value : left.value / right.value,
      px: left.px || right.px,
    });
    operators.splice(index, 1);
  }
  let result = values[0];
  for (const [index, operator] of operators.entries()) {
    const next = values[index + 1];
    if (!result || !next) return undefined;
    result = {
      value: operator === '+' ? result.value + next.value : result.value - next.value,
      px: result.px || next.px,
    };
  }
  if (!result) return undefined;
  const rounded = Math.round(result.value * 1000) / 1000;
  return result.px ? `${String(rounded)}px` : String(rounded);
}

/** `value` with its tokens filled in (`--oc-grid` as `UNIT`, `1lh` as `LINE`), arithmetic done. */
export function resolve(value: string, known: Map<string, string> = tokens()): string {
  const pattern = /var\((--oc-[\w-]+)\)/g;
  let result = value;
  for (let round = 0; round < 10 && pattern.test(result); round++) {
    result = result.replace(pattern, (whole, name: string) =>
      name === '--oc-grid' ? `${String(UNIT)}px` : (known.get(name) ?? whole),
    );
  }
  result = result.replace(/(?<![\w.-])1lh\b/g, `${String(LINE)}px`);
  // Innermost first: a `calc(...)` or a bare group, never another function's arguments.
  for (let round = 0; round < 10; round++) {
    const next = result.replace(
      /(?<![\w-])(?:calc)?\(([^()]*)\)/g,
      (whole, inner: string) => arithmetic(inner.trim()) ?? whole,
    );
    if (next === result) break;
    result = next;
  }
  return result;
}

/** The sheet `file` (in `styles/`), flat and with its tokens resolved. */
export function flatSheet(file: string): string {
  const flat = execFileSync(
    process.execPath,
    [
      '-e',
      "const { transformSync } = require('esbuild'); process.stdout.write(transformSync(require('node:fs').readFileSync(process.argv[1], 'utf8'), { loader: 'css', target: 'chrome100' }).code)",
      join(STYLES, file),
    ],
    { encoding: 'utf8' },
  );
  const known = tokens();
  return flat.replace(/[^;{}]*var\(--oc-[^;{}]*/g, (declaration) => resolve(declaration, known));
}
