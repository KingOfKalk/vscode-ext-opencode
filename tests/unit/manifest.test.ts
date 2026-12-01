import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { minimumVersion } from '../../scripts/vscode.mjs';
import { COMMANDS, EXTENSION_ID } from '../../src/ids';

interface Command {
  command: string;
  title: string;
  category?: string;
}

interface Manifest {
  name: string;
  displayName: string;
  description: string;
  publisher: string;
  version: string;
  license: string;
  main: string;
  extensionKind: string[];
  engines: { vscode: string; node: string };
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
  activationEvents?: string[];
  contributes: { commands: Command[] };
}

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as Manifest;

describe('package.json manifest', () => {
  it('has the extension ID KingOfKalk.vscode-ext-opencode', () => {
    expect(`${pkg.publisher}.${pkg.name}`).toBe('KingOfKalk.vscode-ext-opencode');
    expect(EXTENSION_ID).toBe('KingOfKalk.vscode-ext-opencode');
  });

  it('is named OpenCode and MIT licensed', () => {
    expect(pkg.displayName).toBe('OpenCode');
    expect(pkg.description).toBe('Native VS Code UI for OpenCode.');
    expect(pkg.license).toBe('MIT');
  });

  it('runs in the workspace, from the one bundle', () => {
    expect(pkg.extensionKind).toEqual(['workspace']);
    expect(pkg.main).toBe('./dist/extension.js');
  });

  it('pins engines.vscode to @types/vscode', () => {
    expect(pkg.engines.vscode).toBe('^1.95.0');
    expect(pkg.devDependencies['@types/vscode']).toBe('1.95.0');
  });

  it('pins every development dependency exactly', () => {
    for (const [name, version] of Object.entries(pkg.devDependencies)) {
      expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it('has no publish script', () => {
    expect(Object.keys(pkg.scripts).filter((s) => s.includes('publish'))).toEqual([]);
  });

  it('leaves everything but the manifest, readme, license, changelog and bundle out of the .vsix', () => {
    const lines = readFileSync(new URL('../../.vscodeignore', import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(lines).toEqual([
      '**',
      '!package.json',
      '!README.md',
      '!LICENSE',
      '!CHANGELOG.md',
      '!dist/extension.js',
    ]);
    expect(pkg).not.toHaveProperty('files');
  });

  it('declares no activation event: the command activates it', () => {
    expect(pkg.activationEvents).toBeUndefined();
  });
});

describe('commands', () => {
  const { commands } = pkg.contributes;

  it('contributes Show Version in the category OpenCode', () => {
    expect(commands).toEqual([
      { command: 'opencode.showVersion', title: 'Show Version', category: 'OpenCode' },
    ]);
  });

  it('declares exactly the commands of ids.ts, each once', () => {
    const declared = commands.map((c) => c.command);
    expect(new Set(declared).size).toBe(declared.length);
    expect([...declared].sort()).toEqual(Object.values(COMMANDS).sort());
  });

  it('uses no command ID in src/ outside ids.ts', () => {
    const dir = new URL('../../src/', import.meta.url);
    const files = readdirSync(dir).filter((name) => name.endsWith('.ts') && name !== 'ids.ts');
    expect(files).toContain('extension.ts');
    for (const name of files) {
      expect(readFileSync(new URL(name, dir), 'utf8'), name).not.toMatch(/['"`]opencode\./);
    }
  });
});

describe('CI', () => {
  it('names the smoke job after the minimum VS Code version in engines.vscode', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    );
    expect(workflow).toContain(`label: ${minimumVersion(pkg.engines.vscode)}\n`);
  });
});
