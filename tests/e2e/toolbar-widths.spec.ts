// SPEC-CHAT-02, SPEC-CHG-11 (#216, #229): the input toolbar with every control - `+`, `/`, agent,
// model, approval mode, review mode, session grants, the usage, Send or Queue and Stop - in
// English and German, from 800 px down to 320 px, with the widths on both sides of the two
// breakpoints (720 and 480 px), without and with 1,000 running subagents (the "N agents" pill). Nothing is cut or overlaps above the narrow layout: the usage gives
// way first (what does not fit is left out whole), then the approval mode, the review mode and the
// grants give way to their icon, and the agent and the model keep their names; at 480 px and less
// the narrow layout shows icons only. The pill shows its number at every width, except in the windows where there is no
// room for it (with the grants below 74em, and the three windows named in agents.css): its icon only,
// the bell in place of the icon (issue 301).
//
// Two text variants run: the fonts as they are (spacing 0), and a wide one (spacing 1: 1 px of letter
// spacing). The wide variant stands in for the wider x64 fonts of CI when the machine has the narrow
// arm64 fonts (the spark, local runs on arm64). It runs only there: a measured probe at the start of
// each wide case (`WIDE_FONT_LIMIT`) skips it where the fonts are already wide, because 1 px on top of
// x64 fonts is about 30 % wider than any real font (CI run 47896678590) and the normal cases there test
// the real wide fonts. Both case lists stay; a skipped case shows as skipped in the report.
import { expect, test } from '@playwright/test';
import { chatStrings } from '../../src/chat/strings';
import {
  CLIENT_SLASH_COMMANDS,
  deStrings,
  expectStopAtRightEnd,
  expectToolbarFits,
  init,
  queued,
  toolbarSession,
  user,
  WORKING,
} from './fixtures';
import { openChat } from './harness';
import { DARK_MODERN } from './themes';

const enStrings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

/** Both sides of the breakpoints of the narrow layout (tokens.css), and the ends. */
const WIDTHS = [800, 760, 722, 721, 720, 520, 481, 480, 340, 320];
const LANGUAGES = ['en', 'de'] as const;
/** Idle (Send), and the session works with a held message and a Stop under way (Queue, Stop). */
const STATES = ['idle', 'working'] as const;
/** 0 grants (no button) and 12. */
const GRANTS = [0, 12] as const;
/** No running subagents (no pill), and 1,000 (the pill with "999+" and the bell, issue 301). */
const AGENTS = [0, 1000] as const;
/**
 * The letter spacing in px: none, and one that makes the text about 16 % wider, as the fonts of the CI
 * runner (x64) are against those of an arm64 machine (measured: German "Wie konfiguriert" 93 px
 * against 79 px). The layout must not depend on the metrics of one platform.
 */
const SPACINGS = [0, 1] as const;
/**
 * The width in px of `PROBE_TEXT` in the toolbar font above which the fonts count as wide and the wide
 * variant is skipped. Measured: 88 px on arm64 (the spark); the x64 fonts of CI are about 16 % wider
 * (about 102 px, from 79 px against 93 px in the picker font), so the limit lies between them.
 */
const WIDE_FONT_LIMIT = 96;
const PROBE_TEXT = 'Wie konfiguriert';

