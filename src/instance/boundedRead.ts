// A bounded read of a file the user or a repository controls: the client instruction levels
// (F14, FR-CFG-16) and the user's OpenCode config files (SPEC-CFG-01). No VS Code API.
//
// What it guards against, and how:
// - a FIFO, a device or a folder at the path: the real path is `stat`ed before it is opened, and
//   anything but a regular file is refused; the open itself is non-blocking (`O_NONBLOCK`, POSIX),
//   so a path swapped for a FIFO after the `stat` cannot block it either;
// - a file swapped between the checks and the read (a symbolic link, a rename): after the open, the
//   open file's device and inode must be those the `stat` saw, and the path must still resolve to
//   the same real path, inside the folder when one is given; anything else is refused;
// - a hard link inside the folder, which may be a file from outside it: refused when a folder is
//   given;
// - a large or growing file: at most `max + 1` bytes are read from the open file;
// - a read that does not end (a stuck network drive): after `timeoutMs` the read is given up and
//   reported as `timed out`; the caller goes on without the file.
import { constants } from 'node:fs';
import { type FileHandle, open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

/** What reading a file gave. */
export type BoundedRead =
  | { kind: 'text'; text: string }
  /** No file at the path. */
  | { kind: 'missing' }
  | { kind: 'too-large'; size: number }
  /** Not a regular file, not inside the folder, changed while read, timed out, or an error. */
  | { kind: 'unreadable'; reason: string };

/** How long a read may take before it is given up, unless the caller says otherwise. */
export const READ_TIMEOUT_MS = 2_000;

/** The reason of a read that was given up. */
export const TIMED_OUT = 'timed out';

export interface BoundedReadOptions {
  /** The most bytes the file may have. */
  max: number;
  /** The folder the file's real path must be inside (F14). */
  inside?: string | undefined;
  timeoutMs?: number | undefined;
}

/** `O_RDONLY`, and `O_NONBLOCK` where the platform has it (not on Windows, which has no FIFOs). */
const OPEN_FLAGS =
  process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NONBLOCK;

/** Reads the file at `path` as UTF-8 under the guards above. Never throws. */
export function readBounded(path: string, options: BoundedReadOptions): Promise<BoundedRead> {
  const ms = options.timeoutMs ?? READ_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<BoundedRead>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'unreadable', reason: TIMED_OUT }), ms);
  });
  return Promise.race([read(path, options), timeout]).finally(() => clearTimeout(timer));
}

async function read(path: string, options: BoundedReadOptions): Promise<BoundedRead> {
  const { max, inside } = options;
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    return missingOrUnreadable(error);
  }
  let root: string | undefined;
  if (inside !== undefined) {
    try {
      root = await realpath(inside);
    } catch (error) {
      return { kind: 'unreadable', reason: reasonOf(error) };
    }
    if (!isInside(root, real)) return { kind: 'unreadable', reason: 'outside the folder' };
  }
  let before: Awaited<ReturnType<typeof stat>>;
  try {
    before = await stat(real);
  } catch (error) {
    return missingOrUnreadable(error);
  }
  if (!before.isFile()) return { kind: 'unreadable', reason: 'not a regular file' };
  // A hard link inside the folder may be a file from outside it (r2-n2 of the #407 review).
  if (inside !== undefined && before.nlink > 1) return { kind: 'unreadable', reason: 'hard link' };
  if (before.size > max) return { kind: 'too-large', size: before.size };
  let handle: FileHandle | undefined;
  try {
    handle = await open(real, OPEN_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) {
      return { kind: 'unreadable', reason: 'changed while read' };
    }
    // The path must still lead to the file that is open, inside the folder.
    const again = await realpath(path);
    if (again !== real || (root !== undefined && !isInside(root, again))) {
      return { kind: 'unreadable', reason: 'changed while read' };
    }
    // One byte more than allowed: a file that grew since `stat` is still caught.
    const buffer = Buffer.alloc(max + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > max) return { kind: 'too-large', size: length };
    }
    return { kind: 'text', text: buffer.subarray(0, length).toString('utf8') };
  } catch (error) {
    return { kind: 'unreadable', reason: reasonOf(error) };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Whether `path` is below `root` (both real paths); the root itself is not. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function missingOrUnreadable(error: unknown): BoundedRead {
  const code = codeOf(error);
  return code === 'ENOENT' || code === 'ENOTDIR'
    ? { kind: 'missing' }
    : { kind: 'unreadable', reason: reasonOf(error) };
}

const codeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

const reasonOf = (error: unknown): string => {
  const code = codeOf(error);
  return typeof code === 'string' ? code : error instanceof Error ? error.message : String(error);
};
