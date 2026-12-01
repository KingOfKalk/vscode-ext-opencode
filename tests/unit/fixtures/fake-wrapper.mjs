#!/usr/bin/env node
// A launcher in front of the fake `opencode`, like a shell script or `cmd.exe` for a `.cmd`: it
// starts fake-opencode.mjs with the same arguments and stdio, ignores SIGTERM, and does not end
// with its child. Unit tests only.
//   FAKE_WRAPPER_EXIT_ON_EOF  1: the wrapper itself ends when stdin closes (its child may not)
import { spawn } from 'node:child_process';
import { join } from 'node:path';

process.on('SIGTERM', () => undefined);
spawn(
  process.execPath,
  [join(import.meta.dirname, 'fake-opencode.mjs'), ...process.argv.slice(2)],
  {
    stdio: 'inherit',
  },
);
if (process.env.FAKE_WRAPPER_EXIT_ON_EOF === '1') {
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
}
setInterval(() => undefined, 60_000);
