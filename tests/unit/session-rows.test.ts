// SPEC-SES-01: which sessions the Sessions view lists, in which order, and what a row says, in
// English and German (SPEC-PLAT-01), with the status in words for screen readers (SPEC-PLAT-03).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DisplayStatus } from '../../src/store/status';
import { SessionStore } from '../../src/store/store';
import {
  relativeTime,
  sameFolder,
  type SessionRow,
  sessionRows,
  statusIcon,
  statusLabel,
} from '../../src/ui/sessionRows';
import { format } from './l10n-format';

const german = JSON.parse(
  readFileSync(new URL('../../l10n/bundle.l10n.de.json', import.meta.url), 'utf8'),
) as Record<string, string>;
const inGerman: typeof format = (message, ...args) => format(german[message] ?? message, ...args);

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ROOT = '/work/api';

interface Raw {
  id: string;
  title?: string;
  directory?: string;
  updated: number;
  parentID?: string;
  archived?: boolean;
  model?: { id: string; providerID: string };
  agent?: string;
}

const raw = (s: Raw) => ({
  id: s.id,
  ...(s.title === undefined ? {} : { title: s.title }),
  ...(s.parentID === undefined ? {} : { parentID: s.parentID }),
  ...(s.model === undefined ? {} : { model: s.model }),
  ...(s.agent === undefined ? {} : { agent: s.agent }),
  location: { directory: s.directory ?? ROOT },
  time: { created: s.updated - HOUR, updated: s.updated, ...(s.archived ? { archived: 1 } : {}) },
});

/** A real store, filled the way a resync does: `running` are the executing sessions. */
function store(sessions: Raw[], running: string[] = []): SessionStore {
  const filled = new SessionStore({ debug: () => undefined, warn: () => undefined });
  filled.applySnapshot({
    sessions: sessions.map(raw),
    active: Object.fromEntries(running.map((id) => [id, { type: 'running' }])),
    permissions: [],
    forms: [],
    messages: new Map(),
    inbox: new Map(),
  });
  return filled;
}

const rows = (source: SessionStore, t: typeof format = format, language = 'en', root = ROOT) =>
  sessionRows(source, { root, now: NOW, language, t });

describe('order (SPEC-SES-01 AC-1)', () => {
  it('lists the working session first, then the others by last activity', () => {
    const source = store(
      [
        { id: 'A', title: 'A', updated: NOW - HOUR },
        { id: 'B', title: 'B', updated: NOW - 2 * HOUR },
        { id: 'C', title: 'C', updated: NOW - 5 * MINUTE },
      ],
      ['B'],
    );
    expect(rows(source).map((row) => row.id)).toEqual(['B', 'C', 'A']);
  });

  it('puts waiting sessions with the working ones, and sorts that group by last activity too', () => {
    const source = store(
      [
        { id: 'idle-new', updated: NOW - MINUTE },
        { id: 'working-old', updated: NOW - 3 * HOUR },
        { id: 'waiting', updated: NOW - 2 * HOUR },
        { id: 'working-new', updated: NOW - 10 * MINUTE },
      ],
      ['working-old', 'working-new'],
    );
    source.applyEvent({
      type: 'permission.asked',
      data: { id: 'per_1', sessionID: 'waiting', action: 'read', resources: ['.env'] },
      raw: {},
    });
    expect(rows(source).map((row) => [row.id, row.status])).toEqual([
      ['working-new', 'working'],
      ['waiting', 'waiting-permission'],
      ['working-old', 'working'],
      ['idle-new', 'idle'],
    ]);
  });

  it('keeps the order of equal times stable (by ID)', () => {
    const source = store([
      { id: 'b', updated: NOW },
      { id: 'a', updated: NOW },
    ]);
    expect(rows(source).map((row) => row.id)).toEqual(['a', 'b']);
  });
});

