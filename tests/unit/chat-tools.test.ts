// SPEC-CHAT-04, SPEC-API-08 AC-2: what the block of a tool call shows: icon, target per the table
// of the spec (the generic rule for other tools), input, output and duration.
import { describe, expect, it } from 'vitest';
import {
  type SubagentSource,
  toolFile,
  toolIcon,
  toolOutput,
  toolTarget,
  viewTool,
} from '../../src/chat/tools';
import type { ToolPart, TurnOutcome } from '../../src/store/model';
import type { DisplayStatus } from '../../src/store/status';
import { format } from './l10n-format';

const target = (name: string, input: unknown) => toolTarget(name, input, format);

describe('tool blocks (SPEC-CHAT-04)', () => {
  it('shows the target of the table of SPEC-CHAT-04 for the known tools', () => {
    expect(target('read', { path: 'src/a.ts' })).toBe('src/a.ts');
    expect(target('edit', { path: 'src/a.ts', oldString: 'a', newString: 'b' })).toBe('src/a.ts');
    expect(target('write', { path: 'out/new.txt', content: 'x' })).toBe('out/new.txt');
    expect(target('list', { path: 'src' })).toBe('src');
    expect(target('shell', { command: 'npm test\nnpm run lint' })).toBe('npm test');
    expect(target('bash', { command: 'ls' })).toBe('ls');
    expect(target('grep', { pattern: 'TODO', path: 'src' })).toBe('TODO in src');
    expect(target('glob', { pattern: '*.ts' })).toBe('*.ts');
    expect(target('webfetch', { url: 'https://opencode.ai/' })).toBe('https://opencode.ai/');
    expect(target('websearch', { query: 'markdown-it' })).toBe('markdown-it');
    expect(target('skill', { name: 'review' })).toBe('review');
    expect(target('todowrite', { todos: [] })).toBe('Todo list updated');
  });

  it('counts the files of a patch and names the first', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-a',
      '+b',
      '*** Add File: src/b.ts',
      '+new',
      '*** Delete File: src/c.ts',
      '*** End Patch',
    ].join('\n');
    expect(target('patch', { patchText: patch })).toBe('src/a.ts and 2 more');
    expect(target('patch', { files: ['only.ts'] })).toBe('only.ts');
    expect(target('patch', { files: [{ path: 'x.ts' }, { path: 'y.ts' }] })).toBe(
      'x.ts and 1 more',
    );
    expect(target('patch', {})).toBeUndefined();
  });

  it('uses the generic rule for other tools: the first of path, file, url, command or query (SPEC-API-08 AC-2)', () => {
    expect(target('newtool', { mode: 'x', query: 'q', path: 'p' })).toBe('q');
    expect(target('newtool', { url: 'https://a.test/', file: 'f' })).toBe('https://a.test/');
    expect(target('newtool', { count: 1 })).toBeUndefined();
    expect(target('newtool', 'streamed text')).toBeUndefined();
    // subagent and question use the generic block until their own blocks come.
    expect(target('subagent', { agent: 'general', description: 'Child task' })).toBeUndefined();
    expect(toolIcon('newtool')).toBe('tools');
    expect(toolIcon('subagent')).toBe('tools');
    expect(toolIcon('read')).toBe('file');
    expect(toolIcon('shell')).toBe('terminal');
    expect(toolIcon('constructor')).toBe('tools');
  });

  it('gives the output as text: text items, and files by name and type, never a data URI', () => {
    expect(toolOutput(undefined)).toBeUndefined();
    expect(
      toolOutput([
        { type: 'text', text: 'line 1\nline 2' },
        { type: 'file', name: 'a.png', mime: 'image/png', uri: 'data:image/png;base64,AAAA' },
        { type: 'file', mime: 'text/plain', uri: 'file:///work/a.txt' },
        { type: 'future', x: 1 },
      ]),
    ).toBe(
      'line 1\nline 2\na.png image/png\ntext/plain file:///work/a.txt\n{\n  "type": "future",\n  "x": 1\n}',
    );
    expect(toolOutput('plain')).toBe('plain');
  });

  it('shows the input as JSON, the error, and the duration from run to end', () => {
    const part: ToolPart = {
      kind: 'tool',
      id: 'call_1',
      name: 'read',
      status: 'error',
      state: 'done',
      input: { path: 'missing.txt' },
      error: { type: 'tool.execution', message: 'File not found: missing.txt' },
      time: { created: 1000, ran: 1100, completed: 1350 },
    };
    expect(viewTool(part, format)).toEqual({
      kind: 'tool',
      id: 'call_1',
      name: 'read',
      status: 'error',
      icon: 'file',
      target: 'missing.txt',
      // A candidate of a file link (SPEC-CHAT-12): whether it is one, the host decides.
      file: 'missing.txt',
      input: '{\n  "path": "missing.txt"\n}',
      error: 'File not found: missing.txt',
      duration: 250,
      // The clock time of the step (FR-CHAT-23): when the call began.
      at: 1000,
    });
    // A call the instance never ended: interrupted (SPEC-API-09).
    expect(
      viewTool({ ...part, status: 'running', state: 'incomplete', error: undefined }, format)
        .status,
    ).toBe('interrupted');
    expect(
      viewTool({ ...part, status: 'completed', state: 'incomplete', error: undefined }, format)
        .status,
    ).toBe('completed');
    // Still running, or the streamed input: no duration, the text as it came.
    expect(
      viewTool(
        { ...part, status: 'streaming', input: '{"pa', gap: true, error: undefined, time: {} },
        format,
      ),
    ).toEqual({
      kind: 'tool',
      id: 'call_1',
      name: 'read',
      status: 'streaming',
      icon: 'file',
      input: '{"pa',
      gap: true,
    });
  });
});

