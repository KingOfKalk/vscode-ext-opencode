// SPEC-SES-01: which sessions the Sessions view lists, in which order, and what a row says, in
// English and German (SPEC-PLAT-01), with the status in words for screen readers (SPEC-PLAT-03).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DisplayStatus } from '../../src/store/status';
import { SessionStore } from '../../src/store/store';
import {
  MAX_ROW_TITLE,
  relativeTime,
  sameFolder,
  type SessionRow,
  sessionRows,
  sessionTree,
  shortTime,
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
const DAY = 24 * HOUR;
const ROOT = '/work/api';

interface Raw {
  id: string;
  title?: string;
  directory?: string;
  updated: number;
  created?: number;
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
  time: {
    created: s.created ?? s.updated - HOUR,
    updated: s.updated,
    ...(s.archived ? { archived: 1 } : {}),
  },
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
      description: '· 5 min',
      status: 'idle',
      statusText: 'Idle',
      icon: 'circle-outline',
      accessibleLabel: 'Fix the build, Idle, last activity 5 minutes ago',
    });
    expect(row?.tooltip.split('\n\n')).toEqual([
      '**Fix the build**',
      'Status: Idle',
      // The full words, then the exact date and time (Markdown-escaped parentheses).
      expect.stringMatching(/^Last activity: 5 minutes ago \\\(December \d+, 2026 at .*\\\)$/),
      'Model: acme/big',
      'Agent: build',
      'Folder: /work/api',
    ]);
  });

  it('is in German with the German bundle: title, time, status and tooltip', () => {
    const [row] = rows(source, inGerman, 'de');
    expect(row).toMatchObject({
      label: 'Fix the build',
      description: '· 5 Min.',
      statusText: 'Inaktiv',
      accessibleLabel: 'Fix the build, Inaktiv, letzte Aktivität vor 5 Minuten',
    });
    const lines = row?.tooltip.split('\n\n') ?? [];
    expect(lines).toContain('Status: Inaktiv');
    expect(lines).toContain('Modell: acme/big');
    expect(lines).toContain('Ordner: /work/api');
    // Markdown-escaped, and in the time zone of the machine.
    expect(lines[2]).toMatch(
      /^Letzte Aktivität: vor 5 Minuten \\\(\d+\\\. Dezember 2026 um \d\d:\d\d\\\)$/,
    );
  });

  it('names a session without a title, and leaves out what it does not know', () => {
    const [row] = rows(store([{ id: 'N', updated: NOW }]));
    expect(row).toMatchObject({ label: 'Untitled session', description: '· now' });
    expect(row?.tooltip).not.toContain('Model:');
    expect(row?.tooltip).not.toContain('Agent:');
    expect(rows(store([{ id: 'N', updated: NOW }]), inGerman, 'de')[0]).toMatchObject({
      label: 'Unbenannte Sitzung',
      description: '· jetzt',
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
    // A title is one line without white space at its ends (MAX_ROW_TITLE).
    expect(rows(store([{ id: 'E', title: ' x ', updated: NOW }]))[0]?.label).toBe('x');
  });

  it('marks an unattended session before the time, in its accessible label and in the tooltip (SPEC-PERM-04)', () => {
    const unattended = store([{ id: 'U', updated: NOW }]);
    unattended.setFlag('U', 'unattended', true);
    expect(rows(unattended)[0]?.tooltip).toContain('Runs unattended');
    expect(rows(unattended, inGerman, 'de')[0]?.tooltip).toContain('Läuft unbeaufsichtigt');
    expect(rows(unattended)[0]).toMatchObject({
      description: '· Unattended · now',
      accessibleLabel: 'Untitled session, Idle, runs unattended, last activity now',
    });
    expect(rows(unattended, inGerman, 'de')[0]?.description).toBe('· Unbeaufsichtigt · jetzt');
    // With a time of its own: "Title · Unattended · 4 days".
    const old = store([{ id: 'O', updated: NOW - 4 * DAY }]);
    old.setFlag('O', 'unattended', true);
    expect(rows(old)[0]?.description).toBe('· Unattended · 4 days');
    expect(rows(old)[0]?.accessibleLabel).toBe(
      'Untitled session, Idle, runs unattended, last activity 4 days ago',
    );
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
    expect(relativeTime(NOW - 5 * MINUTE, NOW, 'not a locale!')).toBe('5 minutes ago');
    expect(shortTime(NOW - 5 * MINUTE, NOW, 'not a locale!')).toBe('5 min');
  });
});

