// A local OpenAI-compatible chat completions server for the contract tests (SPEC-DIST-04). It
// answers with scripted streams: text, reasoning, tool calls (a subagent call is a tool call of
// `subagent`), fixed usage, provider errors, a half answer and "hang" and "stall" modes. It logs every
// request and counts the model requests it served (`served`, #404).
//
// Each request takes the first scripted reply whose `when` matches it; a reply without `when`
// matches any request. Requests that match no reply get `DEFAULT_REPLY`. Title requests (OpenCode
// names a new session with a separate call) always get `TITLE` and never take a scripted reply.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Usage of every scripted answer unless the reply sets its own. */
export const USAGE = { prompt_tokens: 100, completion_tokens: 10 } as const;
export const TITLE = 'Mock title';

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export type Reply =
  /** `chunk`: the reasoning and the text in deltas of this many characters, 10 ms apart. */
  (
    | { kind: 'text'; text: string; reasoning?: string; chunk?: number }
    /**
     * `argChunk`: the arguments of each call stream in deltas of this many characters (the first
     * delta has the ID and the name, no arguments), 10 ms apart, so that OpenCode streams the input.
     */
    | { kind: 'tools'; calls: ToolCall[]; text?: string; argChunk?: number }
    | { kind: 'error'; status: number; body: unknown; headers?: Record<string, string> }
    /** Sends the response headers and one chunk, then nothing until the client gives up. */
    | { kind: 'stall' }
    /**
     * Streams `reasoning`, `text` and the `calls` (their arguments complete, but no finish), then
     * nothing until the client gives up: a half answer, or tool calls the step never finishes.
     */
    | { kind: 'partial'; text: string; reasoning?: string; calls?: ToolCall[] }
    /** Accepts the request and never answers until the client gives up. */
    | { kind: 'hang' }
  ) & {
    when?: (request: LoggedRequest) => boolean;
    usage?: { prompt_tokens: number; completion_tokens: number };
    /** The answer starts only once this settles: the request waits until the test lets it go. */
    after?: Promise<void>;
  };

export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface LoggedRequest {
  path: string;
  headers: IncomingMessage['headers'];
  body: { model?: string; messages?: ChatMessage[]; tools?: { function: { name: string } }[] };
  /** The system prompt, all text of the messages and tool results, for matching. */
  text: string;
  title: boolean;
  /** Set when the client closed the connection before the answer was complete. */
  aborted: boolean;
}

export const DEFAULT_REPLY: Reply = { kind: 'text', text: 'OK' };

/**
 * A `subagent` call of the agent `general` with the task `prompt` as the child's first message;
 * `extra` adds or replaces input fields (`sessionID` resumes a child, `agent` names another agent).
 */
export const subagentCall = (prompt: string, extra: Record<string, unknown> = {}): ToolCall => ({
  name: 'subagent',
  args: { agent: 'general', description: 'Child task', prompt, ...extra },
});

/** Matches a request whose conversation contains `marker` (in a user message or tool result). */
export const containing =
  (marker: string) =>
  (request: LoggedRequest): boolean =>
    request.text.includes(marker);

/** Matches a request whose last user message contains `marker`. A subagent's request has its task
 * as last user message; the parent's requests keep the parent's prompt there. */
export const fromUser =
  (marker: string) =>
  (request: LoggedRequest): boolean => {
    const user = request.body.messages?.filter((message) => message.role === 'user').at(-1);
    return textOf(user?.content).includes(marker);
  };

/** Matches a request whose last message is a tool result. */
export const afterTool = (request: LoggedRequest): boolean =>
  request.body.messages?.at(-1)?.role === 'tool';

/** Matches a request whose last message is no tool result. */
export const notAfterTool = (request: LoggedRequest): boolean => !afterTool(request);

