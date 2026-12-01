import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { minimumVersion } from '../../scripts/vscode.mjs';
import { COMMANDS, EXTENSION_ID, SETTINGS } from '../../src/ids';

interface Command {
  command: string;
  title: string;
  category?: string;
}

interface Setting {
  type: string;
  default: unknown;
  scope?: string;
  markdownDescription?: string;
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
  capabilities?: { untrustedWorkspaces?: { supported: string; description: string } };
  contributes: {
    commands: Command[];
    configuration: { title: string; properties: Record<string, Setting> };
  };
}

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as Manifest;
const nls = JSON.parse(
  readFileSync(new URL('../../package.nls.json', import.meta.url), 'utf8'),
) as Record<string, string>;

/** The English text of a `%key%` value of package.json. */
const english = (value: string | undefined) => nls[/^%(.+)%$/.exec(value ?? '')?.[1] ?? ''];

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

  it('leaves everything but the manifest, l10n, user guide, readme, license, changelog and bundle out of the .vsix', () => {
    const lines = readFileSync(new URL('../../.vscodeignore', import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(lines).toEqual([
      '**',
      '!package.json',
      '!package.nls.json',
      '!package.nls.de.json',
      '!l10n/bundle.l10n.json',
      '!l10n/bundle.l10n.de.json',
      '!docs/user-guide.md',
      '!README.md',
      '!LICENSE',
      '!CHANGELOG.md',
      '!dist/extension.js',
    ]);
    expect(pkg).not.toHaveProperty('files');
  });

  it('activates on startup only (SPEC-INST-02): no `*`', () => {
    expect(pkg.activationEvents).toEqual(['onStartupFinished']);
  });

  it('supports untrusted workspaces in limited mode with the SPEC-INST-10 text', () => {
    expect(pkg.capabilities?.untrustedWorkspaces?.supported).toBe('limited');
    expect(english(pkg.capabilities?.untrustedWorkspaces?.description)).toBe(
      'OpenCode runs an agent that can read and change files and run commands. It starts only in trusted workspaces.',
    );
  });
});

describe('commands', () => {
  const { commands } = pkg.contributes;

  it('contributes the commands in the category OpenCode, with localized titles', () => {
    expect(commands.map((c) => [c.command, english(c.title), c.category])).toEqual([
      ['opencode.showVersion', 'Show Version', 'OpenCode'],
      ['opencode.logs.show', 'Show Log', 'OpenCode'],
      ['opencode.logs.showServer', 'Show Server Log', 'OpenCode'],
      ['opencode.instance.retry', 'Retry Starting the Server', 'OpenCode'],
      ['opencode.auth.login', 'Log In to a Model Provider', 'OpenCode'],
    ]);
  });

  it('declares exactly the commands of ids.ts, each once', () => {
    const declared = commands.map((c) => c.command);
    expect(new Set(declared).size).toBe(declared.length);
    expect([...declared].sort()).toEqual(Object.values(COMMANDS).sort());
  });

  it('uses no command or setting ID in src/ outside ids.ts', () => {
    const dir = join(import.meta.dirname, '..', '..', 'src');
    const files = (function list(path: string): string[] {
      return readdirSync(path).flatMap((name) => {
        const full = join(path, name);
        return statSync(full).isDirectory() ? list(full) : name.endsWith('.ts') ? [full] : [];
      });
    })(dir).filter((file) => !file.endsWith('/ids.ts'));
    expect(files.some((file) => file.endsWith('extension.ts'))).toBe(true);
    for (const file of files) {
      // Code only: comments may name IDs. File names (`opencode.db`) are no IDs.
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/['"`]opencode\.(?!(?:db|exe|cmd)['"`])/);
    }
  });
});

describe('settings', () => {
  const { configuration } = pkg.contributes;

  it('declares exactly the settings of ids.ts', () => {
    expect(Object.keys(configuration.properties).sort()).toEqual(Object.values(SETTINGS).sort());
    expect(configuration.title).toBe('OpenCode');
  });

  it('opencode.binaryPath: a machine setting, empty by default, stating where sessions are visible (SPEC-INST-11)', () => {
    const setting = configuration.properties['opencode.binaryPath'];
    expect(setting).toMatchObject({ type: 'string', default: '', scope: 'machine' });
    expect(english(setting?.markdownDescription)).toContain(
      'The extension starts its own OpenCode server per window with its own session database. Sessions created here are not visible in an OpenCode TUI started separately; a TUI sees them only when it connects to this server.',
    );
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