describe('the row time as "name · 4 days" (SPEC-SES-01, #285)', () => {
  it('has 0, 1 and 500 sessions: a description with the dot and the time each', () => {
    expect(rows(store([]))).toEqual([]);
    const one = rows(store([{ id: 'one', title: 'Only', updated: NOW - 4 * DAY }]));
    expect(one.map((row) => [row.label, row.description])).toEqual([['Only', '· 4 days']]);
    const many = rows(
      store(
        Array.from({ length: 500 }, (_, i) => ({
          id: `s${String(i).padStart(3, '0')}`,
          title: `Session ${i}`,
          updated: NOW - i * HOUR,
        })),
      ),
    );
    expect(many).toHaveLength(500);
    for (const row of many) {
      expect(row.description).toMatch(/^· (now|\d+ (min|hr|days?|wks?))$/);
    }
    // The newest first: "now", 1 hr, 2 hr, ...; the oldest, 499 hours (20 days), is 2 wks.
    expect(many[0]?.description).toBe('· now');
    expect(many[1]?.description).toBe('· 1 hr');
    expect(many[499]?.description).toBe('· 2 wks');
  });

  it('cuts a very long name to one line of MAX_ROW_TITLE characters, label and accessible label alike; the time stays in the description', () => {
    const title = 'a very long running session '.repeat(300);
    const [row] = rows(store([{ id: 'L', title, updated: NOW - 4 * DAY }]));
    const cut = `${title.slice(0, MAX_ROW_TITLE - 1)}…`;
    expect(row?.label).toBe(cut);
    expect(row?.label).toHaveLength(MAX_ROW_TITLE);
    expect(row?.description).toBe('· 4 days');
    expect(row?.accessibleLabel).toBe(`${cut}, Idle, last activity 4 days ago`);
    // A short title with a line break and runs of spaces is one line.
    const [short] = rows(store([{ id: 'S', title: 'two\n  lines', updated: NOW }]));
    expect(short?.label).toBe('two lines');
  });
});

