// SPEC-CHAT-04, SPEC-API-08 AC-2: what the block of a tool call shows: icon, target per the table
// of the spec (the generic rule for other tools), input, output and duration.
import { describe, expect, it } from 'vitest';
import { toolIcon, toolOutput, toolTarget, viewTool } from '../../src/chat/tools';
import type { ToolPart } from '../../src/store/model';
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
      input: '{\n  "path": "missing.txt"\n}',
      error: 'File not found: missing.txt',
      duration: 250,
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
