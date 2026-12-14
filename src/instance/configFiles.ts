// The pre-spawn read of the user's OpenCode config files for `experimental.todo` (SPEC-CFG-01,
// FR-CHAT-16.2, P5 of #389). Read only, never written (FR-CFG-09); each file is read once per start
// and nothing of it is kept or logged but whether it sets the key.
import { readFile, stat } from 'node:fs/promises';
import {
  type ConfigEnvironment,
  type JsonObject,
  jsoncObject,
  setsTodo,
  userConfigFiles,
} from './configContent';

/** A config file of more than this many bytes is not parsed: it sets nothing here. */
export const MAX_CONFIG_FILE_BYTES = 4 * 1024 * 1024;

/** What the read found. */
export interface ConfigRead {
  /** The files read, lowest priority first (P1), whether or not they exist. */
  files: number;
  /** The files that exist and parse as a JSON object. */
  parsed: number;
  /** The highest file that sets `experimental.todo`, if any, and its value there. */
  todo?: { file: string; value: unknown };
}

/** The text of a file, undefined if it is missing, unreadable or too large. */
async function readSmall(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_CONFIG_FILE_BYTES) return undefined;
    const bytes = await readFile(path);
    return bytes.length > MAX_CONFIG_FILE_BYTES ? undefined : bytes.toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * Reads the config files OpenCode reads for a session in `folder` (`userConfigFiles`) and says
 * which one sets `experimental.todo` last.
 */
export async function readUserConfig(
  env: ConfigEnvironment,
  folder: string,
  home: string,
): Promise<ConfigRead> {
  const files = userConfigFiles(env, folder, home);
  const layers: (JsonObject | undefined)[] = await Promise.all(
    files.map(async (file) => jsoncObject(await readSmall(file))),
  );
  const read: ConfigRead = {
    files: files.length,
    parsed: layers.filter((layer) => layer !== undefined).length,
  };
  for (const [index, layer] of layers.entries()) {
    if (layer && setsTodo(layer)) {
      read.todo = { file: files[index] ?? '', value: (layer.experimental as JsonObject).todo };
    }
  }
  return read;
}
