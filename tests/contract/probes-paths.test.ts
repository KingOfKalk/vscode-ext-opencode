// Probes for issue 172 (SPEC-CHAT-12): what file links rely on. A tool call writes a relative path
// as the model wrote it, and OpenCode resolves it against the session's folder
// (`location.directory`), not the instance's: the host tries the session folder first. The tool
// block names that path as its file, and the host finds the file the call wrote, inside the
// workspace folder; a path out of the workspace that the agent names stays no file.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileResolver, resolvedCandidates } from '../../src/chat/files';
import { findPaths } from '../../src/chat/paths';
import { viewMessage } from '../../src/chat/view';
import { format } from '../unit/l10n-format';
import { cleanUp } from './harness';
import { afterTool, both, fromUser, notAfterTool } from './mock-llm';
import { closeStacks, connect, idle, until } from './stack';
import { TARGETS } from './versions';

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

const ANSWER = 'Wrote notes/new.md:1, read ../README.md, and left notes/missing.md alone.';

describe.each(TARGETS)('OpenCode $version: file links', ({ binary, version }) => {
  it('SPEC-CHAT-12: a relative path of a tool call is in the session folder; the host finds the file it wrote', async () => {
    const setup = await connect(binary, version);
    const { store, mock, sandbox } = setup;
    // The session works in a folder below the workspace folder (a package of a monorepo).
    const folder = join(sandbox.work, 'pkg');
    mkdirSync(join(folder, 'notes'), { recursive: true });
    writeFileSync(join(sandbox.work, 'README.md'), '# Contract\n');
    const created = await setup.connection.client?.createSession({
      location: { directory: folder },
    });
    const id = created?.id;
    if (typeof id !== 'string') throw new Error('no session created');
    await until('the store knows the session', () => store.session(id) !== undefined);
    expect(store.session(id)?.directory).toBe(folder);
    store.registerOpenSessions(() => [id]);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PATHS'), notAfterTool),
        calls: [{ name: 'write', args: { path: 'notes/new.md', content: 'new\n' } }],
      },
      { kind: 'text', when: both(fromUser('PATHS'), afterTool), text: ANSWER },
    );
    expect(await setup.actions.send(id, 'PATHS')).toEqual({ ok: true });
    await until(
      'the answer is done',
      () =>
        idle(setup, id)() &&
        store
          .messages(id)
          .some(
            (message) =>
              message.kind === 'assistant' &&
              message.parts.some((part) => part.kind === 'text' && part.text === ANSWER),
          ),
      30_000,
    );

    // OpenCode wrote the file in the session's folder, not in the instance's.
    expect(existsSync(join(folder, 'notes', 'new.md'))).toBe(true);
    expect(existsSync(join(sandbox.work, 'notes', 'new.md'))).toBe(false);

    // The tool block names the path as the call wrote it (the call and the text are two steps).
    const parts = store
      .messages(id)
      .flatMap((message) =>
        message.kind === 'assistant' ? (viewMessage(message, format, store)?.parts ?? []) : [],
      );
    const write = parts.find((part) => part.kind === 'tool');
    expect(write).toMatchObject({ name: 'write', status: 'completed', file: 'notes/new.md' });

    // The host's answer for the message: the file the call wrote, with and without its line; the
    // README above the session folder is in the workspace folder too; the missing file is none.
    const text = parts.find((part) => part.kind === 'text');
    const candidates = [
      ...(text?.kind === 'text' ? findPaths(text.text).map((match) => match.candidate) : []),
      write?.kind === 'tool' && write.file !== undefined ? write.file : '',
    ];
    expect(candidates).toEqual([
      'notes/new.md:1',
      '../README.md',
      'notes/missing.md',
      'notes/new.md',
    ]);
    const roots = { session: folder, folders: [sandbox.work] };
    expect(await resolvedCandidates(candidates, new FileResolver(roots))).toEqual([
      'notes/new.md:1',
      '../README.md',
      'notes/new.md',
    ]);
    // With the session folder as the only workspace folder, ../README.md is outside: plain text.
    expect(
      await resolvedCandidates(candidates, new FileResolver({ ...roots, folders: [folder] })),
    ).toEqual(['notes/new.md:1', 'notes/new.md']);
  }, 60_000);
});