describe('the file of a tool row (SPEC-CHAT-12)', () => {
  it('is the file of read, edit, write and the first of patch; none of list or other tools', () => {
    expect(toolFile('read', { filePath: 'src/a.ts' })).toBe('src/a.ts');
    expect(toolFile('edit', { path: 'src/my file.ts' })).toBe('src/my file.ts');
    expect(toolFile('write', { file: 'C:\\work\\a.ts' })).toBe('C:\\work\\a.ts');
    expect(
      toolFile('patch', {
        patchText: '*** Begin Patch\n*** Update File: a.ts\n*** Add File: b.ts',
      }),
    ).toBe('a.ts');
    expect(toolFile('patch', { files: [] })).toBeUndefined();
    expect(toolFile('list', { path: 'src' })).toBeUndefined();
    expect(toolFile('bash', { command: 'cat a.ts' })).toBeUndefined();
    expect(toolFile('read', undefined)).toBeUndefined();
    expect(toolFile('read', { filePath: 42 })).toBeUndefined();
  });
});

describe('a call with a pending permission request (#94, SPEC-PERM-08)', () => {
  const part = (status: ToolPart['status'], state: ToolPart['state'] = 'streaming'): ToolPart => ({
    kind: 'tool',
    id: 'call_1',
    name: 'shell',
    status,
    state,
    input: { command: 'npm test' },
    time: { created: 1000, ran: 1100 },
  });
  const pending = (asked: boolean): SubagentSource => ({
    session: () => undefined,
    displayStatus: () => 'idle',
    permissionPending: (messageID, toolID) => asked && messageID === 'msg_1' && toolID === 'call_1',
  });

  it('waits while it streams or runs and its request is pending, with no duration', () => {
    expect(viewTool(part('running'), format, pending(true), 'msg_1').status).toBe('waiting');
    expect(viewTool(part('streaming'), format, pending(true), 'msg_1').status).toBe('waiting');
    expect(viewTool(part('running'), format, pending(true), 'msg_1').duration).toBeUndefined();
  });

  it('is running again without a pending request, and ends as the call ends', () => {
    expect(viewTool(part('running'), format, pending(false), 'msg_1').status).toBe('running');
    // Another message or call, no message ID, no store: the call's own status.
    expect(viewTool(part('running'), format, pending(true), 'msg_2').status).toBe('running');
    expect(viewTool(part('running'), format, pending(true)).status).toBe('running');
    expect(viewTool(part('running'), format).status).toBe('running');
    expect(viewTool(part('error', 'done'), format, pending(true), 'msg_1').status).toBe('error');
    expect(viewTool(part('completed', 'done'), format, pending(true), 'msg_1').status).toBe(
      'completed',
    );
  });

  it('is interrupted, not waiting, when the instance ended first (SPEC-API-09)', () => {
    expect(viewTool(part('running', 'incomplete'), format, pending(true), 'msg_1').status).toBe(
      'interrupted',
    );
  });
});

