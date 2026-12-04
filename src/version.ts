// The command Show Version (SPEC-SES-06) and the activation log line: which build of the extension
// runs, with which OpenCode server, in which VS Code. No VS Code API here; `t` is `vscode.l10n.t`.
import type { Translate } from './instance/messages';
import { parseVersion } from './instance/opencodeVersion';

/**
 * The commit of a CI build: `build.commit` of the packaged package.json, which scripts/package.mjs
 * writes when ci.yml passes `--commit`. Undefined for a release or a local build.
 */
export function buildCommit(packageJSON: unknown): string | undefined {
  if (typeof packageJSON !== 'object' || packageJSON === null || !('build' in packageJSON)) {
    return undefined;
  }
  const { build } = packageJSON;
  if (typeof build !== 'object' || build === null || !('commit' in build)) return undefined;
  const { commit } = build;
  return typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit) ? commit : undefined;
}

/** The short SHA that names the build, as in the CI artifact `vsix-<sha7>`. */
export function shortCommit(commit: string): string {
  return commit.slice(0, 7);
}

/**
 * `0.1.0 (build c593eff)`, or `0.1.0` without a build commit; for the log, which is English. The
 * dev build (SPEC-DIST-06) says `dev build`: `0.1.0 (dev build c593eff)`, `0.1.0 (dev build)`.
 */
export function extensionVersionLabel(
  version: string,
  commit: string | undefined,
  dev = false,
): string {
  const kind = dev ? 'dev build' : 'build';
  if (commit === undefined) return dev ? `${version} (dev build)` : version;
  return `${version} (${kind} ${shortCommit(commit)})`;
}

/** What the instance manager knows of the server version. */
export interface ServerVersionSource {
  /** The running instance; `version` is what it reports in `/api/info`. */
  readonly instance: { readonly version: string | undefined } | undefined;
  /** The binary of the last passed version check (`opencode --version`). */
  readonly checkedBinary: { readonly version: string } | undefined;
}

export interface ServerVersion {
  version: string;
  running: boolean;
}

/**
 * The version of the running server, else the one of the last passed version check (the server
 * is then not running), else undefined: no check has passed yet. The `/api/info` text counts only
 * as far as it is a version `X.Y.Z`, so no free text of the server reaches the message.
 */
export function serverVersion(source: ServerVersionSource): ServerVersion | undefined {
  const checked = source.checkedBinary?.version;
  if (source.instance) {
    const reported = source.instance.version;
    const version = (reported === undefined ? undefined : parseVersion(reported)) ?? checked;
    if (version !== undefined) return { version, running: true };
  }
  return checked === undefined ? undefined : { version: checked, running: false };
}

export interface VersionFacts {
  /** `version` of package.json. */
  extension: string;
  /** The full SHA of a CI build (`buildCommit`). */
  commit: string | undefined;
  /** The dev build (SPEC-DIST-06): the message says so. */
  dev?: boolean;
  server: ServerVersion | undefined;
  /** `vscode.version`. */
  vscode: string;
}

/**
 * The text of the information message that Show Version opens, e.g.
 * `OpenCode extension 0.1.0 (build c593eff) · OpenCode server 2.4.3 · VS Code 1.95.0`.
 */
export function versionMessage(facts: VersionFacts, t: Translate): string {
  const extension =
    facts.commit === undefined
      ? facts.dev === true
        ? t('OpenCode extension {0} (dev build)', facts.extension)
        : t('OpenCode extension {0}', facts.extension)
      : facts.dev === true
        ? t('OpenCode extension {0} (dev build {1})', facts.extension, shortCommit(facts.commit))
        : t('OpenCode extension {0} (build {1})', facts.extension, shortCommit(facts.commit));
  const server =
    facts.server === undefined
      ? t('OpenCode server not started')
      : facts.server.running
        ? t('OpenCode server {0}', facts.server.version)
        : t('OpenCode server {0} (not running)', facts.server.version);
  return [extension, server, `VS Code ${facts.vscode}`].join(' · ');
}
