// SPEC-CHG-05 (#233, review 1 of #279): the VS Code side of Discard (discardHost.ts) on a real
// temporary folder, with a stand-in of the `vscode` API of this file: what a read finds (a link is
// never followed), `wx` never writes over a file or through a link, a delete and an edit go only
// while the file is what the step expects and no editor has unsaved changes to it, the document's
// own check, its line ends, the rollback after a failed save, the check of the disk after a save
// (format on save), and git's permission bits of a file created again.
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discardFiles } from '../../src/review/discardHost';

const fake = vi.hoisted(() => {
  class Uri {
    constructor(readonly fsPath: string) {}
    readonly scheme = 'file';
    toString(): string {
      return `file://${this.fsPath}`;
    }
    static file(path: string): Uri {
      return new Uri(path);
    }
  }
  class Range {
    constructor(
      readonly start: number,
      readonly end: number,
    ) {}
  }
  class WorkspaceEdit {
    edits: { uri: Uri; range: Range; text: string }[] = [];
    replace(uri: Uri, range: Range, text: string): void {
      this.edits.push({ uri, range, text });
    }
  }
  /** A text document: its text, unsaved changes, line ends; `save` writes it to disk. */
  interface Doc {
    uri: Uri;
    text: string;
    isDirty: boolean;
    eol: number;
    getText(): string;
    positionAt(offset: number): number;
    save(): Promise<boolean>;
  }
  const state = {
    /** The documents open now (`textDocuments`), by path. */
    docs: new Map<string, Doc>(),
    /** What `save` does: write the text (default), fail, throw, or change it (format on save). */
    save: 'write' as 'write' | 'fail' | 'throw' | ((text: string) => string),
    /** How often a save ran; the edits applied. */
    saves: 0,
    applied: [] as WorkspaceEdit[],
    /** `applyEdit` refuses. */
    applyFails: false,
    /** Changes the text when the next edit is applied, as another edit at the same time would. */
    applyAlso: undefined as ((text: string) => string) | undefined,
    /** The file system (node:fs, set by the tests: the stand-in is hoisted above the imports). */
    read: (path: string): string => {
      throw new Error(`no file system for ${path}`);
    },
    write: (path: string, text: string): void => {
      throw new Error(`no file system for ${path} (${String(text.length)} units)`);
    },
  };
  const BOM = '\uFEFF';
  function open(uri: Uri, eol = 1): Doc {
    const known = state.docs.get(uri.fsPath);
    if (known) return known;
    const raw = state.read(uri.fsPath);
    const doc: Doc = {
      uri,
      text: raw.startsWith(BOM) ? raw.slice(1) : raw,
      isDirty: false,
      eol,
      getText: () => doc.text,
      positionAt: (offset) => offset,
      save: () => {
        state.saves++;
        if (state.save === 'fail') return Promise.resolve(false);
        if (state.save === 'throw') return Promise.reject(new Error('EACCES'));
        const text = typeof state.save === 'function' ? state.save(doc.text) : doc.text;
        const had = state.read(uri.fsPath).startsWith(BOM);
        state.write(uri.fsPath, `${had ? BOM : ''}${text}`);
        doc.text = text;
        doc.isDirty = false;
        return Promise.resolve(true);
      },
    };
    state.docs.set(uri.fsPath, doc);
    return doc;
  }
  const vscode = {
    Uri,
    Range,
    WorkspaceEdit,
    EndOfLine: { LF: 1, CRLF: 2 },
    workspace: {
      get textDocuments() {
        return [...state.docs.values()];
      },
      notebookDocuments: [],
      openTextDocument: (uri: Uri) => Promise.resolve(open(uri)),
      applyEdit: (edit: WorkspaceEdit) => {
        if (state.applyFails) return Promise.resolve(false);
        state.applied.push(edit);
        for (const { uri, range, text } of edit.edits) {
          const doc = open(uri);
          doc.text = doc.text.slice(0, range.start) + text + doc.text.slice(range.end);
          if (state.applyAlso) doc.text = state.applyAlso(doc.text);
          state.applyAlso = undefined;
          doc.isDirty = true;
        }
        return Promise.resolve(true);
      },
    },
    window: {
      showWarningMessage: () => Promise.resolve(undefined),
      showInformationMessage: () => Promise.resolve(undefined),
    },
  };
  return { state, vscode, open, Uri };
});