test.describe('the toolbar with every control fits in every width (#229)', () => {
  for (const language of LANGUAGES) {
    for (const spacing of SPACINGS) {
      for (const width of WIDTHS) {
        for (const state of STATES) {
          for (const grants of GRANTS) {
            for (const agents of AGENTS) {
              // SPEC-CHAT-02 AC-6
              // SPEC-CHAT-02 AC-7
              test(`${language}, ${String(width)} px, ${state}, ${String(grants)} grants, ${String(agents)} subagents, spacing ${String(spacing)}`, async ({
                page,
              }) => {
                await page.setViewportSize({ width, height: 600 });
                const chat = await openChat(page, DARK_MODERN);
                const working =
                  state === 'idle'
                    ? {}
                    : { ...WORKING, held: true, stopping: true, queue: queued(2) };
                await chat.send(
                  init({
                    language,
                    strings: language === 'de' ? deStrings : enStrings,
                    session: toolbarSession({
                      grants,
                      ...working,
                      // The pill with 1,000 running subagents, one waits (issue 301), beside every other control.
                      ...(agents > 0
                        ? {
                            subagents: agents,
                            runningAgents: { rows: [], more: agents, waiting: 1 },
                          }
                        : {}),
                    }),
                    messages: [user('msg_1', 'Hello')],
                    commands: CLIENT_SLASH_COMMANDS,
                  }),
                );
                const toolbar = page.locator('[data-oc-id="chat.input-toolbar"]');
                await expect(toolbar).toBeVisible();
                if (spacing > 0) {
                  // The probe sits in the toolbar, so it has the toolbar's font; measured before the spacing.
                  const probe = await toolbar.evaluate((tool, text) => {
                    const span = document.createElement('span');
                    span.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap';
                    span.textContent = text;
                    tool.append(span);
                    const probed = span.getBoundingClientRect().width;
                    span.remove();
                    return probed;
                  }, PROBE_TEXT);
                  test.skip(
                    probe > WIDE_FONT_LIMIT,
                    `the fonts here are already wide (probe ${String(Math.round(probe))} px)`,
                  );
                  await page.addStyleTag({
                    content: `* { letter-spacing: ${String(spacing)}px !important; }`,
                  });
                }
                await expect(page.locator('[data-oc-id="chat.review-picker"]')).toBeVisible();
                await expectToolbarFits(page);
                if (state === 'working') await expectStopAtRightEnd(page);

                const problems = await page.evaluate(
                  ({ narrow, agentIcon, pill }) => {
                    const found: string[] = [];
                    const tool = document.querySelector<HTMLElement>(
                      '[data-oc-id="chat.input-toolbar"]',
                    );
                    if (!tool) return ['no toolbar'];
                    const shown = (el: HTMLElement) => el.getBoundingClientRect().width > 0;
                    // Every text of a picker that is drawn is drawn whole, not cut with "…".
                    for (const text of tool.querySelectorAll<HTMLElement>('.oc-picker-text')) {
                      const id = text.dataset.ocId ?? '?';
                      if (shown(text) && text.scrollWidth > text.clientWidth + 1.5) {
                        found.push(
                          `${id} is cut (${String(text.scrollWidth)} > ${String(text.clientWidth)})`,
                        );
                      }
                      if (narrow && shown(text)) found.push(`${id} is shown in the narrow layout`);
                    }
                    // Above the narrow layout the agent and the model keep their names; with Queue, Stop and the
                    // grants button in the last 40 em the agent gives way to its icon.
                    for (const id of ['chat.agent-picker-text', 'chat.model-picker-text']) {
                      const text = tool.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
                      const icon = agentIcon && id === 'chat.agent-picker-text';
                      if (!narrow && !icon && !(text && shown(text)))
                        found.push(`${id} is not shown`);
                    }
                    // The usage is drawn whole or left out: nothing of it is cut, none of it lies
                    // outside its room or reaches Send (the layout of the usage, #229).
                    const usage = tool.querySelector<HTMLElement>('[data-oc-id="chat.usage"]');
                    if (usage && shown(usage)) {
                      const room = usage.parentElement?.getBoundingClientRect();
                      if (usage.scrollWidth > usage.clientWidth + 1.5)
                        found.push(
                          `the usage is cut (${String(usage.scrollWidth)} > ${String(usage.clientWidth)}, room ${String(room?.width)})`,
                        );
                      for (const part of usage.querySelectorAll<HTMLElement>('span')) {
                        const box = part.getBoundingClientRect();
                        if (box.width === 0 || !room || part.dataset.ocId === 'chat.usage-detail')
                          continue;
                        if (box.left < room.left - 0.5 || box.right > room.right + 0.5) {
                          found.push(
                            `${part.dataset.ocId ?? 'a part of the usage'} lies outside its room`,
                          );
                        }
                      }
                    }
                    // The pill (issue 301): its number at every width, and with the session grants below 74em
                    // (all of these widths) its icon only, the bell in place of the icon.
                    const button = tool.querySelector<HTMLElement>(
                      '[data-oc-id="chat.agents-button"]',
                    );
                    const own = (id: string) =>
                      button?.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
                    const drawn = (id: string) => {
                      const found1 = own(id);
                      return found1 !== null && found1 !== undefined && shown(found1);
                    };
                    if (pill === 'none') {
                      if (button) found.push('the pill is there with no subagents');
                    } else if (!button || !shown(button)) {
                      found.push('the pill is not shown');
                    } else {
                      if (!drawn('chat.agents-bell-icon')) found.push('the pill has no bell');
                      if (pill === 'number') {
                        if (!drawn('chat.agents-count')) found.push('the pill has no number');
                        if (!drawn('chat.agents-icon')) found.push('the pill has no icon');
                      } else {
                        if (drawn('chat.agents-count')) found.push('the pill has a number');
                        if (drawn('chat.agents-icon'))
                          found.push('the pill has its icon and the bell');
                      }
                    }
                    return found;
                  },
                  {
                    narrow: width <= 480,
                    // With the grants, Stop (it is there while the session works or subagents run) takes the room
                    // of the agent's text.
                    agentIcon: grants > 0 && (state === 'working' || agents > 0) && width < 561,
                    // The pill: its number at every width. Its icon only (agents.css, measured here) with the grants,
                    // below 23em of the input box (320 px), above 480 px and below 41em (481 to 570 px, where the pickers' texts
                    // are back) and, with Queue, above 720 px and below 57em (721 to 780 px, where its text is back).
                    pill:
                      agents === 0
                        ? 'none'
                        : grants > 0 ||
                            width < 338 ||
                            (width > 480 && width < 572) ||
                            (state === 'working' && width > 720 && width < 780)
                          ? 'icon'
                          : 'number',
                  },
                );
                expect(problems, `the toolbar at ${String(width)} px`).toEqual([]);
                await toolbar.screenshot({
                  path: test
                    .info()
                    .outputPath(
                      `toolbar-${language}-${String(width)}-${state}-${String(grants)}-${String(agents)}-${String(spacing)}.png`,
                    ),
                });
              });
            }
          }
        }
      }
    }
  }
});
