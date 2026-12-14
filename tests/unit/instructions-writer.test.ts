// The writer of the combined file (SPEC-CFG-04, FR-CFG-14): written before the spawn, atomically,
// only when the text changed, 500 ms after the last trigger; a failed write warns once.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InstructionsWriter, WRITE_DELAY_MS } from '../../src/instructions/writer';

let box: string;
let path: string;
let text: string;
let computed: number;
let failures: string[];

const log = { debug: () => undefined, info: () => undefined, warn: () => undefined };

function writer(extra: Partial<ConstructorParameters<typeof InstructionsWriter>[0]> = {}) {
  return new InstructionsWriter({
    path,
    compute: () => {
      computed++;
      return Promise.resolve(text);
    },
    log,
    failed: (detail) => failures.push(detail),
    ...extra,
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  box = realpathSync(mkdtempSync(join(tmpdir(), 'writer-')));
  path = join(box, 'storage', 'instructions', 'combined.md');
  text = 'V1\n';
  computed = 0;
  failures = [];
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(box, { recursive: true, force: true });
});

describe('InstructionsWriter', () => {
  it('writeNow: creates the folder and the file before the spawn, and leaves no temporary file', async () => {
    const result = await writer().writeNow();
    expect(result).toEqual({ ok: true, written: true, bytes: 3, text: 'V1\n' });
    expect(readFileSync(path, 'utf8')).toBe('V1\n');
    expect(readdirSync(join(box, 'storage', 'instructions'))).toEqual(['combined.md']);
  });

  it('an unchanged text is not written again; a file of an earlier window with the same text neither', async () => {
    const first = writer();
    await first.writeNow();
    expect(await first.writeNow()).toEqual({ ok: true, written: false, bytes: 3, text: 'V1\n' });
    expect(await writer().writeNow()).toEqual({ ok: true, written: false, bytes: 3, text: 'V1\n' });
  });

  it('the default wait is 500 ms after the last trigger', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const one = writer();
    one.trigger();
    await vi.advanceTimersByTimeAsync(WRITE_DELAY_MS - 1);
    expect(computed).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(computed).toBe(1);
    vi.useRealTimers();
    // Waits for the write under way before the folder goes.
    await one.writeNow();
    expect(WRITE_DELAY_MS).toBe(500);
  });

  it('two quick triggers are one write after the last; an unchanged trigger writes nothing', async () => {
    const one = writer({ delayMs: 300 });
    await one.writeNow();
    computed = 0;
    text = 'V2\n';
    one.trigger();
    await sleep(100);
    text = 'V3\n';
    one.trigger();
    await sleep(200);
    // 300 ms after the first trigger, 200 ms after the second: nothing yet.
    expect(computed).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe('V1\n');
    await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toBe('V3\n'), { timeout: 5_000 });
    expect(computed).toBe(1);
    const before = statSync(path).mtimeMs;
    one.trigger();
    await vi.waitFor(() => expect(computed).toBe(2), { timeout: 5_000 });
    await one.writeNow();
    expect(statSync(path).mtimeMs).toBe(before);
  });

  it('every level off: the comment line is written, the file never deleted', async () => {
    const one = writer();
    await one.writeNow();
    text = '<!-- No VSCode client instructions are enabled. -->\n';
    await one.writeNow();
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('1 MiB × 4 is written whole', async () => {
    text = 'x'.repeat(4 * 1024 * 1024 + 100);
    expect(await writer().writeNow()).toMatchObject({ ok: true, written: true });
    expect(readFileSync(path, 'utf8')).toHaveLength(text.length);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a write that fails: the result says so, the caller warns once until a write succeeds, no temporary file stays',
    async () => {
      const one = writer();
      await one.writeNow();
      const dir = join(box, 'storage', 'instructions');
      chmodSync(dir, 0o500);
      try {
        text = 'V2\n';
        const failed = await one.writeNow();
        expect(failed.ok).toBe(false);
        text = 'V3\n';
        expect((await one.writeNow()).ok).toBe(false);
        expect(failures).toHaveLength(1);
      } finally {
        chmodSync(dir, 0o700);
      }
      expect(readdirSync(dir)).toEqual(['combined.md']);
      expect(readFileSync(path, 'utf8')).toBe('V1\n');
      expect((await one.writeNow()).ok).toBe(true);
      chmodSync(dir, 0o500);
      try {
        text = 'V4\n';
        await one.writeNow();
      } finally {
        chmodSync(dir, 0o700);
      }
      expect(failures).toHaveLength(2);
    },
  );

  it('a folder in place of the file fails without a throw', async () => {
    mkdirSync(path, { recursive: true });
    const result = await writer().writeNow();
    expect(result.ok).toBe(false);
    expect(failures).toHaveLength(1);
  });

  it('a compute that throws is a failed write; the file stays', async () => {
    await writer().writeNow();
    const result = await writer({
      compute: () => Promise.reject(new Error('no levels')),
    }).writeNow();
    expect(result).toEqual({ ok: false, detail: 'no levels' });
    expect(readFileSync(path, 'utf8')).toBe('V1\n');
    expect(failures).toEqual(['no levels']);
  });

  it('n2 (#407 review): a file changed behind the writer (another window, a hand edit) is written again', async () => {
    const one = writer();
    await one.writeNow();
    writeFileSync(path, 'EDITED BY HAND\n');
    expect(await one.writeNow()).toEqual({ ok: true, written: true, bytes: 3, text: 'V1\n' });
    expect(readFileSync(path, 'utf8')).toBe('V1\n');
  });

  it('n1 (#407 review): an unchanged write after a failure counts as a success: the next failure warns again', async () => {
    let fail = false;
    const one = writer({
      compute: () => (fail ? Promise.reject(new Error('broken')) : Promise.resolve(text)),
    });
    await one.writeNow();
    fail = true;
    await one.writeNow();
    expect(failures).toEqual(['broken']);
    fail = false;
    expect(await one.writeNow()).toEqual({ ok: true, written: false, bytes: 3, text: 'V1\n' });
    fail = true;
    await one.writeNow();
    expect(failures).toEqual(['broken', 'broken']);
  });

  it('a trigger after dispose writes nothing', async () => {
    const one = writer({ delayMs: 10 });
    one.dispose();
    one.trigger();
    await sleep(100);
    expect(computed).toBe(0);
  });

  it('SPEC-CFG-06: `settled` hears every write, written or not, failed or not, with the text now in the file; a listener that throws stops nothing', async () => {
    const heard: unknown[] = [];
    let fail = false;
    const one = writer({
      compute: () => (fail ? Promise.reject(new Error('broken')) : Promise.resolve(text)),
      settled: (result) => {
        heard.push(result);
        throw new Error('a bad listener');
      },
    });
    await one.writeNow();
    await one.writeNow();
    text = 'V2\n';
    expect(await one.writeNow()).toEqual({ ok: true, written: true, bytes: 3, text: 'V2\n' });
    fail = true;
    await one.writeNow();
    expect(heard).toEqual([
      { ok: true, written: true, bytes: 3, text: 'V1\n' },
      { ok: true, written: false, bytes: 3, text: 'V1\n' },
      { ok: true, written: true, bytes: 3, text: 'V2\n' },
      { ok: false, detail: 'broken' },
    ]);
    expect(readFileSync(path, 'utf8')).toBe('V2\n');
  });
});
