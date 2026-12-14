// The extension's OpenCode configuration layer (SPEC-CFG-01, SPEC-INST-03; FR-CFG-09, FR-CHAT-16.2):
// what goes into `OPENCODE_CONFIG_CONTENT` of the own instance. Pure: the files are read by
// configFiles.ts, the result is passed to the spawn by host.ts. The behaviour of OpenCode it relies
// on is pinned by the probes of #389 on 2.4.1–2.4.3 (`probes-instructions`, `probes-todo`):
// - P1: the config files OpenCode reads, lowest priority first (`userConfigFiles`);
// - P4: one `OPENCODE_CONFIG_CONTENT` is one layer, read as JSONC; a value that is no JSON object
//   is dropped without a word. So a user's own value is merged with ours, never replaced;
// - P5: `experimental.todo: true` in this layer wins over a user's explicit `false`, and
//   `OPENCODE_FLAGS=todo` does not yield to it either: the todo tool goes on only when no layer the
//   user wrote sets the key (`setsTodo`), and `OPENCODE_FLAGS` is never used.
import { dirname, join, resolve } from 'node:path';

/** A JSON object as parsed. */
export type JsonObject = Record<string, unknown>;

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * JSONC as OpenCode reads it (P1, P4): JSON with `//` and `/* *\/` comments and trailing commas
 * before `}` or `]`, outside strings; a leading byte order mark is ignored. Undefined for anything
 * that does not parse.
 */
export function parseJsonc(text: string): unknown {
  let out = '';
  let at = text.startsWith('\uFEFF') ? 1 : 0;
  /** The index in `out` of a comma that may turn out to be a trailing one. */
  let comma = -1;
  while (at < text.length) {
    const char = text[at] ?? '';
    if (char === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      if (end >= text.length) return undefined;
      out += text.slice(at, end + 1);
      comma = -1;
      at = end + 1;
    } else if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && text[at] !== '\n') at += 1;
    } else if (char === '/' && text[at + 1] === '*') {
      const end = text.indexOf('*/', at + 2);
      if (end < 0) return undefined;
      out += ' ';
      at = end + 2;
    } else {
      if ((char === '}' || char === ']') && comma >= 0) {
        out = out.slice(0, comma) + out.slice(comma + 1);
      }
      if (char === ',') comma = out.length;
      else if (!/\s/.test(char)) comma = -1;
      out += char;
      at += 1;
    }
  }
  try {
    return JSON.parse(out) as unknown;
  } catch {
    return undefined;
  }
}

/** The JSON object of a JSONC text, undefined for anything else (not JSON, an array, `null`, ...). */
export function jsoncObject(text: string | undefined): JsonObject | undefined {
  if (text === undefined) return undefined;
  const value = parseJsonc(text);
  return isJsonObject(value) ? value : undefined;
}

/** The part of the environment that names the config files. */
export interface ConfigEnvironment {
  OPENCODE_CONFIG_DIR?: string | undefined;
  OPENCODE_CONFIG?: string | undefined;
  XDG_CONFIG_HOME?: string | undefined;
}

/** The names OpenCode reads in the session folder itself, in this order (P1). */
export const FOLDER_CONFIG_FILES = [
  'opencode.json',
  'opencode.jsonc',
  join('.opencode', 'opencode.json'),
  join('.opencode', 'opencode.jsonc'),
] as const;

/**
 * The config files OpenCode 2.4.1–2.4.3 reads for a session in `folder`, lowest priority first
 * (P1, `probes-instructions` "P1 (SPEC-CFG-01, the [VERIFY] file list)" and "P1 (SPEC-CFG-01, the
 * folders above)"): the global `opencode.json` and `opencode.jsonc` in `$XDG_CONFIG_HOME/opencode`
 * (default `~/.config/opencode`), or in `OPENCODE_CONFIG_DIR` instead; the file in
 * `OPENCODE_CONFIG`; the `opencode.json` of every folder above `folder`, from the filesystem root
 * down (the walk does not stop at a Git root); the folder's `opencode.json`, `opencode.jsonc`,
 * `.opencode/opencode.json` and `.opencode/opencode.jsonc`. `OPENCODE_CONFIG_CONTENT` ranks above
 * them all. Not read by OpenCode, so not here: `config.json`, `~/.opencode`. A relative
 * `OPENCODE_CONFIG` is read against the working directory of the instance, which is the session root
 * folder `folder`, and `~` is not expanded (P1 "a relative OPENCODE_CONFIG", #407).
 */
