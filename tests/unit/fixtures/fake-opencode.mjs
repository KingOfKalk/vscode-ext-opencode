#!/usr/bin/env node
// A fake `opencode` for the unit tests of the instance manager: `--version` and `serve` with the
// behaviour the variables below choose. Never used outside the tests.
//   FAKE_VERSION          the version `--version` and /api/info report (default 2.4.2)
//   FAKE_VERSION_MODE     ok | hang | garbage | fail
//   FAKE_SERVE_MODE       ok | silent | remote | exit | garbage | noinfo
//   FAKE_INFO_VERSION     the version /api/info reports (default FAKE_VERSION)
//   FAKE_IGNORE_STDIN     1: does not end when stdin closes
//   FAKE_IGNORE_TERM      1: ignores SIGTERM
//   FAKE_RECORD           a file: argv, cwd, pid and the OPENCODE_* variables as JSON
//   FAKE_LEAK             1: writes its password to stderr and, after the URL line, to stdout
//   FAKE_STDERR_TEXT      one more stderr line with this text
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const env = process.env;
const version = env.FAKE_VERSION ?? '2.4.2';
const args = process.argv.slice(2);

if (env.FAKE_RECORD) {
  const opencode = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.startsWith('OPENCODE_')),
  );
  writeFileSync(
    env.FAKE_RECORD,
    JSON.stringify({ args, cwd: process.cwd(), pid: process.pid, env: opencode }),
  );
}

const log = (level, message) =>
  process.stderr.write(
    `timestamp=${new Date().toISOString()} level=${level} message="${message}"\n`,
  );

if (args[0] === '--version') {
  switch (env.FAKE_VERSION_MODE ?? 'ok') {
    case 'hang':
      setInterval(() => undefined, 1000);
      break;
    case 'garbage':
      process.stdout.write('opencode development build\n');
      break;
    case 'fail':
      process.stderr.write('cannot run here\n');
      process.exit(2);
      break;
    default:
      process.stdout.write(`${version}\n`);
  }
} else if (args[0] === 'serve') {
  const mode = env.FAKE_SERVE_MODE ?? 'ok';
  if (env.FAKE_IGNORE_TERM === '1') process.on('SIGTERM', () => log('WARN', 'ignoring SIGTERM'));
  if (env.FAKE_IGNORE_STDIN !== '1') {
    process.stdin.on('end', () => process.exit(0));
    process.stdin.resume();
  }
  for (let line = 1; line <= 25; line++) log('INFO', `starting line ${line}`);
  if (env.FAKE_LEAK === '1') log('INFO', `leak ${env.OPENCODE_PASSWORD ?? ''}`);
  if (env.FAKE_STDERR_TEXT) log('INFO', env.FAKE_STDERR_TEXT);
  if (mode === 'exit') {
    log('ERROR', 'database is locked');
    process.exit(3);
  }
  if (mode === 'garbage') process.stdout.write('Listening somewhere\n');
  if (mode === 'silent' || mode === 'garbage') {
    setInterval(() => undefined, 1000);
  } else {
    const password = env.OPENCODE_PASSWORD ?? '';
    const expected = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const server = createServer((request, response) => {
      if (mode === 'noinfo') {
        response.writeHead(503).end();
        return;
      }
      if (request.headers.authorization !== expected) {
        response.writeHead(401).end();
        return;
      }
      log('INFO', `${request.method} ${request.url}`);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: env.FAKE_INFO_VERSION ?? version, pid: process.pid }));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const host = mode === 'remote' ? '0.0.0.0' : '127.0.0.1';
      process.stdout.write(`${JSON.stringify({ url: `http://${host}:${port}` })}\n`);
      process.stdout.write('after the url line\n');
      if (env.FAKE_LEAK === '1') process.stdout.write(`leak ${password}\n`);
    });
  }
} else {
  process.stderr.write(`fake opencode: unknown arguments ${args.join(' ')}\n`);
  process.exit(64);
}
