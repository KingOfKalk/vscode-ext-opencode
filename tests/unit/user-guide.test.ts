// SPEC-DIST-03: the user guide in the .vsix states what the code does.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import versions from '../../opencode-versions.json';
import { GUIDE_SECTIONS } from '../../src/ids';
import type { DisplayStatus } from '../../src/store/status';
import { mcpStateLabel } from '../../src/status/rows';
import { statusLabel } from '../../src/ui/sessionRows';
import { format } from './l10n-format';

const guide = readFileSync(new URL('../../docs/user-guide.md', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const nls = JSON.parse(
  readFileSync(new URL('../../package.nls.json', import.meta.url), 'utf8'),
) as Record<string, string>;

/** The anchor GitHub and the Markdown preview make of a heading. */
const anchor = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
const anchors = [...guide.matchAll(/^#{1,6} (.+)$/gm)].map((match) => anchor(match[1] ?? ''));

describe('docs/user-guide.md: the Sessions view (SPEC-SES-01)', () => {
  it('has every section that the extension opens by its anchor (SPEC-INST-01 AC-1, SPEC-CFG-09)', () => {
    for (const section of Object.values(GUIDE_SECTIONS))
      expect(anchors, section).toContain(section);
  });

  it('describes the view, New session and every status in words', () => {
    expect(guide).toMatch(/^## The Sessions view$/m);
    expect(guide).toContain('**New session:**');
    const statuses: DisplayStatus[] = [
      'idle',
      'working',
      'waiting-permission',
      'waiting-answer',
      'waiting-review',
      'done',
      'cancelled',
      'interrupted',
      'error',
    ];
    for (const status of statuses) {
      expect(guide, status).toContain(`| ${statusLabel(status, format)} |`);
    }
  });

  it('has a Troubleshooting entry for every welcome state of the view', () => {
    const states: [key: string, phrase: string][] = [
      ['viewsWelcome.untrusted', 'OpenCode needs a trusted workspace'],
      ['viewsWelcome.notFound', 'OpenCode was not found'],
      ['viewsWelcome.tooOld', 'The installed OpenCode is older than the supported minimum'],
      ['viewsWelcome.unusable', 'OpenCode could not be used'],
      ['viewsWelcome.disconnected', 'OpenCode does not answer'],
      ['viewsWelcome.connecting', 'Connecting to OpenCode'],
      ['viewsWelcome.noProvider', 'No model provider is set up in OpenCode'],
      ['viewsWelcome.empty', 'No sessions yet'],
    ];
    for (const [key, phrase] of states) {
      expect(nls[key], key).toContain(phrase);
      expect(guide, key).toContain(`**${phrase}`);
    }
    expect(guide).toContain('**No folder is open**');
  });

  it('links only to headings that exist', () => {
    for (const [, target] of guide.matchAll(/\]\(#([^)]+)\)/g)) {
      expect(anchors, target).toContain(target);
    }
  });
});

describe('docs/user-guide.md: chat editors (SPEC-CHAT-01, SPEC-INST-09)', () => {
  it('explains opening, several at once, a reload, a deleted session and the localized texts', () => {
    expect(guide).toMatch(/^## Chat editors$/m);
    for (const phrase of [
      '**Open:**',
      'no second tab opens',
      '**Several at once:**',
      'side by side',
      '**After a reload:**',
      'This session was deleted.',
      '**Close**',
      'English or German',
    ]) {
      expect(guide, phrase).toContain(phrase);
    }
    expect(guide).toContain(`**OpenCode: ${nls['command.chat.close.title'] ?? ''}**`);
  });
});

describe('docs/user-guide.md: files, folders and lines as context (SPEC-CHAT-09, SPEC-CHAT-19)', () => {
  it('names the commands, the keys, the +, the badges and the caps', () => {
    for (const key of [
      'command.sendSelection.title',
      'command.sendToOpenCode.title',
      'command.fixWithOpenCode.title',
    ]) {
      expect(guide, key).toContain(`**${nls[key] ?? ''}**`);
    }
    for (const phrase of [
      'Ctrl+Alt+O',
      '**Files and Folders...**',
      '**Open Editors...**',
      '**ignored**',
      '**unsaved**',
      'sends nothing',
      'at most 100 chips',
      'at most 1 MB',
      '10,000 entries',
    ]) {
      expect(guide, phrase).toContain(phrase);
    }
  });
});

describe('docs/user-guide.md: slash commands (SPEC-CHAT-08, #170)', () => {
  it('names the command, the lists, the built-ins and warns before a custom command runs', () => {
    expect(guide).toContain(`**OpenCode: ${nls['command.chat.slashCommands.title'] ?? ''}**`);
    for (const phrase of [
      '**Slash commands:**',
      '**Chat**',
      '**OpenCode**',
      '`/new`',
      '`/compact`',
      '`/models`',
      '`/agents`',
      '`/rename`',
      'without the permission card',
      '**Run** is remembered',
      'is no command are sent as a message',
      '`/undo` reverts to before your last message',
      `**OpenCode: ${nls['command.slashCommands.resetAllowed.title'] ?? ''}**`,
      '**Do Not Run**',
      '**Open File**',
      'a changed file (after a pull, say) asks again',
      'a text with `` !` `` is refused',
      'runs when it is queued, not when OpenCode gets to it',
    ]) {
      expect(guide, phrase).toContain(phrase);
    }
  });
});

describe('docs/user-guide.md: recalling earlier messages (SPEC-CHAT-18)', () => {
  it('explains the keys, the draft, the lines, the exceptions and the announcement', () => {
    for (const phrase of [
      '**Earlier messages:**',
      'ArrowUp',
      'ArrowDown',
      'brings back what you had typed',
      'first line',
      'last line',
      'becomes your draft',
      'input method',
      'Message 2 of 5',
      'Ctrl+Z',
      'recalled once',
    ]) {
      expect(guide, phrase).toContain(phrase);
    }
  });
});

describe('docs/user-guide.md: saved approvals and session grants (SPEC-PERM-09)', () => {
  it('names the command and the link, and explains the groups, the removal and Cancel', () => {
    expect(guide).toContain(`**OpenCode: ${nls['command.approvals.show.title'] ?? ''}**`);
    for (const phrase of [
      '**Manage saved approvals**',
      'Saved for this project',
      'Allowed for this session',
      'trash button',
      'a dialog names how many',
      '**Cancel**',
      'asks again',
    ]) {
      expect(guide, phrase).toContain(phrase);
    }
    expect(guide).not.toContain('cannot list or remove them yet');
  });
});

describe('docs/user-guide.md: review mode "per change" (SPEC-CHG-09, SPEC-CHG-11, SPEC-PERM-06, #360)', () => {
  it('names the three modes, the card, Reject with feedback, the guard, a switch and the saved edit approvals', () => {
    expect(guide).toMatch(/^#### Review mode$/m);
    for (const key of [
      'command.session.showSavedEditApprovals.title',
      'command.session.removeSavedEditApprovals.title',
      'command.session.setReviewMode.title',
    ]) {
      expect(guide, key).toContain(`**OpenCode: ${nls[key] ?? ''}**`);
    }
    for (const phrase of [
      '**Per change:**',
      '**Per task**',
      '**No review:**',
      'Review this change',
      '**Accept anyway**',
      'Feedback for the agent (optional)',
      'The user rejected this change.',
      'This file changed since the agent proposed this edit.',
      'This file cannot be checked for changes of yours.',
      'already waiting when you switch becomes a review card',
      'Saved edit approvals bypass review (n)',
      'Remove n saved edit approvals?',
      'Saved approvals could not be read; edits they allow are not held.',
      '**Edits in review mode "Per change":**',
      'Edits still wait for your review',
      // Review 1: when the warning reads again, a session's own ask rule, and the limits.
      'a change another program makes shows at the next read',
      'is held like **Per change** whatever mode it shows',
      '- **Limits:**',
      'version 0.6 or older',
      // #385: quick switches no longer leave a subagent in another mode.
      'the subagents end in the mode their session ends in',
      '**Remove** says that more may remain',
    ]) {
      expect(guide, phrase).toContain(phrase);
    }
  });
});
describe('docs/user-guide.md', () => {
  it('has the sections the fix actions open', () => {
    // "Open install guide" opens #install, or #set-up-opencode for a version that is too old.
    expect(guide).toMatch(/^## Install$/m);
    expect(guide).toMatch(/^## Set up OpenCode$/m);
    expect(guide).toMatch(/^## Sessions and the TUI$/m);
    expect(guide).toMatch(/^## Troubleshooting$/m);
  });

  it('states the supported versions of opencode-versions.json (NFR-COMP-01)', () => {
    expect(guide).toContain(`| Minimum | ${versions.minimum} |`);
    expect(guide).toContain(`\`${versions.range}\``);
    for (const { version } of versions.tested) expect(guide).toContain(version);
  });

  it('states where sessions are visible (SPEC-INST-11 AC-2)', () => {
    expect(guide).toContain(
      'The extension starts its own OpenCode server per window with its own session database. Sessions created here are not visible in an OpenCode TUI started separately; a TUI sees them only when it connects to this server.',
    );
  });
});

describe('README.md', () => {
  it('states the supported versions and links the guide (NFR-COMP-01)', () => {
    expect(readme).toContain(`OpenCode ${versions.minimum} or newer`);
    expect(readme).toContain(`\`${versions.range}\``);
    expect(readme).toContain('(docs/user-guide.md)');
  });
});

describe('docs/user-guide.md: revert and undo revert (SPEC-CHG-07)', () => {
  it('names the commands, the buttons of the dialogs and when the revert becomes final', () => {
    for (const phrase of [
      `**OpenCode: ${nls['command.session.revert.title'] ?? ''}**`,
      `**OpenCode: ${nls['command.session.undoRevert.title'] ?? ''}**`,
      '**Revert anyway**',
      '**Undo anyway**',
      '**Undo revert**',
      'until you send your next message (or send held messages, or compact the session)',
      'Stop the agent first to revert.',
    ]) {
      expect(guide, phrase).toContain(phrase);
    }
  });
});

describe('docs/user-guide.md: the Status view (SPEC-CFG-08, #428)', () => {
  const section = guide.slice(
    guide.indexOf('## The Status view'),
    guide.indexOf('## Chat editors'),
  );

  it('has the section the view and the empty row open, by its anchor', () => {
    expect(GUIDE_SECTIONS.status).toBe('the-status-view');
    expect(anchors).toContain(GUIDE_SECTIONS.status);
    expect(section.length).toBeGreaterThan(500);
  });

  it('names every state of an MCP server in words, as the view says them, and the action that logs in', () => {
    for (const state of ['connected', 'pending', 'disabled', 'failed', 'needs_auth'] as const) {
      expect(section, state).toContain(`| ${mcpStateLabel(state, format)} |`);
    }
    expect(section).toContain('**Log In to MCP Server**');
    expect(section).toContain('opencode mcp auth --server <url> -- <name>');
    expect(section).toContain('The action is offered only while OpenCode runs');
    expect(section).not.toContain('The extension runs no login');
  });

  it('says what the view never shows, the cut of an error, and when it reads', () => {
    for (const phrase of [
      'What is never shown',
      '**redacted**',
      '**cut at 500 characters**',
      'only while it is expanded',
      'Refresh',
      'and 300 more',
    ]) {
      expect(section, phrase).toContain(phrase);
    }
  });

  it('says the texts of the view and its buttons as the manifest has them', () => {
    expect(nls['command.status.refresh.title']).toBe('Refresh Status');
    expect(section).toContain('**OpenCode: Refresh Status**');
    expect(nls['command.status.guide.title']).toBe('Open User Guide: Status');
    expect(section).toContain(`**${nls['command.status.guide.title']}**`);
  });
});
