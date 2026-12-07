// SPEC-CHAT-02, SPEC-CHG-11 (#216, #229): the input toolbar with every control - `+`, `/`, agent,
// model, approval mode, review mode, session grants, the usage, Send or Queue and Stop - in
// English and German, from 800 px down to 320 px, with the widths on both sides of the two
// breakpoints (720 and 480 px). Nothing is cut or overlaps above the narrow layout: the usage gives
// way first (what does not fit is left out whole), then the approval mode, the review mode and the
// grants give way to their icon, and the agent and the model keep their names; at 480 px and less
// the narrow layout shows icons only.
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
const WIDTHS = [800, 722, 721, 720, 481, 480, 320];
const LANGUAGES = ['en', 'de'] as const;
/** Idle (Send), and the session works with a held message and a Stop under way (Queue, Stop). */
const STATES = ['idle', 'working'] as const;
/** 0 grants (no button) and 12. */
const GRANTS = [0, 12] as const;
/**
 * The letter spacing in px: none, and one that makes the text about 16 % wider, as the fonts of the CI
 * runner (x64) are against those of an arm64 machine (measured: German "Wie konfiguriert" 93 px
 * against 79 px). The layout must not depend on the metrics of one platform.
 */
const SPACINGS = [0, 1] as const;

test.describe('the toolbar with every control fits in every width (#229)', () => {
  for (const language of LANGUAGES) {
    for (const spacing of SPACINGS) {
      for (const width of WIDTHS) {
        for (const state of STATES) {
          for (const grants of GRANTS) {
            test(`${language}, ${String(width)} px, ${state}, ${String(grants)} grants, spacing ${String(spacing)}`, async ({
              page,
            }) => {
              await page.setViewportSize({ width, height: 600 });
              const chat = await openChat(page, DARK_MODERN);
              if (spacing > 0) {
                await page.addStyleTag({
                  content: `* { letter-spacing: ${String(spacing)}px !important; }`,
                });
              }
              const working =
                state === 'idle'
                  ? {}
                  : { ...WORKING, held: true, stopping: true, queue: queued(2) };
              await chat.send(
                init({
                  language,
                  strings: language === 'de' ? deStrings : enStrings,
                  session: toolbarSession({ grants, ...working }),
                  messages: [user('msg_1', 'Hello')],
                  commands: CLIENT_SLASH_COMMANDS,
                }),
              );
              const toolbar = page.locator('[data-oc-id="chat.input-toolbar"]');
              await expect(toolbar).toBeVisible();
              await expect(page.locator('[data-oc-id="chat.review-picker"]')).toBeVisible();
              await expectToolbarFits(page);
              if (state === 'working') await expectStopAtRightEnd(page);

              const problems = await page.evaluate(
                ({ narrow, agentIcon }) => {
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
                  return found;
                },
                {
                  narrow: width <= 480,
                  agentIcon: state === 'working' && grants > 0 && width < 561,
                },
              );
              expect(problems, `the toolbar at ${String(width)} px`).toEqual([]);
              await toolbar.screenshot({
                path: test
                  .info()
                  .outputPath(
                    `toolbar-${language}-${String(width)}-${state}-${String(grants)}-${String(spacing)}.png`,
                  ),
              });
            });
          }
        }
      }
    }
  }
});