vi.mock('vscode', () => fake.vscode);

const { state } = fake;
let dir = '';
const host = () =>
  discardFiles({
    root: () => Promise.resolve(dir),
    resolver: () => Promise.resolve(() => Promise.resolve(undefined)),
  });
const at = (name: string) => join(dir, name);
const disk = (name: string) => readFileSync(at(name), 'utf8');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'discard-host-'));
  state.docs.clear();
  state.save = 'write';
  state.saves = 0;
  state.applied = [];
  state.applyFails = false;
  state.applyAlso = undefined;
  state.read = (path) => readFileSync(path, 'utf8');
  state.write = (path, text) => writeFileSync(path, text);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('discardHost: reads', () => {
  it('a link is never followed; a missing file, a folder; a BOM stays in the text; unsaved editor text wins', async () => {
    writeFileSync(at('target.ts'), 'secret\n');
    symlinkSync(at('target.ts'), at('link.ts'));
    symlinkSync(at('nowhere.ts'), at('dangling.ts'));
    writeFileSync(at('bom.ts'), '\uFEFFa\n');
    expect(await host().read(at('link.ts'))).toEqual({ state: 'link' });
    expect(await host().read(at('dangling.ts'))).toEqual({ state: 'link' });
    expect(await host().read(at('missing.ts'))).toEqual({ state: 'missing' });
    expect(await host().read(dir)).toEqual({ state: 'unreadable' });
    expect(await host().read(at('bom.ts'))).toEqual({
      state: 'text',
      text: '\uFEFFa\n',
      dirty: false,
    });
    const doc = fake.open(fake.Uri.file(at('bom.ts')));
    doc.text = 'typed\n';
    doc.isDirty = true;
    expect(await host().read(at('bom.ts'))).toEqual({
      state: 'text',
      text: 'typed\n',
      dirty: true,
    });
  });
});

describe('discardHost: create and delete', () => {
  it('`wx`: never over a file, nor through a link (also a dangling one), which stays as it was', async () => {
    writeFileSync(at('there.ts'), 'mine\n');
    symlinkSync(at('outside.ts'), at('dangling.ts'));
    expect(await host().write(at('there.ts'), { kind: 'create', text: 'x\n' })).toBe('changed');
    expect(disk('there.ts')).toBe('mine\n');
    expect(await host().write(at('dangling.ts'), { kind: 'create', text: 'x\n' })).toBe('changed');
    expect(() => statSync(at('outside.ts'))).toThrow();
    expect(await host().write(at('sub/dir/new.ts'), { kind: 'create', text: '\uFEFFx\r\n' })).toBe(
      'done',
    );
    expect(readFileSync(at('sub/dir/new.ts'))).toEqual(Buffer.from('\uFEFFx\r\n'));
  });

  it("git's permission bits: an executable comes back executable (POSIX)", async () => {
    if (process.platform === 'win32') return;
    expect(await host().write(at('run.sh'), { kind: 'create', text: 'echo\n', mode: 0o755 })).toBe(
      'done',
    );
    expect(statSync(at('run.sh')).mode & 0o777).toBe(0o755);
  });

  it('a delete goes only while the file holds what is expected and no editor has unsaved changes; never a link', async () => {
    writeFileSync(at('a.ts'), 'agent\n');
    expect(await host().write(at('a.ts'), { kind: 'delete', expected: 'other\n' })).toBe('changed');
    const doc = fake.open(fake.Uri.file(at('a.ts')));
    doc.isDirty = true;
    expect(await host().write(at('a.ts'), { kind: 'delete', expected: 'agent\n' })).toBe('changed');
    doc.isDirty = false;
    state.docs.clear();
    writeFileSync(at('target.ts'), 'agent\n');
    symlinkSync(at('target.ts'), at('link.ts'));
    expect(await host().write(at('link.ts'), { kind: 'delete', expected: 'agent\n' })).toBe(
      'changed',
    );
    expect(disk('target.ts')).toBe('agent\n');
    expect(await host().write(at('a.ts'), { kind: 'delete', expected: 'agent\n' })).toBe('done');
    expect(() => statSync(at('a.ts'))).toThrow();
  });
});

