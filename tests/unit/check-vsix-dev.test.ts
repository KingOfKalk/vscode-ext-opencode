// SPEC-DIST-06, SPEC-DIST-02: scripts/check-vsix.mjs lets no dev code into a release .vsix and
// accepts it, and wants it, in the dev one. The decision is tested on text; the script itself on
// real archives (built here, stored without compression), where `unzip` is there.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEV_COMMAND_PREFIX,
  DEV_COMMANDS,
  DEV_DISPLAY_NAME,
  DEV_MARKERS,
  devProblems,
  isScanned,
  REQUIRED_FILES,
} from '../../scripts/check-vsix.mjs';

const HOST = 'extension/dist/extension.js';
const WEBVIEW = 'extension/dist/webview/main.js';
const CSS = 'extension/dist/webview/main.css';
const MANIFEST = 'extension/package.json';

const releaseManifest = JSON.stringify({
  contributes: { commands: [{ command: 'opencode.showVersion' }] },
});
const devManifest = JSON.stringify({
  displayName: DEV_DISPLAY_NAME,
  contributes: {
    commands: [
      { command: 'opencode.showVersion' },
      ...DEV_COMMANDS.map((command) => ({ command })),
    ],
  },
});

/** What a release has in the files that are scanned. */
const release = (): Map<string, string> =>
  new Map([
    [MANIFEST, releaseManifest],
    [HOST, 'function activate() {}'],
    [WEBVIEW, 'console.log(1)'],
    [CSS, 'body{color:red}'],
    ['extension/l10n/bundle.l10n.json', '{}'],
  ]);

/** What the dev build has: the commands in the manifest, the markers in the bundles. */
const dev = (): Map<string, string> =>
  new Map([
    ...release(),
    [MANIFEST, devManifest],
    [HOST, `activate(${JSON.stringify(DEV_MARKERS.host)})`],
    [WEBVIEW, `run(${JSON.stringify(DEV_MARKERS.webview)})`],
  ]);

describe('which entries are scanned', () => {
  it.each([
    'extension/package.json',
    'extension/package.nls.json',
    'extension/package.nls.de.json',
    'extension/dist/extension.js',
    'extension/dist/webview/main.js',
    'extension/dist/webview/main.css',
    'extension/dist/webview/chunks/mermaid-ABCD1234.js',
    'extension/dist/THIRD-PARTY-NOTICES.txt',
    'extension/dist/icons/circle-dark.svg',
    'extension/l10n/bundle.l10n.json',
    'extension/l10n/bundle.l10n.de.json',
  ])('%s', (name) => {
    expect(isScanned(name)).toBe(true);
  });

  it.each([
    'extension/dist/webview/codicon.ttf',
    'extension/dist/',
    'extension/docs/user-guide.md',
    'extension/readme.md',
    'extension/changelog.md',
    'extension/media/icon.png',
    'extension/media/opencode.woff',
    'extension/media/opencode.svg',
    'extension.vsixmanifest',
    '[Content_Types].xml',
  ])('not %s', (name) => {
    expect(isScanned(name)).toBe(false);
  });
});

describe('devProblems of a release (no --dev)', () => {
  it('accepts a release without dev code', () => {
    expect(devProblems(release(), false)).toEqual([]);
  });

  it('fails on any opencode.dev. command in package.json', () => {
    const entries = release();
    entries.set(
      MANIFEST,
      JSON.stringify({ contributes: { commands: [{ command: 'opencode.dev.dumpStore' }] } }),
    );
    expect(devProblems(entries, false)).toEqual([
      `${MANIFEST}: dev code in a release: ${DEV_COMMAND_PREFIX}`,
    ]);
  });

  it('fails on the prefix anywhere in the manifest, not only in the command list', () => {
    const entries = release();
    entries.set(MANIFEST, JSON.stringify({ menus: { when: 'opencode.dev.on' } }));
    expect(devProblems(entries, false)).toHaveLength(1);
  });

  // One test per needle: a needle nobody tests is a needle somebody can drop.
  it.each([...new Set([...DEV_MARKERS.host, ...DEV_MARKERS.webview])])(
    'fails on the marker %s in any bundle, one string slipped in',
    (marker) => {
      for (const name of [HOST, WEBVIEW, CSS, 'extension/l10n/bundle.l10n.json']) {
        const entries = release();
        entries.set(name, `${entries.get(name) ?? ''} /* ${marker} */`);
        expect(devProblems(entries, false), name).toEqual([
          `${name}: dev code in a release: ${marker}`,
        ]);
      }
    },
  );

  it('fails on the dev display name in any scanned file, in the manifest or a translation', () => {
    for (const name of [
      MANIFEST,
      HOST,
      WEBVIEW,
      'extension/package.nls.json',
      'extension/l10n/bundle.l10n.de.json',
    ]) {
      const entries = release();
      entries.set(name, `{"displayName": "${DEV_DISPLAY_NAME}"}`);
      expect(devProblems(entries, false), name).toEqual([
        `${name}: dev code in a release: ${DEV_DISPLAY_NAME}`,
      ]);
    }
  });

  it('reports every finding, sorted by file', () => {
    const entries = release();
    entries.set(WEBVIEW, DEV_MARKERS.webview.join(' '));
    entries.set(CSS, DEV_MARKERS.webview[0] ?? '');
    const found = devProblems(entries, false);
    expect(found).toHaveLength(DEV_MARKERS.webview.length + 1);
    expect([...found].sort()).toEqual(found.slice().sort());
    expect(found[0]).toContain(CSS);
  });

  it('does not look at the prose of the user guide', () => {
    // Not scanned, so not in the map: the caller passes scanned entries only.
    expect(isScanned('extension/docs/user-guide.md')).toBe(false);
  });
});

