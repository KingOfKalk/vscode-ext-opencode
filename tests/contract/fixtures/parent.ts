// A stand-in for the extension host, run by instance.test.ts as its own Node process: it starts
// OpenCode with the extension's spawn code, prints the URL, password and PID as one JSON line and
// then only waits. The test kills it with SIGKILL (SPEC-INST-05 AC-1).
import { type SpawnOptions, spawnInstance } from '../../../src/instance/process';

const options = JSON.parse(process.argv[2] ?? '{}') as SpawnOptions;
spawnInstance(options).then(
  (instance) => {
    process.stdout.write(
      `${JSON.stringify({ url: instance.url, password: instance.password, pid: instance.pid })}\n`,
    );
    setInterval(() => undefined, 60_000);
  },
  (error: unknown) => {
    process.stderr.write(`${String(error)}\n`);
    process.exit(1);
  },
);