export function userConfigFiles(env: ConfigEnvironment, folder: string, home: string): string[] {
  const global =
    nonEmpty(env.OPENCODE_CONFIG_DIR) ??
    join(nonEmpty(env.XDG_CONFIG_HOME) ?? join(home, '.config'), 'opencode');
  const files = [join(global, 'opencode.json'), join(global, 'opencode.jsonc')];
  const custom = nonEmpty(env.OPENCODE_CONFIG);
  if (custom !== undefined) files.push(resolve(folder, custom));
  const above: string[] = [];
  for (let dir = dirname(folder); ; dir = dirname(dir)) {
    above.unshift(join(dir, 'opencode.json'));
    if (dirname(dir) === dir) break;
  }
  // `dirname` of a root is the root: a session folder that is a root has no folder above.
  if (dirname(folder) !== folder) files.push(...above);
  files.push(...FOLDER_CONFIG_FILES.map((name) => join(folder, name)));
  return files;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === '' ? undefined : value;

/**
 * Whether a config layer sets `experimental.todo`, to any value (P5, FR-CHAT-16.2): then the
 * extension leaves the key to the user, `true` or `false`. A file that is missing or does not parse
 * sets nothing (SPEC-CFG-01: "parse errors mean not set").
 */
export const setsTodo = (layer: JsonObject | undefined): boolean =>
  isJsonObject(layer?.experimental) && layer.experimental.todo !== undefined;

/** A user's own `OPENCODE_CONFIG_CONTENT` (P4). */
export type UserContent =
  /** Not set, or empty: OpenCode would read nothing from it either. */
  | { kind: 'none' }
  | { kind: 'object'; value: JsonObject }
  /** Set, but no JSON object (not JSON, an array, `null`, a number, ...). */
  | { kind: 'invalid' };

/**
 * Reads a user's `OPENCODE_CONFIG_CONTENT` as OpenCode does (JSONC). An empty value (or only white
 * space) counts as not set: OpenCode drops it (P4), so ours takes its place without losing a key.
 */
export function userContentOf(raw: string | undefined): UserContent {
  if (raw === undefined || raw.trim() === '') return { kind: 'none' };
  const value = jsoncObject(raw);
  return value ? { kind: 'object', value } : { kind: 'invalid' };
}

/** What the extension wants in its layer. */
export interface OurConfig {
  /** The absolute path of the combined instructions file (SPEC-CFG-04); none if it failed. */
  instructions?: string | undefined;
  /** Turn the todo tool on: only when no layer of the user sets `experimental.todo`. */
  todo: boolean;
}

/** Why the extension's keys are not in the layer. */
export type ContentProblem =
  /** A user's `OPENCODE_CONFIG_CONTENT` that is no JSON object: passed on as it is (F1). */
  | 'userContentInvalid'
  /** A user's `instructions` in `OPENCODE_CONFIG_CONTENT` that is no list: ours cannot join it. */
  | 'userInstructionsNotList';

export interface BuiltContent {
  /**
   * The value for `OPENCODE_CONFIG_CONTENT`; undefined: the variable is left as the extension host
   * has it (unset, or a user's value the extension does not change).
   */
  value: string | undefined;
  /** The combined instructions file is in the layer. */
  instructions: boolean;
  /** `experimental.todo: true` is in the layer. */
  todo: boolean;
  problem?: ContentProblem;
}

/**
 * The extension's layer (SPEC-CFG-01): only the keys it owns, `instructions` and
 * `experimental.todo`, merged into a user's own `OPENCODE_CONFIG_CONTENT` (F1, P4, FR-CFG-09): the
 * user's keys stay as they are, our file is added to the end of their `instructions`. A user's value
 * that is no JSON object is passed on unchanged, without ours (the caller warns).
 */
export function configContent(ours: OurConfig, user: UserContent): BuiltContent {
  if (user.kind === 'invalid') {
    return { value: undefined, instructions: false, todo: false, problem: 'userContentInvalid' };
  }
  const merged: JsonObject = user.kind === 'object' ? { ...user.value } : {};
  let instructions = false;
  let problem: ContentProblem | undefined;
  if (ours.instructions !== undefined) {
    const theirs = merged.instructions;
    if (theirs === undefined) {
      merged.instructions = [ours.instructions];
      instructions = true;
    } else if (Array.isArray(theirs)) {
      merged.instructions = theirs.includes(ours.instructions)
        ? theirs
        : [...(theirs as unknown[]), ours.instructions];
      instructions = true;
    } else {
      problem = 'userInstructionsNotList';
    }
  }
  let todo = false;
  if (ours.todo && !setsTodo(merged)) {
    const experimental = merged.experimental;
    if (experimental === undefined || isJsonObject(experimental)) {
      merged.experimental = { ...(experimental ?? {}), todo: true };
      todo = true;
    }
  }
  const changed = instructions || todo;
  return {
    value: changed ? JSON.stringify(merged) : undefined,
    instructions,
    todo,
    ...(problem === undefined ? {} : { problem }),
  };
}

/** What `GET /api/config` says of the effective configuration (SPEC-CFG-01, logged at debug). */
export interface EffectiveConfig {
  /** Config documents (files and the content layer). */
  documents: number;
  /** Entries of `instructions`, summed over the documents (OpenCode unions them). */
  instructions: number;
  /** The `experimental.todo` of the highest document that sets it; undefined if none does. */
  todo: unknown;
  /** Whether our instructions file is named by a document. */
  ours: boolean;
}

/**
 * Reads the answer of `GET /api/config?location[directory]=…` (P1: a bare list, lowest priority
 * first, `{type: "document", path?, info}`; `OPENCODE_FLAGS` shows in none, P5).
 */
export function effectiveConfig(body: unknown, ourFile: string | undefined): EffectiveConfig {
  const documents = (Array.isArray(body) ? (body as unknown[]) : [])
    .filter(isJsonObject)
    .filter((entry) => entry.type === 'document' && isJsonObject(entry.info))
    .map((entry) => entry.info as JsonObject);
  let instructions = 0;
  let todo: unknown;
  let ours = false;
  for (const info of documents) {
    if (Array.isArray(info.instructions)) {
      instructions += info.instructions.length;
      if (ourFile !== undefined && info.instructions.includes(ourFile)) ours = true;
    }
    if (setsTodo(info)) todo = (info.experimental as JsonObject).todo;
  }
  return { documents: documents.length, instructions, todo, ours };
}

/** What the pre-spawn read found of `experimental.todo` in the user's config files. */
export interface FilesTodo {
  /** The highest file that sets the key, its value there and its rank (index in the P1 list). */
  set?: { file: string; value: unknown; rank: number } | undefined;
  /**
   * Files that exist but could not be read or parsed (too large, not a regular file, no access,
   * JSONC this parser does not read, a read that timed out), with their rank: such a file may set
   * the key (#407 review, m3).
   */
  unknown: { file: string; reason: string; rank: number }[];
}

/** Where the todo key of the start comes from (SPEC-CFG-01, P5). */
export type TodoSource =
  /** The user's own `OPENCODE_CONFIG_CONTENT` sets it: the highest layer. */
  | { kind: 'content'; value: unknown }
  /** The highest config file that sets it, with no file above it that could not be read. */
  | { kind: 'file'; file: string; value: unknown }
  /**
   * A file that could not be read ranks above every file that sets the key (or none sets it): it
   * may hold a `false`, so the extension leaves the key to OpenCode (over-mark, never under-mark).
   */
  | { kind: 'unknown'; file: string; reason: string }
  /** No layer sets it: the extension turns the tool on. */
  | { kind: 'none' };

/** The todo key's source: the content layer first, then the files (`FilesTodo`). */
export function todoSource(user: UserContent, files: FilesTodo): TodoSource {
  if (user.kind === 'object' && setsTodo(user.value)) {
    return { kind: 'content', value: (user.value.experimental as JsonObject).todo };
  }
  const top = files.unknown.reduce<FilesTodo['unknown'][number] | undefined>(
    (best, each) => (best === undefined || each.rank > best.rank ? each : best),
    undefined,
  );
  if (files.set && (top === undefined || files.set.rank > top.rank)) {
    return { kind: 'file', file: files.set.file, value: files.set.value };
  }
  if (top !== undefined) return { kind: 'unknown', file: top.file, reason: top.reason };
  return { kind: 'none' };
}

/** The layer of one start and what follows from it for the todo tool. */
export interface StartLayer {
  built: BuiltContent;
  source: TodoSource;
  /**
   * Whether the todo tool runs: ours went into the layer, or the user's own highest setting is
   * `true`. The shipped default mentions the tool only then (F15).
   */
  todoOn: boolean;
  /**
   * The `experimental.todo` that `GET /api/config` should report after the start; `check` false
   * when it is not known (a file that could not be read).
   */
  expected: { check: boolean; value: unknown };
}

/**
 * The extension's decision for one start (SPEC-CFG-01, FR-CHAT-16.2, F15), used by the host and
 * by the contract tests: the todo key's source, the layer with `instructions` (the combined file,
 * or none if it could not be written) and the todo tool only when no layer sets the key, and
 * whether the tool runs, from the layer as built (a user `experimental` that is no object gets no
 * todo key, so the tool stays off).
 */
export function startLayer(
  user: UserContent,
  files: FilesTodo,
  instructions: string | undefined,
): StartLayer {
  const source = todoSource(user, files);
  const built = configContent({ instructions, todo: source.kind === 'none' }, user);
  const theirs = source.kind === 'content' || source.kind === 'file' ? source.value : undefined;
  return {
    built,
    source,
    todoOn: built.todo || theirs === true,
    expected:
      source.kind === 'unknown'
        ? { check: false, value: undefined }
        : { check: true, value: built.todo ? true : theirs },
  };
}

/** The todo decision for the log: where the key comes from, never a config value but its own. */
export function describeTodo(layer: StartLayer): string {
  const { source } = layer;
  switch (source.kind) {
    case 'content':
      return `as OPENCODE_CONFIG_CONTENT sets it (${JSON.stringify(source.value) ?? 'undefined'})`;
    case 'file':
      return `as ${source.file} sets it (${JSON.stringify(source.value) ?? 'undefined'})`;
    case 'unknown':
      return `left to OpenCode: ${source.file} could not be read (${source.reason})`;
    case 'none':
      return layer.built.todo ? 'on' : 'off';
  }
}