describe('which sessions (SPEC-SES-01, SPEC-INST-12)', () => {
  it('lists root sessions of the session root folder only, not child or archived ones', () => {
    const source = store([
      { id: 'mine', updated: NOW },
      { id: 'child', parentID: 'mine', updated: NOW },
      { id: 'archived', updated: NOW, archived: true },
      { id: 'elsewhere', directory: '/work/web', updated: NOW },
    ]);
    expect(rows(source).map((row) => row.id)).toEqual(['mine']);
    expect(rows(source, format, 'en', '/work/web').map((row) => row.id)).toEqual(['elsewhere']);
  });

  it('compares folders without trailing separators, and drive letters without case', () => {
    expect(sameFolder('/work/api/', '/work/api')).toBe(true);
    expect(sameFolder('/work/api', '/work/web')).toBe(false);
    expect(sameFolder('C:\\Work\\api', 'c:/work/api')).toBe(true);
    // Case counts on other systems.
    expect(sameFolder('/work/API', '/work/api')).toBe(false);
  });

  it('lists a record without a folder: the database is the workspace’s own', () => {
    const source = new SessionStore({ debug: () => undefined, warn: () => undefined });
    source.applySnapshot({
      sessions: [{ id: 'bare', time: { created: 1, updated: 2 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    expect(rows(source).map((row) => row.id)).toEqual(['bare']);
  });
});

describe('a row (SPEC-SES-01 AC-2)', () => {
  const source = store(
    [
      {
        id: 'S',
        title: 'Fix the build',
        updated: NOW - 5 * MINUTE,
        model: { id: 'big', providerID: 'acme' },
        agent: 'build',
      },
    ],
    [],
  );

  it('has the title, the relative time, the status in words and a tooltip, in English', () => {
    const [row] = rows(source);
    expect(row).toMatchObject({
      id: 'S',
      label: 'Fix the build',
      description: '5 min. ago',
      status: 'idle',
      statusText: 'Idle',
      icon: 'circle-outline',
      accessibleLabel: 'Fix the build, Idle, last activity 5 min. ago',
    });
    expect(row?.tooltip.split('\n\n')).toEqual([
      '**Fix the build**',
      'Status: Idle',
      expect.stringMatching(/^Last activity: .*2026.*\d/),
      'Model: acme/big',
      'Agent: build',
      'Folder: /work/api',
    ]);
  });

  it('is in German with the German bundle: title, time, status and tooltip', () => {
    const [row] = rows(source, inGerman, 'de');
    expect(row).toMatchObject({
      label: 'Fix the build',
      description: 'vor 5 Min.',
      statusText: 'Inaktiv',
      accessibleLabel: 'Fix the build, Inaktiv, letzte Aktivität vor 5 Min.',
    });
    const lines = row?.tooltip.split('\n\n') ?? [];
    expect(lines).toContain('Status: Inaktiv');
    expect(lines).toContain('Modell: acme/big');
    expect(lines).toContain('Ordner: /work/api');
    // Markdown-escaped, and in the time zone of the machine.
    expect(lines[2]).toMatch(/^Letzte Aktivität: \d\d\\\.\d\d\\\.2026, \d\d:\d\d$/);
  });

  it('names a session without a title, and leaves out what it does not know', () => {
    const [row] = rows(store([{ id: 'N', updated: NOW }]));
    expect(row).toMatchObject({ label: 'Untitled session', description: 'now' });
    expect(row?.tooltip).not.toContain('Model:');
    expect(row?.tooltip).not.toContain('Agent:');
    expect(rows(store([{ id: 'N', updated: NOW }]), inGerman, 'de')[0]).toMatchObject({
      label: 'Unbenannte Sitzung',
      description: 'jetzt',
    });
  });
  it('names a session whose title is empty or blank like one without a title', () => {
    for (const title of ['', '   ']) {
      const [row] = rows(store([{ id: 'E', title, updated: NOW }]));
      expect(row, JSON.stringify(title)).toMatchObject({
        label: 'Untitled session',
        accessibleLabel: 'Untitled session, Idle, last activity now',
      });
      expect(row?.tooltip.startsWith('**Untitled session**')).toBe(true);
    }
    expect(rows(store([{ id: 'E', title: ' x ', updated: NOW }]))[0]?.label).toBe(' x ');
  });

  it('marks an unattended session before the time, in its accessible label and in the tooltip (SPEC-PERM-04)', () => {
    const unattended = store([{ id: 'U', updated: NOW }]);
    unattended.setFlag('U', 'unattended', true);
    expect(rows(unattended)[0]?.tooltip).toContain('Runs unattended');
    expect(rows(unattended, inGerman, 'de')[0]?.tooltip).toContain('Läuft unbeaufsichtigt');
    expect(rows(unattended)[0]).toMatchObject({
      description: 'Unattended · now',
      accessibleLabel: 'Untitled session, Idle, runs unattended, last activity now',
    });
    expect(rows(unattended, inGerman, 'de')[0]?.description).toMatch(/^Unbeaufsichtigt · /);
  });

  it('does not let a title or a path become Markdown', () => {
    const [row] = rows(
      store([{ id: 'E', title: '[x](command:evil) *b*', directory: ROOT, updated: NOW }]),
    );
    expect(row?.label).toBe('[x](command:evil) *b*');
    expect(row?.tooltip).toContain('**\\[x\\]\\(command:evil\\) \\*b\\***');
    expect(row?.tooltip).not.toContain('[x](command:evil)');
  });

  it('falls back to English for a language Intl does not know', () => {
    expect(relativeTime(NOW - 5 * MINUTE, NOW, 'not a locale!')).toBe('5 min. ago');
  });
});

describe('relative time', () => {
  const at = (ago: number, language = 'en') => relativeTime(NOW - ago, NOW, language);

  it('says now, minutes, hours and days, then a date', () => {
    expect([at(0), at(59_000), at(MINUTE), at(59 * MINUTE), at(HOUR), at(23 * HOUR)]).toEqual([
      'now',
      'now',
      '1 min. ago',
      '59 min. ago',
      '1 hr. ago',
      '23 hr. ago',
    ]);
    expect([at(24 * HOUR), at(3 * 24 * HOUR)]).toEqual(['yesterday', '3 days ago']);
    expect(at(8 * 24 * HOUR)).toMatch(/^Nov 2[345], 2026$/);
  });

  it('is localized', () => {
    expect([at(0, 'de'), at(5 * MINUTE, 'de'), at(2 * HOUR, 'de-AT'), at(24 * HOUR, 'de')]).toEqual(
      ['jetzt', 'vor 5 Min.', 'vor 2 Std.', 'gestern'],
    );
  });

  it('treats a time in the future (clock skew) as now', () => {
    expect(relativeTime(NOW + HOUR, NOW, 'en')).toBe('now');
  });
});

describe('status icons and words (SPEC-SES-01, SPEC-PLAT-03)', () => {
  const ALL: [DisplayStatus, string, string, string][] = [
    ['idle', 'circle-outline', 'Idle', 'Inaktiv'],
    ['working', 'sync~spin', 'Working', 'Arbeitet'],
    ['waiting-permission', 'shield', 'Waiting for permission', 'Wartet auf Berechtigung'],
    ['waiting-answer', 'question', 'Waiting for an answer', 'Wartet auf eine Antwort'],
    ['waiting-review', 'diff', 'Waiting for review', 'Wartet auf Prüfung'],
    ['done', 'check', 'Done', 'Fertig'],
    ['cancelled', 'circle-slash', 'Cancelled', 'Abgebrochen'],
    ['interrupted', 'debug-disconnect', 'Interrupted', 'Unterbrochen'],
    ['error', 'error', 'Error', 'Fehler'],
  ];

  it.each(ALL)('%s has the codicon %s and the words %s / %s', (status, icon, english, de) => {
    expect(statusIcon(status).icon).toBe(icon);
    expect(statusLabel(status, format)).toBe(english);
    expect(statusLabel(status, inGerman)).toBe(de);
  });

  it('gives every status its own icon, and a colour to all but the quiet ones', () => {
    const icons = ALL.map(([status]) => statusIcon(status).icon);
    expect(new Set(icons).size).toBe(ALL.length);
    expect(statusIcon('working').color).toBeDefined();
    expect(statusIcon('error').color).toBeDefined();
    expect(statusIcon('idle').color).toBeUndefined();
  });

  it('shows done, error and cancelled sessions with the status of their last turn', () => {
    const source = store([
      { id: 'ok', updated: NOW },
      { id: 'bad', updated: NOW - MINUTE },
      { id: 'stopped', updated: NOW - 2 * MINUTE },
    ]);
    for (const [id, type] of [
      ['ok', 'session.execution.succeeded'],
      ['bad', 'session.execution.failed'],
      ['stopped', 'session.execution.interrupted'],
    ] as const) {
      source.applyEvent({ type, data: { sessionID: id }, raw: {} });
    }
    const byId = new Map(rows(source).map((row: SessionRow) => [row.id, row.status]));
    expect(byId).toEqual(
      new Map([
        ['ok', 'done'],
        ['bad', 'error'],
        ['stopped', 'cancelled'],
      ]),
    );
  });

  it('SPEC-INST-07: an interrupted session says why in its tooltip, in English and German', () => {
    const source = store([
      { id: 'cut', updated: NOW },
      { id: 'ok', updated: NOW - MINUTE },
    ]);
    source.setFlag('cut', 'interrupted', true);
    const [cut, ok] = rows(source);
    expect(cut?.status).toBe('interrupted');
    // Escaped Markdown: the full stop comes with a backslash.
    expect(cut?.tooltip).toContain('Interrupted when OpenCode stopped');
    expect(ok?.tooltip).not.toContain('Interrupted when');
    const [german] = rows(source, inGerman, 'de');
    expect(german?.tooltip).toContain('Unterbrochen, als OpenCode beendet wurde');
  });
});