describe('subagent rows (SPEC-SUB-02, the status line of v0.2.0)', () => {
  const call: ToolPart = {
    kind: 'tool',
    id: 'call_s',
    name: 'subagent',
    status: 'completed',
    state: 'done',
    input: { agent: 'general', description: 'Child task', prompt: 'Look around' },
    content: [{ type: 'text', text: 'The subagent is working in the background.' }],
    metadata: { sessionID: 'ses_child', status: 'running', truncated: false },
    // The call returns at once (SPEC-SUB-04).
    time: { created: 1000, ran: 1001, completed: 1020 },
  };
  /** A store with one child session: its display status, outcome and times. */
  const source = (
    status: DisplayStatus,
    record?: { outcome?: TurnOutcome; time: { busy?: number; idle?: number } },
  ): SubagentSource => ({
    session: (id) => (id === 'ses_child' ? record : undefined),
    displayStatus: () => status,
  });
  const ended = (outcome: TurnOutcome) => ({ outcome, time: { busy: 1010, idle: 4210 } });
  const row = (part: ToolPart, children?: SubagentSource) => {
    const { subagent, duration, status } = viewTool(part, format, children);
    return { subagent, duration, status };
  };

  it("shows the latest permission note of its child: the child's history is not in this editor (SPEC-SUB-03, SPEC-PERM-08)", () => {
    const noted: SubagentSource = {
      ...source('working', { time: { busy: 1010 } }),
      subagentNote: (id) => (id === 'ses_child' ? 'answered-elsewhere' : undefined),
    };
    expect(viewTool(call, format, noted).permissionNote).toBe('answered-elsewhere');
    expect(viewTool(call, format, source('working', { time: {} })).permissionNote).toBeUndefined();
    // Other calls never take a child's note.
    expect(
      viewTool({ ...call, name: 'read', metadata: undefined }, format, noted).permissionNote,
    ).toBeUndefined();
  });

  it('shows the call as before while the child is not known or has not run', () => {
    const before = { subagent: undefined, duration: 19, status: 'completed' };
    expect(row(call)).toEqual(before);
    expect(row(call, source('idle'))).toEqual(before);
    expect(row(call, source('idle', { time: {} }))).toEqual(before);
    expect(row({ ...call, metadata: undefined }, source('working', { time: {} }))).toEqual(before);
  });

  it('shows the child working, waiting for you, and how it ended with its run as the duration', () => {
    const running = { time: { busy: 1010 } };
    expect(row(call, source('working', running))).toEqual({
      subagent: 'working',
      duration: undefined,
      status: 'completed',
    });
    expect(row(call, source('waiting-permission', running)).subagent).toBe('waiting');
    expect(row(call, source('waiting-answer', running)).subagent).toBe('waiting');
    expect(row(call, source('waiting-review', running)).subagent).toBe('waiting');
    expect(row(call, source('done', ended('succeeded')))).toEqual({
      subagent: 'done',
      duration: 3200,
      status: 'completed',
    });
    expect(row(call, source('idle', ended('succeeded'))).subagent).toBe('done');
    expect(row(call, source('error', ended('failed')))).toMatchObject({
      subagent: 'failed',
      duration: 3200,
    });
    expect(row(call, source('cancelled', ended('interrupted')))).toMatchObject({
      subagent: 'cancelled',
      duration: 3200,
    });
    // The instance ended while it worked (SPEC-INST-07): no end time.
    expect(row(call, source('interrupted', running))).toEqual({
      subagent: 'interrupted',
      duration: undefined,
      status: 'completed',
    });
  });

  it('gives no duration while a later run works, nor for an idle time before the busy one', () => {
    const again = { outcome: 'succeeded' as const, time: { busy: 5000, idle: 4210 } };
    expect(row(call, source('working', again))).toMatchObject({
      subagent: 'working',
      duration: undefined,
    });
    expect(row(call, source('done', again))).toMatchObject({
      subagent: 'done',
      duration: undefined,
    });
  });

  it('leaves other tools, and a call the instance never ended, as they are', () => {
    const working = source('working', { time: { busy: 1010 } });
    expect(row({ ...call, name: 'read' }, working).subagent).toBeUndefined();
    expect(
      row({ ...call, status: 'running', state: 'incomplete', time: { created: 1000 } }, working),
    ).toEqual({ subagent: undefined, duration: undefined, status: 'interrupted' });
  });
});

