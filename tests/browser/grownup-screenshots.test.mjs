// Screenshots of the grown-up controls, iPad landscape at scale 2 (49-55) and the TV at 1920x1080
// (tv-29 to tv-35): Stop in the top bar (with focus on the TV, held on the iPad), the Stop dialog,
// the "For grown-ups" card, a round with the grown-up hint, the "Marked: with help" confirmation, and
// two of the celebrations. Each also checks the layout: everything inside the screen, nothing overlapping.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { setup, newPage, url, open, seed, answerRound, waitChoices, GROUP1 } from './helpers.mjs';

const OUT = new URL('../../screenshots/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
let env;
before(async () => { env = await setup(); });
after(async () => { await env.close(); });

const TODAY = '2026-11-10';
const IPAD = { scale: 2, card: true };
const TV = { viewport: { width: 1920, height: 1080 }, touch: false, card: true };
const shot = async (page, name) => { await page.waitForTimeout(350); await page.screenshot({ path: `${OUT}${name}.png` }); };

/** The element's box lies inside the viewport. */
async function inside(page, sel, what = sel) {
  const b = await page.locator(sel).first().boundingBox();
  const vp = page.viewportSize();
  assert.ok(b, `${what} is shown`);
  assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= vp.width + 0.5 && b.y + b.height <= vp.height + 0.5, `${what} inside the screen: ${JSON.stringify(b)}`);
  return b;
}
const overlap = (a, b) => !(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);

for (const [name, ctx] of [['iPad landscape', IPAD], ['TV 1920x1080', TV]]) {
  const tv = ctx === TV;
  const n = (ipad, tvn) => (tv ? `tv-${tvn}` : ipad);
  test(`grown-up screenshots, ${name}`, async () => {
    const d = await newPage(env, ctx);
    const { page, errors, context } = d;
    const href = url(env, { seed: 5, today: TODAY, blockRounds: 3, ...(tv ? { tv: 1 } : {}) });
    await open(page, href);
    await seed(page, { recordings: GROUP1, settings: { speakWords: true, lessonMinutes: 5 } });
    await open(page, href);

    // The "For grown-ups" card.
    if (tv) await page.keyboard.press('Enter'); else await page.tap('[data-testid="play"]');
    await page.waitForSelector('[data-screen="grownup-card"]');
    await shot(page, n('49-grownup-card', '29-grownup-card'));
    await inside(page, '.card-body', 'the card');
    await inside(page, '[data-testid="card-start"]', 'Start lesson');
    if (tv) await page.keyboard.press('Enter'); else await page.tap('[data-testid="card-start"]');

    // A round with the grown-up hint.
    await page.waitForSelector('[data-screen="round"]:not(.resolved)');
    await page.waitForTimeout(900);
    await shot(page, n('50-round-with-grown-up-hint', '30-round-with-grown-up-hint'));
    const hint = await inside(page, '[data-testid="grownup-hint"]', 'the hint');
    const promptBox = await page.locator('.prompt').boundingBox();
    assert.ok(!overlap(hint, promptBox), 'the hint does not cover the prompt');
    for (const c of await page.locator('.choice').all()) assert.ok(!overlap(hint, await c.boundingBox()), 'the hint does not cover a picture');
    const stop = await inside(page, '[data-testid="stop"]', 'Stop');
    const bar = await page.locator('[data-testid="lesson-bar"]').boundingBox();
    assert.ok(!overlap(stop, bar) && stop.x > bar.x + bar.width, 'Stop sits to the right of the progress bar');

    // Stop with focus (TV) / being held (iPad).
    if (tv) {
      for (let i = 0; i < 3 && !(await page.evaluate(() => document.activeElement?.dataset.testid === 'stop')); i++) await page.keyboard.press('ArrowUp');
    } else {
      await page.locator('[data-testid="stop"]').dispatchEvent('pointerdown', { pointerId: 9, pointerType: 'touch', isPrimary: true, button: 0 });
      await page.waitForTimeout(450);
    }
    await page.screenshot({ path: `${OUT}${n('51-stop-in-top-bar', '31-stop-focus')}.png` });
    if (!tv) await page.waitForSelector('[data-testid="stop-dialog"]', { timeout: 2000 });
    else await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="stop-dialog"]');
    if (!tv) await page.locator('[data-testid="stop"]').dispatchEvent('pointerup', { pointerId: 9, pointerType: 'touch', isPrimary: true });
    await shot(page, n('52-stop-dialog', '32-stop-dialog'));
    for (const id of ['end-tired', 'end-interrupted', 'keep-playing']) await inside(page, `[data-testid="${id}"]`, id);
    if (tv) await page.keyboard.press('Enter'); else await page.tap('[data-testid="keep-playing"]');
    await page.waitForFunction(() => !document.querySelector('[data-testid="stop-dialog"]'));

    // The help mark: hold on the right answer.
    await page.waitForSelector('[data-screen="round"]:not(.resolved)');
    const target = await page.getAttribute('[data-screen="round"]', 'data-target');
    if (tv) {
      await waitChoices(page);
      for (let i = 0; i < 4 && !(await page.evaluate((x) => document.activeElement.matches(`.choice[data-sound="${x}"]`), target)); i++) await page.keyboard.press('ArrowRight');
      await page.keyboard.down('Enter');
    } else await page.locator(`.choice[data-sound="${target}"]`).dispatchEvent('pointerdown', { pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0 });
    await page.waitForSelector('[data-testid="helped-label"]', { timeout: 3000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}${n('53-helped-mark', '33-helped-mark')}.png` });
    await inside(page, '[data-testid="helped-mark"]', 'the help mark');
    if (tv) await page.keyboard.up('Enter');
    else await page.locator(`.choice[data-sound="${target}"]`).dispatchEvent('pointerup', { pointerId: 3, pointerType: 'touch', isPrimary: true });

    // Two celebrations.
    const finish = async () => {
      for (let i = 0; i < 6; i++) {
        await page.waitForSelector('[data-screen="round"]:not(.resolved), [data-screen="done"]', { timeout: 8000 });
        if (await page.getAttribute('#app > section', 'data-screen') === 'done') return;
        if (tv) {
          const t = await page.getAttribute('[data-screen="round"]', 'data-target');
          await waitChoices(page);
          for (let k = 0; k < 4 && !(await page.evaluate((x) => document.activeElement.matches(`.choice[data-sound="${x}"]`), t)); k++) await page.keyboard.press('ArrowRight');
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => !document.querySelector('.round.resolved'), null, { timeout: 6000 });
        } else await answerRound(page);
      }
    };
    await page.evaluate(() => localStorage.setItem('first-sounds-grownup', JSON.stringify({ shown: 99, turn: 2 })));
    await finish();
    await page.waitForSelector('[data-testid="play-again"]', { timeout: 6000 });
    assert.equal(await page.getAttribute('[data-screen="done"]', 'data-celebration'), 'bee');
    await shot(page, n('54-celebration-bee', '34-celebration-bee'));
    await inside(page, '.done-pic', 'the celebration');
    if (tv) await page.keyboard.press('Enter'); else await page.tap('[data-testid="play-again"]');
    await finish();
    await page.waitForSelector('[data-testid="play-again"]', { timeout: 6000 });
    assert.equal(await page.getAttribute('[data-screen="done"]', 'data-celebration'), 'star', 'the next lesson: the next celebration');
    await shot(page, n('55-celebration-star', '35-celebration-star'));
    assert.deepEqual(errors, []);
    await context.close();
  });
}
