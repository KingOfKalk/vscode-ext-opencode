// Writes the combined client instructions file (SPEC-CFG-04, FR-CFG-14). No VS Code API: the text
// comes from `compute`, so the unit tests drive it with fake timers and a temporary folder.
//
// What OpenCode does with the file (#389, P2 and P3 on 2.4.1–2.4.3) sets the rules:
// - it watches only files that exist at its start, and a file deleted and created again is not
//   seen: the file is written before the spawn (`writeNow`, which the start waits for) and never
//   deleted; with every level off it holds one comment line (`NO_INSTRUCTIONS`);
// - every change reaches every running session with its next message: the file is written only
//   when its text changed, 500 ms after the last trigger (a save, a setting, trust, a checkout);
// - a write in place truncates first, and the watcher may read the empty file: every write is a
//   temporary file in the same folder renamed over it, which the watcher sees every time.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** The wait after the last trigger before the file is written (SPEC-CFG-04). */
export const WRITE_DELAY_MS = 500;

/** Windows may refuse a rename over a file another process has open for a moment: tries. */
const RENAME_TRIES = 5;
const RENAME_RETRY_MS = 50;

export interface WriterDeps {
  /** The absolute path of the combined file. */
  path: string;
  /** The text of the combined file now. */
  compute(): Promise<string>;
  log: {
    debug(message: string): void;
    info(message: string): void;
    warn(message: string): void;
  };
  /**
   * A write failed: the caller shows "Client instructions could not be written: …", once until a
   * write succeeds again.
   */
  failed(detail: string): void;
  delayMs?: number;
}

/** The result of a write. */
export type WriteResult =
  { ok: true; written: boolean; bytes: number } | { ok: false; detail: string };

export class InstructionsWriter {
  /** The text the file has, as far as this writer knows: written by it or read at the start. */
  private current: string | undefined;
  /** Writes run one after another. */
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private warned = false;
  private disposed = false;

  constructor(private readonly deps: WriterDeps) {}

  get path(): string {
    return this.deps.path;
  }

  /** Writes the file now if its text changed, after any write under way. */
  writeNow(): Promise<WriteResult> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const run = this.queue.then(() => this.write());
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Something the text depends on changed: writes 500 ms after the last trigger. */
  trigger(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.writeNow();
    }, this.deps.delayMs ?? WRITE_DELAY_MS);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async write(): Promise<WriteResult> {
    const { path, log } = this.deps;
    let text: string;
    try {
      text = await this.deps.compute();
    } catch (error) {
      return this.fail(error);
    }
    if (this.current === undefined) {
      // At the start: a file from an earlier window with the same text is not written again.
      this.current = await readFile(path, 'utf8').catch(() => undefined);
    }
    const bytes = Buffer.byteLength(text);
    if (text === this.current) {
      log.debug(`Client instructions unchanged (${String(bytes)} bytes)`);
      return { ok: true, written: false, bytes };
    }
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temporary, text, 'utf8');
      await renameOver(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      return this.fail(error);
    }
    this.current = text;
    this.warned = false;
    log.info(`Client instructions written (${String(bytes)} bytes)`);
    return { ok: true, written: true, bytes };
  }

  private fail(error: unknown): WriteResult {
    const detail = error instanceof Error ? error.message : String(error);
    this.deps.log.warn(`Client instructions could not be written: ${detail}`);
    if (!this.warned) {
      this.warned = true;
      this.deps.failed(detail);
    }
    return { ok: false, detail };
  }
}

/** `rename`, tried again for a moment when Windows says the target is busy. */
async function renameOver(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      const busy = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!busy || attempt >= RENAME_TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS * attempt));
    }
  }
}