describe('devProblems of the dev build (--dev)', () => {
  it('accepts the dev build', () => {
    expect(devProblems(dev(), true)).toEqual([]);
  });

  it('fails on a release: no dev command, no marker', () => {
    const found = devProblems(release(), true);
    expect(found).toEqual([
      `${MANIFEST}: displayName is not ${DEV_DISPLAY_NAME}`,
      ...DEV_COMMANDS.map((id) => `${MANIFEST}: dev command missing: ${id}`),
      ...DEV_MARKERS.host.map((marker) => `${HOST}: dev marker missing: ${marker}`),
      ...DEV_MARKERS.webview.map((marker) => `${WEBVIEW}: dev marker missing: ${marker}`),
    ]);
  });

  it('fails on one command missing', () => {
    const entries = dev();
    entries.set(
      MANIFEST,
      JSON.stringify({
        displayName: DEV_DISPLAY_NAME,
        contributes: { commands: DEV_COMMANDS.slice(1).map((command) => ({ command })) },
      }),
    );
    expect(devProblems(entries, true)).toEqual([
      `${MANIFEST}: dev command missing: ${DEV_COMMANDS[0] ?? ''}`,
    ]);
  });

  it('fails on a dev command that is not in src/dev/manifest.json', () => {
    const entries = dev();
    entries.set(
      MANIFEST,
      JSON.stringify({
        displayName: DEV_DISPLAY_NAME,
        contributes: {
          commands: [...DEV_COMMANDS, 'opencode.dev.extra'].map((command) => ({ command })),
        },
      }),
    );
    expect(devProblems(entries, true)).toEqual([
      `${MANIFEST}: unknown dev command: opencode.dev.extra`,
    ]);
  });

  it.each([undefined, 'OpenCode', 'OpenCode (dev build) '])(
    'fails on the display name %j: it is the one thing that tells the dev build apart in VS Code',
    (displayName) => {
      const entries = dev();
      entries.set(MANIFEST, JSON.stringify({ ...JSON.parse(devManifest), displayName }));
      expect(devProblems(entries, true)).toEqual([
        `${MANIFEST}: displayName is not ${DEV_DISPLAY_NAME}`,
      ]);
    },
  );

  it('fails on a marker missing from its bundle: the host marker in the webview does not count', () => {
    const entries = dev();
    entries.set(HOST, 'nothing');
    entries.set(WEBVIEW, JSON.stringify(DEV_MARKERS.host));
    // Every host marker is missing from the host; a webview marker the host list shares with it is
    // found in the webview text here.
    const shared = DEV_MARKERS.webview.filter((marker) => DEV_MARKERS.host.includes(marker));
    expect(devProblems(entries, true)).toHaveLength(
      DEV_MARKERS.host.length + DEV_MARKERS.webview.length - shared.length,
    );
  });

  it('fails on a package.json that is no JSON, or a missing bundle', () => {
    const entries = dev();
    entries.set(MANIFEST, '{');
    entries.delete(HOST);
    const found = devProblems(entries, true);
    expect(found).toContain(`${MANIFEST}: not JSON`);
    expect(found).toContain(`${HOST}: dev marker missing: ${DEV_MARKERS.host[0] ?? ''}`);
  });
});