describe('relative time', () => {
  const short = (ago: number, language = 'en') => shortTime(NOW - ago, NOW, language);
  const long = (ago: number, language = 'en') => relativeTime(NOW - ago, NOW, language);

  /** Every step and its boundaries: name, age, English, German. */
  const STEPS: [string, number, string, string][] = [
    ['0 s', 0, 'now', 'jetzt'],
    ['59 s', 59_000, 'now', 'jetzt'],
    ['1 min', MINUTE, '1 min', '1 Min.'],
    ['59 min', 59 * MINUTE, '59 min', '59 Min.'],
    ['1 hr', HOUR, '1 hr', '1 Std.'],
    ['16 hrs', 16 * HOUR, '16 hr', '16 Std.'],
    ['23 hrs', 23 * HOUR, '23 hr', '23 Std.'],
    ['1 day', DAY, '1 day', '1 Tg.'],
    ['4 days', 4 * DAY, '4 days', '4 Tg.'],
    ['6 days', 6 * DAY, '6 days', '6 Tg.'],
    ['1 wk', 7 * DAY, '1 wk', '1 Wo.'],
    ['2 wks', 14 * DAY, '2 wks', '2 Wo.'],
    ['4 wks', 28 * DAY, '4 wks', '4 Wo.'],
    ['29 days', 29 * DAY, '4 wks', '4 Wo.'],
    ['1 mo', 30 * DAY, '1 mth', '1 Mon.'],
    ['3 mos', 100 * DAY, '3 mths', '3 Mon.'],
    ['11 mos', 340 * DAY, '11 mths', '11 Mon.'],
    ['364 days', 364 * DAY, '11 mths', '11 Mon.'],
    ['1 yr', 365 * DAY, '1 yr', '1 J'],
    ['10 yrs', 3650 * DAY, '10 yrs', '10 J'],
  ];

  it.each(STEPS)('%s: short form, in English and German', (_name, ago, english, german) => {
    expect(short(ago)).toBe(english);
    expect(short(ago, 'de')).toBe(german);
  });

  it('has no "ago" and no leading or trailing space in the short form', () => {
    for (const [, ago] of STEPS) {
      for (const language of ['en', 'de', 'fr']) {
        expect(short(ago, language), language).not.toMatch(/ago|vor |^\s|\s$/);
      }
    }
  });

  it('keeps the full words with "ago" for the tooltip and the accessible label', () => {
    expect([long(0), long(59_000), long(MINUTE), long(59 * MINUTE), long(HOUR)]).toEqual([
      'now',
      'now',
      '1 minute ago',
      '59 minutes ago',
      '1 hour ago',
    ]);
    expect([long(23 * HOUR), long(DAY), long(4 * DAY), long(6 * DAY)]).toEqual([
      '23 hours ago',
      'yesterday',
      '4 days ago',
      '6 days ago',
    ]);
    expect([7, 14, 30, 100, 365].map((days) => long(days * DAY))).toEqual([
      'last week',
      '2 weeks ago',
      'last month',
      '3 months ago',
      'last year',
    ]);
    expect(long(4 * DAY, 'de')).toBe('vor 4 Tagen');
    expect(long(2 * HOUR, 'de-AT')).toBe('vor 2 Stunden');
  });

  it('is localized', () => {
    expect([short(0, 'de'), short(5 * MINUTE, 'de'), short(2 * HOUR, 'de-AT')]).toEqual([
      'jetzt',
      '5 Min.',
      '2 Std.',
    ]);
  });

  it('treats a time in the future (clock skew) as now', () => {
    expect(shortTime(NOW + HOUR, NOW, 'en')).toBe('now');
    expect(shortTime(NOW + 400 * DAY, NOW, 'de')).toBe('jetzt');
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

describe('subagent rows below a main session (SPEC-SES-01, SPEC-SUB-01)', () => {
  const tree = (source: SessionStore, t: typeof format = format, language = 'en', root = ROOT) =>
    sessionTree(source, { root, now: NOW, language, t });
  const ids = (list: readonly SessionRow[]) => list.map((row) => row.id);
  const kids = (parentID: string, count: number): Raw[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `k${String(i).padStart(3, '0')}`,
      parentID,
      agent: 'explore',
      updated: NOW - MINUTE,
      created: NOW - HOUR + i * 1000,
    }));

  it('0 children: the row has none and is not collapsible', () => {
    const source = tree(store([{ id: 'main', updated: NOW }]));
    expect(source.roots.map((row) => [row.id, row.kind, row.childCount])).toEqual([
      ['main', 'root', 0],
    ]);
    expect(source.children('main')).toEqual([]);
    expect(source.children('unknown')).toEqual([]);
    expect(source.waitingChildren).toEqual([]);
  });

  it('1 child: a child row below its parent, listed under it and not at the top', () => {
    const built = tree(store([{ id: 'main', updated: NOW }, ...kids('main', 1)]));
    expect(ids(built.roots)).toEqual(['main']);
    expect(built.roots[0]?.childCount).toBe(1);
    const [child] = built.children('main');
    expect(child).toMatchObject({ id: 'k000', kind: 'child', parentID: 'main', childCount: 0 });
    expect(built.parent('k000')?.id).toBe('main');
    expect(built.parent('main')).toBeUndefined();
    expect(built.row('k000')).toBe(child);
  });

  it('5 and 50 children: sorted by start time, then by ID, whatever their activity', () => {
    for (const count of [5, 50]) {
      const list = kids('main', count);
      const shuffled = [...list].reverse();
      // The last one to start is the most recently active: the order is still by start.
      const last = shuffled[0];
      if (last) last.updated = NOW;
      const built = tree(store([{ id: 'main', updated: NOW }, ...shuffled]));
      expect(ids(built.children('main'))).toEqual(list.map((child) => child.id));
      expect(built.roots[0]?.childCount).toBe(count);
    }
    // The same start time: by ID.
    const same = tree(
      store([
        { id: 'main', updated: NOW },
        { id: 'b', parentID: 'main', updated: NOW, created: 5 },
        { id: 'a', parentID: 'main', updated: NOW, created: 5 },
      ]),
    );
    expect(ids(same.children('main'))).toEqual(['a', 'b']);
  });

  it('depth 1, 2 and 10: every level is below its parent, up to the main session', () => {
    for (const depth of [1, 2, 10]) {
      const chain: Raw[] = [{ id: 's0', updated: NOW }];
      for (let level = 1; level <= depth; level += 1) {
        chain.push({ id: `s${level}`, parentID: `s${level - 1}`, updated: NOW, agent: 'explore' });
      }
      const built = tree(store(chain));
      expect(ids(built.roots)).toEqual(['s0']);
      for (let level = 1; level <= depth; level += 1) {
        expect(ids(built.children(`s${level - 1}`))).toEqual([`s${level}`]);
        expect(built.parent(`s${level}`)?.id).toBe(`s${level - 1}`);
        expect(built.row(`s${level}`)?.kind).toBe('child');
      }
      expect(built.children(`s${depth}`)).toEqual([]);
    }
  });

  it('labels a child with its title, else with "Subagent <agent>", else with "Subagent"', () => {
    const built = tree(
      store([
        { id: 'main', updated: NOW },
        {
          id: 'a',
          parentID: 'main',
          title: 'Find the bug',
          agent: 'explore',
          updated: NOW,
          created: 1,
        },
        { id: 'b', parentID: 'main', agent: 'general', updated: NOW, created: 2 },
        { id: 'c', parentID: 'main', title: '   ', agent: 'general', updated: NOW, created: 3 },
        { id: 'd', parentID: 'main', updated: NOW, created: 4 },
        {
          id: 'e',
          parentID: 'main',
          title: 'one\ntwo\t three',
          agent: ' ',
          updated: NOW,
          created: 5,
        },
      ]),
    );
    expect(built.children('main').map((row) => row.label)).toEqual([
      'Find the bug',
      'Subagent general',
      'Subagent general',
      'Subagent',
      'one two three',
    ]);
    // A main session without a title stays "Untitled session".
    expect(tree(store([{ id: 'x', updated: NOW }])).roots[0]?.label).toBe('Untitled session');
    const german = tree(
      store([
        { id: 'main', updated: NOW },
        { id: 'b', parentID: 'main', agent: 'general', updated: NOW },
        { id: 'd', parentID: 'main', updated: NOW, created: 1 },
      ]),
      inGerman,
      'de',
    );
    expect(german.children('main').map((row) => row.label)).toEqual([
      'Subagent',
      'Subagent general',
    ]);
  });

  it('describes a child as "· <agent> · <time>", like the Quick Pick, and a child without an agent as "· <time>"', () => {
    const built = tree(
      store([
        { id: 'main', updated: NOW },
        { id: 'a', parentID: 'main', agent: 'explore', updated: NOW - 5 * MINUTE, created: 1 },
        { id: 'b', parentID: 'main', updated: NOW - 3 * HOUR, created: 2 },
      ]),
    );
    expect(built.children('main').map((row) => row.description)).toEqual([
      '· explore · 5 min',
      '· 3 hr',
    ]);
    const [german] = tree(
      store([
        { id: 'main', updated: NOW },
        { id: 'a', parentID: 'main', agent: 'explore', updated: NOW - 4 * DAY },
      ]),
      inGerman,
      'de',
    ).children('main');
    expect(german?.description).toBe('· explore · 4 Tg.');
  });

  it('gives a child the icon and the words of its own status', () => {
    const source = store(
      [
        { id: 'main', updated: NOW },
        { id: 'w', parentID: 'main', agent: 'explore', updated: NOW, created: 1 },
        { id: 'i', parentID: 'main', agent: 'explore', updated: NOW, created: 2 },
      ],
      ['w'],
    );
    const built = tree(source);
    const [working, idle] = built.children('main');
    expect(working).toMatchObject({
      status: 'working',
      icon: 'sync~spin',
      color: 'charts.blue',
      statusText: 'Working',
    });
    expect(idle).toMatchObject({ status: 'idle', icon: 'circle-outline' });
    // The main session's own status is not the children's.
    expect(built.roots[0]?.status).toBe('idle');
  });

  it('lists the children that wait for the user, at any depth', () => {
    const source = store([
      { id: 'main', updated: NOW },
      { id: 'c', parentID: 'main', agent: 'explore', updated: NOW, created: 1 },
      { id: 'g', parentID: 'c', agent: 'explore', updated: NOW },
      { id: 'quiet', parentID: 'main', agent: 'explore', updated: NOW, created: 2 },
    ]);
    source.applyEvent({
      type: 'permission.asked',
      data: { id: 'per_1', sessionID: 'g', action: 'read', resources: ['.env'] },
      raw: {},
    });
    const built = tree(source);
    expect(ids(built.waitingChildren)).toEqual(['g']);
    expect(built.row('g')).toMatchObject({ status: 'waiting-permission', icon: 'shield' });
  });

  it('marks an unattended child before the time and in its accessible label', () => {
    const source = store([
      { id: 'main', updated: NOW },
      { id: 'u', parentID: 'main', title: 'Scan', agent: 'explore', updated: NOW - 5 * MINUTE },
    ]);
    source.setFlag('u', 'unattended', true);
    expect(tree(source).row('u')).toMatchObject({
      description: '· explore · Unattended · 5 min',
      accessibleLabel: 'Scan, Idle, runs unattended, last activity 5 minutes ago',
    });
    expect(tree(source).row('u')?.tooltip).toContain('Runs unattended');
    expect(tree(source, inGerman, 'de').row('u')?.description).toBe(
      '· explore · Unbeaufsichtigt · 5 Min.',
    );
  });

  it('a 10,000-character title is cut to one short line; the Markdown stays escaped', () => {
    const long = `${'x'.repeat(5000)}\n_[bold](https://example.test)_${'y'.repeat(5000)}`;
    const built = tree(
      store([
        { id: 'main', updated: NOW },
        { id: 'a', parentID: 'main', title: long, agent: 'a'.repeat(10_000), updated: NOW },
      ]),
    );
    const row = built.row('a');
    expect(row?.label).toHaveLength(200);
    expect(row?.label.endsWith('…')).toBe(true);
    expect(row?.label).not.toContain('\n');
    expect(row?.description.length).toBeLessThan(220);
    expect(row?.accessibleLabel.length).toBeLessThan(500);
    expect(row?.tooltip.length).toBeLessThan(1200);
    // A title that links is escaped, not drawn as a link.
    const linked = tree(
      store([
        { id: 'main', updated: NOW },
        { id: 'a', parentID: 'main', title: '[x](https://e.test)', updated: NOW },
      ]),
    ).row('a');
    expect(linked?.tooltip).toContain('\\[x\\]');
  });

  it('a child whose parent the store does not know is a main session row (an orphan)', () => {
    const built = tree(
      store([
        { id: 'main', updated: NOW },
        { id: 'orphan', parentID: 'gone', title: 'Lost', agent: 'explore', updated: NOW - MINUTE },
        { id: 'under', parentID: 'orphan', agent: 'explore', updated: NOW },
      ]),
    );
    expect(ids(built.roots)).toEqual(['main', 'orphan']);
    expect(built.row('orphan')).toMatchObject({ kind: 'root', parentID: undefined, childCount: 1 });
    expect(ids(built.children('orphan'))).toEqual(['under']);
    expect(built.parent('orphan')).toBeUndefined();
    // `sessionRows` is the top level.
    expect(
      sessionRows(
        store([
          { id: 'main', updated: NOW },
          { id: 'orphan', parentID: 'gone', updated: NOW },
        ]),
        { root: ROOT, now: NOW, language: 'en', t: format },
      ).map((row) => row.id),
    ).toEqual(['main', 'orphan']);
  });

  it('lists a tree by its main session: its folder and its archive flag decide, and an orphan is its own tree', () => {
    const source = store([
      { id: 'mine', updated: NOW },
      { id: 'mine-child', parentID: 'mine', directory: '/work/web', updated: NOW },
      { id: 'old', updated: NOW, archived: true },
      { id: 'old-child', parentID: 'old', updated: NOW },
      { id: 'web', directory: '/work/web', updated: NOW },
      { id: 'web-child', parentID: 'web', updated: NOW },
      { id: 'orphan-web', parentID: 'gone', directory: '/work/web', updated: NOW },
    ]);
    const built = tree(source);
    expect(ids(built.roots)).toEqual(['mine']);
    expect(ids(built.children('mine'))).toEqual(['mine-child']);
    expect(built.row('old-child')).toBeUndefined();
    expect(built.row('web-child')).toBeUndefined();
    const web = tree(source, format, 'en', '/work/web');
    expect(ids(web.roots).sort()).toEqual(['orphan-web', 'web']);
    expect(ids(web.children('web'))).toEqual(['web-child']);
  });

  it('survives a session that is its own parent and a cycle: one row is the root', () => {
    const own = tree(store([{ id: 'me', parentID: 'me', updated: NOW }]));
    expect(ids(own.roots)).toEqual(['me']);
    const cycle = tree(
      store([
        { id: 'a', parentID: 'b', updated: NOW },
        { id: 'b', parentID: 'a', updated: NOW },
      ]),
    );
    expect(cycle.roots).toHaveLength(1);
    const [top] = cycle.roots;
    expect(cycle.children(top?.id ?? '')).toHaveLength(1);
  });

  it('the children never show in the main session rows, the order of the main sessions is by their own status', () => {
    const source = store(
      [
        { id: 'busy-child-parent', updated: NOW - 2 * HOUR },
        { id: 'child', parentID: 'busy-child-parent', agent: 'explore', updated: NOW },
        { id: 'recent', updated: NOW - MINUTE },
      ],
      ['child'],
    );
    expect(ids(rows(source))).toEqual(['recent', 'busy-child-parent']);
  });
});
