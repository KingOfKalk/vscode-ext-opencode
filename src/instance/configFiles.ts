// The pre-spawn read of the user's OpenCode config files for `experimental.todo` (SPEC-CFG-01,
// FR-CHAT-16.2, P5 of #389). Read only, never written (FR-CFG-09); each file is read once per start
// under the guards of `readBounded` (a regular file, at most 4 MiB, no hang), and nothing of it is
// kept or logged but whether it sets the key.
import { readBounded } from './boundedRead';
import {
  type ConfigEnvironment,
  type FilesTodo,
  type JsonObject,
  jsoncObject,
  setsTodo,
  userConfigFiles,
} from './configContent';

/** A config file of more than this many bytes is not parsed: its todo key is not known. */
export const MAX_CONFIG_FILE_BYTES = 4 * 1024 * 1024;

/** What the read found. */
export interface ConfigRead extends FilesTodo {
  /** The files looked for, lowest priority first (P1), whether or not they exist. */
  files: number;
  /** The files that exist and parse as a JSON object. */
  parsed: number;
}

/**
 * Reads the config files OpenCode reads for a session in `folder` (`userConfigFiles`): the highest
 * one that sets `experimental.todo`, and the files that exist but could not be read or parsed
 * (m3 of the #407 review: such a file may hold a `false`).
 */
export async function readUserConfig(
  env: ConfigEnvironment,
  folder: string,
  home: string,
  timeoutMs?: number,
): Promise<ConfigRead> {
  const files = userConfigFiles(env, folder, home);
  const reads = await Promise.all(
    files.map((file) => readBounded(file, { max: MAX_CONFIG_FILE_BYTES, timeoutMs })),
  );
  const read: ConfigRead = { files: files.length, parsed: 0, unknown: [] };
  for (const [rank, result] of reads.entries()) {
    const file = files[rank] ?? '';
    if (result.kind === 'missing') continue;
    if (result.kind !== 'text') {
      const reason = result.kind === 'too-large' ? 'larger than 4 MiB' : result.reason;
      read.unknown.push({ file, reason, rank });
      continue;
    }
    const layer = jsoncObject(result.text);
    if (layer === undefined) {
      read.unknown.push({ file, reason: 'not a JSON object this extension can read', rank });
      continue;
    }
    read.parsed += 1;
    if (setsTodo(layer)) {
      read.set = { file, value: (layer.experimental as JsonObject).todo, rank };
    }
  }
  return read;
}
