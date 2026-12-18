// A loopback HTTP MCP endpoint for the probes of the Status view (#426, SPEC-CFG-08): it listens on
// 127.0.0.1 only, needs no dependency and records what OpenCode sent, so a probe can show that the
// remote MCP discovery stayed on this machine.
//
//   unauthorized  every request is 401 with `WWW-Authenticate: Bearer ...` (a server that needs a
//                 login: OpenCode's `needs_auth`); the OAuth metadata paths are 404
//   error         every request is 500 with a body of `size` characters that names the request URL
//   ok            a streamable-HTTP MCP server that answers `initialize` and `tools/list` (`tools`
//                 tools) with plain JSON
import { createServer, type IncomingMessage, type Server } from 'node:http';

export type McpHttpMode = 'unauthorized' | 'error' | 'ok';

/** What one request looked like. */
export interface SeenRequest {
  method: string;
  /** Path and query, as received. */
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface McpHttp {
  /** `http://127.0.0.1:<port>/mcp` */
  url: string;
  port: number;
  requests: SeenRequest[];
  /** Closes the listener and every connection, so a later request is refused (a server that died). */
  close: () => Promise<void>;
}

export interface McpHttpOptions {
  /** `error`: the length of the body. */
  size?: number;
  /** `ok`: the number of tools. */
  tools?: number;
}

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => resolve(body));
    request.on('error', () => resolve(body));
  });

export async function startMcpHttp(
  mode: McpHttpMode,
  options: McpHttpOptions = {},
): Promise<McpHttp> {
  const requests: SeenRequest[] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((request, response) => {
    void readBody(request).then((body) => {
      const url = request.url ?? '/';
      requests.push({
        method: request.method ?? '?',
        url,
        headers: { ...request.headers },
        body,
      });
      if (mode === 'unauthorized') {
        if (url.includes('.well-known')) {
          response.writeHead(404).end();
          return;
        }
        response
          .writeHead(401, {
            'www-authenticate': 'Bearer realm="mcp-fixture", error="invalid_token"',
            'content-type': 'application/json',
          })
          .end('{"error":"unauthorized"}');
        return;
      }
      if (mode === 'error') {
        response
          .writeHead(500, { 'content-type': 'text/plain' })
          .end(`server error ${'x'.repeat(options.size ?? 100)}`);
        return;
      }
      // ok
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      let message: { id?: number | string; method?: string; params?: any } = {};
      try {
        message = JSON.parse(body);
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const reply = (result: unknown) =>
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      if (message.method === 'initialize') {
        reply({
          protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mcp-http-fixture', version: '1.0.0' },
        });
      } else if (message.method === 'tools/list') {
        reply({
          tools: Array.from({ length: options.tools ?? 1 }, (_, index) => ({
            name: `remote-tool-${String(index + 1)}`,
            description: 'A tool of the loopback fixture',
            inputSchema: { type: 'object', properties: {} },
          })),
        });
      } else if (message.method === 'ping') {
        reply({});
      } else {
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'method not found' },
          }),
        );
      }
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${String(port)}/mcp`,
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
