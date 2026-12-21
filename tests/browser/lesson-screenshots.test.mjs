// Screenshots of lessons and answer speed: iPad landscape at scale 2 (41-47) and the TV at
// 1920x1080 (tv-21-27): a wiggle break, the progress bar mid-lesson, the Tracker's speed summary and
// chart, the per-sound speed table, answer time through the lesson, Settings, and the parent menu
// during a lesson.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { setup, newPage, url, open, seed, answerRound, holdGate, waitChoices, GROUP1 } from './helpers.mjs';

const OUT = new URL('../../screenshots/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
let env;
before(async () => { env = await setup(); });
after(async () => { await env.close(); });

const TODAY = '2026-11-10';
const IPAD = { scale: 2 };
const TV = { viewport: { width: 1920, height: 1080 }, touch: false };
const shot = async (page, name) => { await page.waitForTimeout(300); await page.screenshot({ path: `${OUT}${name}.png` }); };
const part = async (page, sel, name) => { await page.waitForTimeout(200); await page.locator(sel).screenshot({ path: `${OUT}${name}.png` }); };

/** Ten days of lessons with answer times that come down, slower near the end of each lesson. */
function trackerState() {
  const day = (n) => `2026-11-${String(n).padStart(2, '0')}`;
  const base = Date.parse('2026-11-01T09:00:00Z');
  const ids = ['m', 's', 'a', 't'];
  let k = 0;
  const progress = { s1: {}, s2: {} };
  const sessions = [];
  for (let n = 1; n <= 10; n++) {
    const start = base + (n - 1) * 864e5;
    const id = `L${n}`;
    const blocks = [0, 1, 2].map((i) => ({ i, stage: [1, 2, 'mix'][i], start: start + i * 345000, end: start + i * 345000 + 300000, rounds: 6 }));
    sessions.push({ id, d: day(n), start, end: start + 1.04e6, stages: [1, 2], rounds: 18, correct: 18, minutes: 15, actual: n === 6 ? 9.5 : 15, frac: n === 6 ? 0.63 : 1, ended: n === 6 ? 'early' : 'completed', ...(n === 6 ? { reason: 'tired' } : {}), blocks });
    for (let j = 0; j < 18; j++) {
      const sid = ids[(j + n) % 4];
      const block = Math.floor(j / 6);
      const stage = block === 1 ? 2 : 1;
      const rt = Math.round(5200 - n * 260 + block * 700 + (sid === 't' ? 1800 : 0) + ((j * 37) % 900));
      const list = ((progress[`s${stage}`][sid]) ||= []);
      list.push({ c: 1, d: day(n), id: `r${++k}`, t: start + block * 345000 + (j % 6) * 45000, ses: id, rt, ...(j % 7 === 0 ? { replays: 1 } : {}), ...(sid === 't' && j % 5 === 0 ? { helped: 1 } : {}) });
    }
  }
  return { progress, sessions };
}

async function device(ctx, params = {}, state = {}) {
  const d = await newPage(env, ctx);
  const href = url(env, { seed: 3, today: TODAY, ...params });
  await open(d.page, href);
  await seed(d.page, { recordings: GROUP1, ...state });
  await open(d.page, href);
  return d;
}

for (const [name, ctx] of [['iPad landscape', IPAD], ['TV 1920x1080', TV]]) {
  const tv = ctx === TV;
  const n = (ipad, tvn) => (tv ? `tv-${tvn}` : ipad);
  const answer = async (page) => {
    if (!tv) { await answerRound(page); return; }
    await page.waitForSelector('[data-screen="round"]:not(.resolved)');
    const target = await page.getAttribute('[data-screen="round"]', 'data-target');
    await waitChoices(page);
    for (let i = 0; i < 4 && !(await page.evaluate((x) => document.activeElement.matches(`.choice[data-sound="${x}"]`), target)); i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('.round.resolved'), null, { timeout: 6000 });
  };
  test(`lesson screenshots, ${name}`, async () => {
    const { page, errors, context } = await device(ctx, { blockRounds: 3, breakMs: 45000, ...(tv ? { tv: 1 } : {}) }, { settings: { speakWords: true, lessonMinutes: 15 } });
    if (tv) await page.keyboard.press('Enter'); else await page.tap('[data-testid="play"]');
    await page.waitForSelector('[data-screen="round"]');
    await answer(page);
    await page.waitForSelector('[data-screen="round"]:not(.resolved)');
    await page.waitForTimeout(1500);
    await shot(page, n('41-progress-bar-mid-lesson', '21-progress-bar-mid-lesson'));
    // Layout: the bar sits between the gear and the right edge, inside the screen.
    const bar = await page.locator('[data-testid="lesson-bar"]').boundingBox();
    const vp = page.viewportSize();
    assert.ok(bar.x > 0 && bar.x + bar.width < vp.width && bar.height >= 8);
    await answer(page);
    await page.waitForSelector('[data-screen="round"]:not(.resolved)');
    const target = await page.getAttribute('[data-screen="round"]', 'data-target');
    if (tv) {
      await waitChoices(page);
      for (let i = 0; i < 4 && !(await page.evaluate((x) => document.activeElement.matches(`.choice[data-sound="${x}"]`), target)); i++) await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Enter');
    } else await page.tap(`.choice[data-sound="${target}"]`);
    await page.waitForSelector('[data-screen="break"]');
    await page.waitForTimeout(900);
    await shot(page, n('42-wiggle-break', '22-wiggle-break'));
    const skip = await page.locator('[data-testid="break-skip"]').boundingBox();
    assert.ok(skip.y >= 0 && skip.y + skip.height <= vp.height, 'the break picture fits');
    // The parent menu during the lesson.
    if (tv) {
      await page.keyboard.press('ArrowUp'); // Up reaches Stop, then Left the gear
      await page.waitForFunction(() => document.activeElement && document.activeElement.matches('[data-testid="stop"]'));
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction(() => document.activeElement && document.activeElement.matches('[data-testid="gate"]'));
      await page.keyboard.down('Enter'); await page.waitForTimeout(3200); await page.keyboard.up('Enter');
    } else await holdGate(page);
    await page.waitForSelector('[data-testid="lesson-card"]');
    await page.tap?.('[data-testid="end-lesson"]').catch(() => {});
    if (tv) await page.evaluate(() => document.querySelector('[data-testid="end-lesson"]').click());
    await page.waitForSelector('[data-testid="end-tired"]');
    await shot(page, n('43-parent-menu-during-lesson', '23-parent-menu-during-lesson'));
    await page.evaluate(() => globalThis.__fsApp.go('settings'));
    await page.waitForSelector('[data-testid="game-settings"]');
    await page.locator('[data-testid="game-settings"]').scrollIntoViewIfNeeded();
    await part(page, '[data-testid="game-settings"]', n('44-settings-lesson-length-and-thresholds', '24-settings-lesson-length-and-thresholds'));
    assert.deepEqual(errors, []);
    await context.close();

    const t = await device(ctx, tv ? { tv: 1 } : {}, trackerState());
    await t.page.evaluate(() => globalThis.__fsApp.go('tracker'));
    await t.page.waitForSelector('[data-testid="tracker-speed"]');
    await part(t.page, '[data-testid="tracker-speed"]', n('45-tracker-speed-summary-and-chart', '25-tracker-speed-summary-and-chart'));
    await part(t.page, '[data-testid="tracker-blocks"]', n('46-tracker-answer-time-through-the-lesson', '26-tracker-answer-time-through-the-lesson'));
    await part(t.page, '[data-testid="tracker-speed-table"]', n('47-tracker-per-sound-speed', '27-tracker-per-sound-speed'));
    await part(t.page, '[data-testid="tracker-sessions"]', n('48-tracker-lessons', '28-tracker-lessons'));
    // No horizontal overflow on the Tracker.
    const over = await t.page.evaluate(() => [...document.querySelectorAll('[data-testid^="tracker-"]')].some((el) => el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX !== 'auto'));
    assert.equal(over, false);
    assert.deepEqual(t.errors, []);
    await t.context.close();
  });
}
