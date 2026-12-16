// The settings part of the bug report (NFR-REL-06): each `opencode.*` setting that differs from its
// default. A value is shown as it is only if it cannot hold free text: a boolean, a finite number,
// or a string the setting's schema lists in `enum`. Every other value (the client instructions,
// the binary path, any string or object a later setting adds) is shown as "set" with its length,
// never its text. Pure: the schema of package.json and VS Code's `inspect` come in as values.

/** What package.json's `contributes.configuration.properties` says of a setting. */
export interface SettingSchema {
  readonly enum?: readonly unknown[];
}

/** `WorkspaceConfiguration.inspect` of a setting, as far as the report reads it. */
export interface SettingValues {
  readonly defaultValue?: unknown;
  readonly globalValue?: unknown;
  readonly workspaceValue?: unknown;
  readonly workspaceFolderValue?: unknown;
}

/** Where a set value comes from, the most specific first, as VS Code applies them. */
const SCOPES = [
  ['workspaceFolderValue', 'folder'],
  ['workspaceValue', 'workspace'],
  ['globalValue', 'user'],
] as const;

/** Whether the binary path setting led to a binary (SPEC-INST-01). */
export type BinaryResolved = 'yes' | 'no' | 'not checked yet';

export interface SettingsInput {
  /** `contributes.configuration.properties` of package.json, by setting ID. */
  readonly schema: Readonly<Record<string, SettingSchema>>;
  readonly inspect: (key: string) => SettingValues | undefined;
  /** The ID of the binary path setting: shown as "set" and whether it resolved. */
  readonly binaryPathKey: string;
  readonly binaryResolved: BinaryResolved;
}

/** At most this many settings are listed; package.json has about ten. */
export const MAX_SETTINGS = 200;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A value as the report may show it: never the text of a free-text value. */
export function describeValue(value: unknown, schema: SettingSchema | undefined): string {
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'set';
  if (typeof value === 'string') {
    if (schema?.enum?.includes(value) === true && /^[\w.-]{1,64}$/.test(value)) {
      return JSON.stringify(value);
    }
    if (value === '') return 'empty';
    return value.length === 1 ? 'set, 1 character' : `set, ${String(value.length)} characters`;
  }
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return value.length === 1 ? 'set, 1 entry' : `set, ${String(value.length)} entries`;
  }
  return 'set';
}

/** One line per setting that differs from its default, sorted by ID; none: an empty list. */
export function settingLines(input: SettingsInput): string[] {
  const lines: string[] = [];
  const keys = Object.keys(input.schema)
    .filter((key) => /^opencode\.[\w.-]+$/.test(key))
    .sort();
  for (const key of keys) {
    const values = input.inspect(key);
    if (!values) continue;
    const scope = SCOPES.find(([field]) => values[field] !== undefined);
    if (!scope) continue;
    const value = values[scope[0]];
    if (same(value, values.defaultValue)) continue;
    const shown =
      key === input.binaryPathKey
        ? `${value === '' ? 'empty' : 'set'}; resolved: ${input.binaryResolved}`
        : describeValue(value, input.schema[key]);
    lines.push(`\`${key}\`: ${shown} (${scope[1]})`);
  }
  if (lines.length <= MAX_SETTINGS) return lines;
  const left = lines.length - MAX_SETTINGS;
  return [
    ...lines.slice(0, MAX_SETTINGS),
    left === 1 ? '1 more setting left out' : `${String(left)} more settings left out`,
  ];
}
