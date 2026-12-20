// How the uninstall test reads what VS Code has done with the uninstalled extension
// (SPEC-INST-14 AC-2, #472): the marks in `.obsolete`, the stage of the clean-up, the log lines.
import { describe, expect, it } from 'vitest';
import {
  CLEANUP_LINES_MAX,
  cleanupLines,
  cleanupStage,
  EXPECTED_STAGES,
  markedEntries,
  UNINSTALL_PHASES,
} from '../integration/uninstall-shared.mjs';

const ID = 'KingOfKalk.vscode-ext-opencode';

describe('markedEntries', () => {
  it('lists none for a missing, empty or unreadable file', () => {
    expect(markedEntries(undefined, ID)).toEqual([]);
    expect(markedEntries('', ID)).toEqual([]);
    expect(markedEntries('  \n', ID)).toEqual([]);
    expect(markedEntries('{"kingofkalk.vscode-ext-opencode-0.8.0": tr', ID)).toEqual([]);
    expect(markedEntries('null', ID)).toEqual([]);
    expect(markedEntries('["kingofkalk.vscode-ext-opencode-0.8.0"]', ID)).toEqual([]);
    expect(markedEntries('{}', ID)).toEqual([]);
  });

  it('lists one mark of the extension, in any case', () => {
    expect(markedEntries('{"kingofkalk.vscode-ext-opencode-0.8.0":true}', ID)).toEqual([
      'kingofkalk.vscode-ext-opencode-0.8.0',
    ]);
    expect(markedEntries('{"KingOfKalk.vscode-ext-opencode-1.0.0-linux-arm64":true}', ID)).toEqual(
      ['KingOfKalk.vscode-ext-opencode-1.0.0-linux-arm64'],
    );
  });

  it('lists every version, sorted, and leaves out other extensions and false entries', () => {
    const raw = JSON.stringify({
      'kingofkalk.vscode-ext-opencode-0.9.0': true,
      'kingofkalk.vscode-ext-opencode-0.8.0': true,
      'kingofkalk.vscode-ext-opencode-0.7.0': false,
      'kingofkalk.vscode-ext-opencode-preview-1.0.0': true,
      'kingofkalk.vscode-ext-opencodex-1.0.0': true,
      'other.vscode-ext-opencode-1.0.0': true,
      'xkingofkalk.vscode-ext-opencode-1.0.0': true,
    });
    expect(markedEntries(raw, ID)).toEqual([
      'kingofkalk.vscode-ext-opencode-0.8.0',
      'kingofkalk.vscode-ext-opencode-0.9.0',
    ]);
  });

  it('reads a file with 1,000 entries of other extensions', () => {
    const entries: Record<string, boolean> = {};
    for (let i = 0; i < 1000; i++) entries[`publisher${String(i)}.name-1.0.${String(i)}`] = true;
    entries['kingofkalk.vscode-ext-opencode-0.8.0'] = true;
    expect(markedEntries(JSON.stringify(entries), ID)).toEqual([
      'kingofkalk.vscode-ext-opencode-0.8.0',
    ]);
  });

  it('treats the dots of the ID literally', () => {
    expect(markedEntries('{"kingofkalkXvscode-ext-opencode-0.8.0":true}', ID)).toEqual([]);
  });
});

describe('cleanupStage', () => {
  it('names each state the clean-up passes through', () => {
    const at = (marked: boolean, extensionFolder: boolean, globalStorage: boolean) =>
      cleanupStage({ marked, extensionFolder, globalStorage });
    expect(at(false, true, true)).toBe('not marked');
    expect(at(true, true, true)).toBe('marked');
    // The global storage goes first, then the extension's folder, then the mark.
    expect(at(true, true, false)).toBe('removing');
    expect(at(true, false, false)).toBe('removing');
    expect(at(true, false, true)).toBe('removing');
    expect(at(false, false, false)).toBe('removed');
    expect(at(false, false, true)).toBe('unexpected');
    expect(at(false, true, false)).toBe('unexpected');
  });

  it('expects a mark or the removal at the first start and the removal at the second', () => {
    expect(UNINSTALL_PHASES).toEqual(['empty', 'session', 'after', 'again']);
    expect(EXPECTED_STAGES.after).toEqual(['marked', 'removed']);
    expect(EXPECTED_STAGES.again).toEqual(['removed']);
  });
});

describe('cleanupLines', () => {
  const MARKED_151 =
    '2026-12-20 09:15:25.134 [info] Marked extension as removed kingofkalk.vscode-ext-opencode-0.8.0';
  const DECIDED_151 = '2026-12-20 09:15:25.133 [debug] No extensions are marked as removed.';
  const DELETED_195 =
    '2026-12-20 09:15:14.928 [info] Deleted uninstalled extension from disk kingofkalk.vscode-ext-opencode /x/extensions/kingofkalk.vscode-ext-opencode-0.8.0';
  const DECIDED_195 =
    '2026-12-20 09:15:14.878 [debug] Removing uninstalled extensions: ["kingofkalk.vscode-ext-opencode-0.8.0"]';

  it('finds nothing in an empty log or one without such lines', () => {
    expect(cleanupLines('', ID)).toEqual([]);
    expect(cleanupLines('2026-12-20 09:15:25.000 [info] Started\n', ID)).toEqual([]);
  });

  it('keeps the marking, the decision and the removal of both versions', () => {
    const log = [
      '2026-12-20 09:15:25.000 [info] Started',
      DECIDED_151,
      MARKED_151,
      DECIDED_195,
      DELETED_195,
      '2026-12-20 09:15:25.200 [info] Marked extension as removed other.extension-1.0.0',
      '2026-12-20 09:15:25.300 [info] Installing kingofkalk.vscode-ext-opencode',
      '',
    ].join('\r\n');
    expect(cleanupLines(log, ID)).toEqual([DECIDED_151, MARKED_151, DECIDED_195, DELETED_195]);
  });

  it(`keeps the last ${String(CLEANUP_LINES_MAX)} of 1,000 lines`, () => {
    const lines = Array.from(
      { length: 1000 },
      (_, i) => `2026-12-20 09:15:25.000 [info] Marked extension as removed ${ID}-0.0.${String(i)}`,
    );
    const kept = cleanupLines(lines.join('\n'), ID);
    expect(kept).toHaveLength(CLEANUP_LINES_MAX);
    expect(kept.at(-1)).toBe(lines.at(-1));
  });
});