describe('discardHost: edits', () => {
  const step = { kind: 'edit' as const, expected: 'a\nagent\nc\n', text: 'a\nold\nc\n' };

  it('one edit over the lines that differ, then saved: the disk has the planned text', async () => {
    writeFileSync(at('a.ts'), step.expected);
    expect(await host().write(at('a.ts'), step)).toBe('done');
    expect(disk('a.ts')).toBe(step.text);
    expect(state.applied).toHaveLength(1);
    expect(state.applied[0]?.edits.map(({ range, text }) => ({ range, text }))).toEqual([
      { range: { start: 2, end: 8 }, text: 'old\n' },
    ]);
    expect(state.docs.get(at('a.ts'))?.isDirty).toBe(false);
  });

  it('refused before anything changes: unsaved changes, a disk that no longer holds the text, a document that differs, other line ends', async () => {
    writeFileSync(at('a.ts'), step.expected);
    const doc = fake.open(fake.Uri.file(at('a.ts')));
    doc.isDirty = true;
    expect(await host().write(at('a.ts'), step)).toBe('changed');
    doc.isDirty = false;
    writeFileSync(at('a.ts'), 'a\nchanged\nc\n');
    expect(await host().write(at('a.ts'), step)).toBe('changed');
    writeFileSync(at('a.ts'), step.expected);
    // The document (not dirty) still shows another text than the disk.
    doc.text = 'a\nstale\nc\n';
    expect(await host().write(at('a.ts'), step)).toBe('changed');
    doc.text = step.expected;
    doc.eol = 2;
    expect(await host().write(at('a.ts'), step)).toBe('lineEnds');
    expect(state.applied).toEqual([]);
    expect(disk('a.ts')).toBe(step.expected);
  });

  it('a save that fails or throws: the document goes back to the disk text, nothing unsaved is left', async () => {
    for (const save of ['fail', 'throw'] as const) {
      state.docs.clear();
      writeFileSync(at('a.ts'), step.expected);
      state.save = save;
      expect(await host().write(at('a.ts'), step)).toBe('failed');
      const doc = state.docs.get(at('a.ts'));
      expect(doc?.getText()).toBe(step.expected);
      expect(disk('a.ts')).toBe(step.expected);
    }
  });

  it('an edit that does not give the planned text (another edit at once): rolled back, failed', async () => {
    writeFileSync(at('a.ts'), step.expected);
    state.applyAlso = (text) => `${text}x\n`;
    expect(await host().write(at('a.ts'), step)).toBe('failed');
    expect(state.docs.get(at('a.ts'))?.getText()).toBe(step.expected);
    expect(state.docs.get(at('a.ts'))?.isDirty).toBe(false);
    expect(disk('a.ts')).toBe(step.expected);
  });

  it('format on save changed the saved text: `altered`', async () => {
    writeFileSync(at('a.ts'), step.expected);
    state.save = (text) => `${text}// formatted\n`;
    expect(await host().write(at('a.ts'), step)).toBe('altered');
    expect(disk('a.ts')).toBe(`${step.text}// formatted\n`);
  });

  it('a BOM stays: the document edits the text without it, the file keeps it', async () => {
    writeFileSync(at('a.ts'), `\uFEFF${step.expected}`);
    expect(
      await host().write(at('a.ts'), {
        kind: 'edit',
        expected: `\uFEFF${step.expected}`,
        text: `\uFEFF${step.text}`,
      }),
    ).toBe('done');
    expect(disk('a.ts')).toBe(`\uFEFF${step.text}`);
  });
});
