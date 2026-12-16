// A minimal MCP server over stdio for the probes of the Status view (#426, SPEC-CFG-08,
// SPEC-INST-05): newline-delimited JSON-RPC, no dependency, nothing on the network. OpenCode starts
// it as a local MCP server (`command: [node, this file, mode, ...]`). The mode is the first
// argument; any further argument is a marker only, so a test finds the process by its command line.
//
//   ok:N[:TITLE]  initialize (with `serverInfo.title` TITLE if given), then N tools (`tool-1` ... `tool-N`) on tools/list
//   exit:CODE     writes one line to stderr and exits with CODE before any answer
//   deaf:N        like ok:N, but keeps running when stdin closes (only SIGTERM or SIGKILL ends it)
//   hang          reads and never answers (a startup that does not end)
//   slow:MS       like ok:1, but answers `initialize` after MS milliseconds
//   die:MS        like ok:1, then exits with 1 MS milliseconds after `initialize`
//   rpcerror:N    answers `initialize` with a JSON-RPC error whose message is N characters
//   stderr:N      writes N characters to stderr, then exits with 1
import { createInterface } from 'node:readline';

const [mode = 'ok:1'] = process.argv.slice(2);
const [name, argument, title] = mode.split(':');
const count = Number(argument);

if (name === 'exit') {
  process.stderr.write('mcp-stdio fixture: exiting at once\n');
  process.exit(Number.isFinite(count) ? count : 1);
}
if (name === 'stderr') {
  process.stderr.write(`${'e'.repeat(count)}\n`, () => process.exit(1));
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

const tools = (n) =>
  Array.from({ length: n }, (_, index) => ({
    name: `tool-${String(index + 1)}`,
    description: `Tool ${String(index + 1)} of the fixture`,
    inputSchema: { type: 'object', properties: {} },
  }));

if (name !== 'hang' && name !== 'stderr') {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = message;
    if (id === undefined) return; // a notification
    if (method === 'initialize') {
      const answer = () => {
        if (name === 'rpcerror') return fail(id, -32000, 'r'.repeat(count));
        reply(id, {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mcp-stdio-fixture', version: '1.0.0', ...(title ? { title } : {}) },
        });
        if (name === 'die') setTimeout(() => process.exit(1), count);
      };
      if (name === 'slow') setTimeout(answer, count);
      else answer();
    } else if (method === 'tools/list') {
      reply(id, { tools: tools(name === 'ok' || name === 'deaf' ? count : 1) });
    } else if (method === 'ping') {
      reply(id, {});
    } else {
      fail(id, -32601, 'method not found');
    }
  });
  // The lease: the host's stdin closing ends the server, like a well-behaved MCP server.
  // `deaf` is the server that is not: it keeps running when stdin closes, so a test can tell
  // whether OpenCode ends its servers itself.
  if (name === 'deaf') setInterval(() => undefined, 60_000);
  else lines.on('close', () => process.exit(0));
} else if (name === 'hang') {
  process.stdin.resume();
}