/** Both conditions. */
export const both =
  (a: (request: LoggedRequest) => boolean, b: (request: LoggedRequest) => boolean) =>
  (request: LoggedRequest): boolean =>
    a(request) && b(request);

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) =>
        typeof part === 'object' && part !== null && 'text' in part ? String(part.text) : '',
      )
      .join('\n');
  }
  return '';
}

export interface MockLlm {
  /** The base URL for the provider's `settings.baseURL`, ending in `/v1`. */
  url: string;
  requests: LoggedRequest[];
  /** Requests other than title requests. */
  turns: () => LoggedRequest[];
  /**
   * How many model requests other than title requests it took so far (a title is no step); a count
   * of its own, so it stays right if a test empties `requests`. The harness checks it against the
   * steps OpenCode ends: a step the mock did not serve went to another provider (#404).
   */
  served: () => number;
  script: (...replies: Reply[]) => void;
  /** Scripted replies not taken yet. */
  pending: () => number;
  /** Ends all hanging and stalled answers. */
  release: () => void;
  close: () => Promise<void>;
}

export async function startMockLlm(): Promise<MockLlm> {
  const queue: Reply[] = [];
  const requests: LoggedRequest[] = [];
  let served = 0;
  const open = new Set<ServerResponse>();

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      handle(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });

  function handle(req: IncomingMessage, res: ServerResponse, raw: string) {
    const path = req.url ?? '';
    if (req.method === 'GET' && path.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
      return;
    }
    let body: LoggedRequest['body'] = {};
    try {
      body = JSON.parse(raw) as LoggedRequest['body'];
    } catch {
      // Logged with an empty body; the test sees it.
    }
    const messages = body.messages ?? [];
    const system = textOf(messages[0]?.role === 'system' ? messages[0].content : '');
    const logged: LoggedRequest = {
      path,
      headers: req.headers,
      body,
      text: messages
        .map((message) =>
          [
            textOf(message.content),
            ...(message.tool_calls ?? []).map((call) => call.function.arguments),
          ].join('\n'),
        )
        .join('\n'),
      title: system.startsWith('You name conversations'),
      aborted: false,
    };
    requests.push(logged);
    if (!logged.title) served += 1;
    res.on('close', () => {
      open.delete(res);
      if (!res.writableFinished) logged.aborted = true;
    });

    if (logged.title) {
      stream(res, { kind: 'text', text: TITLE }, 0);
      return;
    }
    const index = queue.findIndex((reply) => !reply.when || reply.when(logged));
    const reply = index === -1 ? DEFAULT_REPLY : queue.splice(index, 1)[0]!;
    stream(res, reply, requests.length);
  }

  function stream(res: ServerResponse, reply: Reply, n: number) {
    if (reply.after) {
      const { after, ...rest } = reply;
      // Until then it hangs: `release` ends it like a hanging answer.
      open.add(res);
      const go = () => {
        open.delete(res);
        if (!res.destroyed) stream(res, rest, n);
      };
      // A rejected promise lets it go too: the test failed, the answer must not hang.
      void after.then(go, go);
      return;
    }
    if (reply.kind === 'hang') {
      open.add(res);
      return;
    }
    if (reply.kind === 'error') {
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      res.end(JSON.stringify(reply.body));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const base = {
      id: `chatcmpl-${String(n)}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock-model',
    };
    const send = (delta: Record<string, unknown>, finish: string | null = null) => {
      res.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
      );
    };
    send({ role: 'assistant', content: '' });
    if (reply.kind === 'stall') {
      open.add(res);
      return;
    }
    if (reply.kind === 'partial') {
      if (reply.reasoning) send({ reasoning_content: reply.reasoning });
      send({ content: reply.text });
      reply.calls?.forEach((call, index) => {
        send({
          tool_calls: [
            {
              index,
              id: `call_${String(n)}_${String(index)}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            },
          ],
        });
      });
      open.add(res);
      return;
    }
    const finish = () => {
      const usage = reply.usage ?? USAGE;
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [],
          usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    };
    if (reply.kind === 'text' && reply.chunk !== undefined) {
      // One delta every 10 ms, so that OpenCode streams them as separate events.
      const deltas = [
        ...(reply.reasoning ? pieces(reply.reasoning, reply.chunk) : []).map((piece) => ({
          reasoning_content: piece,
        })),
        ...pieces(reply.text, reply.chunk).map((piece) => ({ content: piece })),
      ];
      const timer = setInterval(() => {
        const delta = deltas.shift();
        if (res.destroyed) {
          clearInterval(timer);
        } else if (delta) {
          send(delta);
        } else {
          clearInterval(timer);
          send({}, 'stop');
          finish();
        }
      }, 10);
      return;
    }
    if (reply.kind === 'tools' && reply.argChunk !== undefined) {
      // The arguments in deltas, one every 10 ms, so that OpenCode streams the input as events.
      const size = reply.argChunk;
      const deltas: Record<string, unknown>[] = [];
      if (reply.text) deltas.push({ content: reply.text });
      reply.calls.forEach((call, index) => {
        const id = `call_${String(n)}_${String(index)}`;
        deltas.push({
          tool_calls: [
            { index, id, type: 'function', function: { name: call.name, arguments: '' } },
          ],
        });
        for (const piece of pieces(JSON.stringify(call.args), size)) {
          deltas.push({ tool_calls: [{ index, function: { arguments: piece } }] });
        }
      });
      const timer = setInterval(() => {
        const delta = deltas.shift();
        if (res.destroyed) {
          clearInterval(timer);
        } else if (delta) {
          send(delta);
        } else {
          clearInterval(timer);
          send({}, 'tool_calls');
          finish();
        }
      }, 10);
      return;
    }
    if (reply.kind === 'text') {
      if (reply.reasoning) send({ reasoning_content: reply.reasoning });
      send({ content: reply.text });
      send({}, 'stop');
    } else {
      if (reply.text) send({ content: reply.text });
      reply.calls.forEach((call, index) => {
        send({
          tool_calls: [
            {
              index,
              id: `call_${String(n)}_${String(index)}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            },
          ],
        });
      });
      send({}, 'tool_calls');
    }
    finish();
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const release = () => {
    for (const res of open) res.destroy();
    open.clear();
  };

  return {
    url: `http://127.0.0.1:${String(port)}/v1`,
    requests,
    turns: () => requests.filter((request) => !request.title),
    served: () => served,
    script: (...replies) => {
      queue.push(...replies);
    },
    pending: () => queue.length,
    release,
    close: async () => {
      release();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** `text` in pieces of `size` characters. */
function pieces(text: string, size: number): string[] {
  const found: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    found.push(text.slice(index, index + size));
  }
  return found;
}

/** Provider errors as OpenAI-compatible endpoints send them. */
export const ERRORS = {
  unauthorized: {
    kind: 'error',
    status: 401,
    body: {
      error: {
        message: 'Incorrect API key provided.',
        type: 'invalid_request_error',
        code: 'invalid_api_key',
      },
    },
  },
  rateLimit: {
    kind: 'error',
    status: 429,
    headers: { 'retry-after-ms': '200', 'retry-after': '1' },
    body: {
      error: {
        message: 'Rate limit reached for requests.',
        type: 'requests',
        code: 'rate_limit_exceeded',
      },
    },
  },
  quota: {
    kind: 'error',
    status: 429,
    body: {
      error: {
        message: 'You exceeded your current quota, please check your plan and billing details.',
        type: 'insufficient_quota',
        code: 'insufficient_quota',
      },
    },
  },
  contextOverflow: {
    kind: 'error',
    status: 400,
    body: {
      error: {
        message:
          "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.",
        type: 'invalid_request_error',
        code: 'context_length_exceeded',
      },
    },
  },
} as const satisfies Record<string, Reply>;