describe('a `question` call (SPEC-PERM-05)', () => {
  const part = (status: ToolPart['status'], extra: Partial<ToolPart> = {}): ToolPart => ({
    kind: 'tool',
    id: 'call_q',
    name: 'question',
    status,
    state: status === 'running' ? 'streaming' : 'done',
    input: { questions: [{ question: 'Pick?', header: 'Pick' }] },
    time: { created: 1000, ran: 1100 },
    ...extra,
  });
  const pending = (asked: boolean): SubagentSource => ({
    session: () => undefined,
    displayStatus: () => 'idle',
    formPending: (messageID, toolID) => asked && messageID === 'msg_1' && toolID === 'call_q',
  });

  it('waits while its form is pending, with its questions; shows the answers once it completed', () => {
    const waiting = viewTool(part('running'), format, pending(true), 'msg_1');
    expect(waiting).toMatchObject({
      status: 'waiting',
      icon: 'comment-discussion',
      questions: [{ title: 'Pick', text: 'Pick?' }],
    });
    expect(waiting.moreQuestions).toBeUndefined();
    expect(viewTool(part('running'), format, pending(false), 'msg_1').status).toBe('running');
    const done = viewTool(
      part('completed', { metadata: { answers: [['B']] } }),
      format,
      pending(false),
      'msg_1',
    );
    expect(done).toMatchObject({
      status: 'completed',
      questions: [{ title: 'Pick', text: 'Pick?', answers: ['B'] }],
    });
  });

  it('another tool has no questions', () => {
    expect(viewTool(part('completed', { name: 'read' }), format).questions).toBeUndefined();
  });

  it('the clock time of a call: its creation, else its run; 0, negative or not a number is unknown', () => {
    const part: ToolPart = {
      kind: 'tool',
      id: 'call_1',
      name: 'read',
      status: 'completed',
      state: 'done',
      input: { path: 'a.txt' },
      time: { created: 1000, ran: 1100, completed: 1350 },
    };
    const at = (time: ToolPart['time']) => viewTool({ ...part, time }, format).at;
    expect(at({ created: 1000, ran: 1100 })).toBe(1000);
    expect(at({ ran: 1100 })).toBe(1100);
    // A creation time of 0 is none: the run time stands in for it.
    expect(at({ created: 0, ran: 1100 })).toBe(1100);
    expect(at({ created: -5, ran: 1100 })).toBe(1100);
    expect(at({ created: Number.NaN, ran: 1100 })).toBe(1100);
    expect(at({ created: 0, ran: 0 })).toBeUndefined();
    expect(at({})).toBeUndefined();
  });
});