/** A zip with stored (uncompressed) entries: enough for `unzip`. */
function zip(files: ReadonlyMap<string, string>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(header, nameBytes, data);
    central.push(entry, nameBytes);
    offset += header.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const hasUnzip = spawnSync('unzip', ['-v']).error === undefined;

// Without `unzip` the archive tests cannot run: a local run skips them, CI fails (a guard that
// never runs guards nothing).
it.runIf(!hasUnzip && Boolean(process.env.CI))('has unzip in CI, the archive tests need it', () => {
  expect(hasUnzip, 'unzip is missing in CI: check-vsix.mjs is not tested on archives').toBe(true);
});

describe.skipIf(!hasUnzip)('check-vsix.mjs on archives', () => {
  const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'check-vsix.mjs');
  let dir: string;

  /**
   * An archive with every required file and one webview chunk (issue 390), `scanned` overriding
   * the text of the scanned ones.
   */
  function archive(name: string, scanned: ReadonlyMap<string, string>): string {
    const files = new Map(REQUIRED_FILES.map((file) => [file, '']));
    files.set('extension/dist/webview/chunks/mermaid-ABCD1234.js', '');
    for (const [file, text] of scanned) files.set(file, text);
    const path = join(dir, name);
    writeFileSync(path, zip(files));
    return path;
  }

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'check-vsix-'));
    mkdirSync(dir, { recursive: true });
  });
  afterAll(() => {
    rmSync(dir, { recursive: true });
  });

  it('accepts a release without dev code', () => {
    const { status, stdout, stderr } = run(archive('release.vsix', release()));
    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(stdout).toContain('no dev code');
  });

  it('rejects a release with one dev string slipped into the webview bundle', () => {
    const entries = release();
    entries.set(WEBVIEW, `console.log(1);/*${DEV_MARKERS.webview[0] ?? ''}*/`);
    const { status, stderr } = run(archive('slipped.vsix', entries));
    expect(status).toBe(1);
    expect(stderr).toContain(`${WEBVIEW}: dev code in a release: ${DEV_MARKERS.webview[0] ?? ''}`);
  });

  it('rejects a release with one dev string slipped into a webview chunk (issue 390)', () => {
    const chunk = 'extension/dist/webview/chunks/mermaid-ABCD1234.js';
    const entries = release();
    entries.set(chunk, `console.log(1);/*${DEV_MARKERS.webview[0] ?? ''}*/`);
    const { status, stderr } = run(archive('chunk.vsix', entries));
    expect(status).toBe(1);
    expect(stderr).toContain(`${chunk}: dev code in a release: ${DEV_MARKERS.webview[0] ?? ''}`);
  });

  it('rejects a release with a dev command in package.json', () => {
    const entries = release();
    entries.set(MANIFEST, devManifest);
    const { status, stderr } = run(archive('command.vsix', entries));
    expect(status).toBe(1);
    expect(stderr).toContain(`${MANIFEST}: dev code in a release: ${DEV_COMMAND_PREFIX}`);
  });

  it('rejects a release with a dev marker in main.css', () => {
    const entries = release();
    entries.set(CSS, `#${DEV_MARKERS.webview[1] ?? ''}{color:red}`);
    const { status, stderr } = run(archive('css.vsix', entries));
    expect(status).toBe(1);
    expect(stderr).toContain(CSS);
  });

  it('rejects the dev build when it is checked as a release', () => {
    const { status } = run(archive('dev-as-release.vsix', dev()));
    expect(status).toBe(1);
  });

  it('accepts the dev build with --dev', () => {
    const { status, stdout, stderr } = run('--dev', archive('dev.vsix', dev()));
    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(stdout).toContain('a dev build');
  });

  it('rejects a release with --dev: it is no dev build', () => {
    const { status, stderr } = run('--dev', archive('release-as-dev.vsix', release()));
    expect(status).toBe(1);
    expect(stderr).toContain('dev command missing');
  });

  it('reads bundles of several MB (more than the default output buffer)', () => {
    const entries = release();
    entries.set(WEBVIEW, 'x'.repeat(5_000_000));
    expect(run(archive('large.vsix', entries)).status).toBe(0);
  });
});

describe('the markers are in the source of the dev modules', () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, '..', '..', path), 'utf8');

  it.each([
    ['src/dev/protocolLog.ts', 'oc-dev-protocol-log'],
    ['src/dev/storeDump.ts', 'oc-dev-store-dump'],
    ['src/dev/messages.ts', 'oc-dev-message'],
    ['src/dev/palette.ts', 'oc-dev-palette'],
    ['src/webview/dev/elementIds.ts', 'oc-dev-element-ids'],
    ['src/webview/dev/loudPalette.ts', 'oc-dev-loud-palette'],
  ])('%s carries %s', (path, marker) => {
    expect(read(path)).toContain(marker);
    expect([...DEV_MARKERS.host, ...DEV_MARKERS.webview]).toContain(marker);
  });
});
