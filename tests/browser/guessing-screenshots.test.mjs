// Screenshots of listening first (js/listen.js): the cool-down after a wrong tap, the quiet late
// answer, the listen-first pause, and the Tracker's guessing and chance views. iPad landscape at
// scale 2 (56-60) and the TV at 1920x1080 with the remote (tv-36 to tv-40).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { setup, newPage, url, open, seed, waitChoices, IPAD_LANDSCAPE, GROUP1 } from './helpers.mjs';

const OUT = 'screenshots/';
mkdirSync(OUT, { recursive: true });

let env;
before(async () => { env = await setup(); });
after(async () => { await env.close(); });

const shot = async (page, name) => { await page.waitForTimeout(300); await page.screenshot({ path: `${OUT}${name}.png` }); };
const FIVE = { speakWords: true, lessonMinutes: 5 };
const nextRound = (page) => page.waitForSelector('[data-screen="round"]:not(.resolved)', { timeout: 15000 });
const afterRound = (page) => page.waitForFunction(() => !document.querySelector('.round.resolved'), null, { timeout: 8000 });
const target = (page) => page.getAttribute('[data-screen="round"]', 'data-target');

/** Presses a choice: a tap, or on the TV Left/Right to it and OK. */
async function press(page, tv, sel) {
  if (!tv) { await page.locator(sel).first().tap(); return; }
  for (let i = 0; i < 6 && !(await page.evaluate((s) => document.activeElement.matches(s), sel)); i++) {
    const dir = await page.evaluate((s) => {
      const els = [...document.querySelectorAll('.choice')];
      return els.indexOf(document.activeElement) < els.findIndex((e) => e.matches(s)) ? 'ArrowRight' : 'ArrowLeft';
    }, sel);
    await page.keyboard.press(dir);
  }
  await page.keyboard.press('Enter');
}

async function guessRound(page, tv, shots = null) {
  await nextRound(page);
  await waitChoices(page);
  const t = await target(page);
  await press(page, tv, `.choice:not([data-sound="${t}"])`);
  await page.waitForFunction(() => document.querySelector('[data-screen="round"]').dataset.shuffles === '1');
  if (shots) { await page.waitForTimeout(350); await shot(page, shots[0]); }
  await waitChoices(page);
  await press(page, tv, `.choice[data-sound="${t}"]`);
  await page.waitForSelector('.round.resolved .choice.quiet');
  if (shots) await shot(page, shots[1]);
  await afterRound(page);
}

function trackerState(today) {
  const t = (d, k) => Date.parse(`${d}T09:00:00Z`) + k * 1000;
  const rounds = [];
  const sessions = [];
  const days = Array.from({ length: 21 }, (_, i) => new Date(Date.parse(`${today}T12:00:00Z`) - (20 - i) * 864e5).toISOString().slice(0, 10));
  days.forEach((d, di) => {
    if (di % 4 === 3) return; // days without play
    const late = di >= 12; // guessing started about a week ago
    const ses = { id: `L${di}`, d, start: t(d, 0), end: t(d, 900), stages: [1], rounds: 14, correct: 0, minutes: 15, ended: 'completed', frac: 1, actual: 15, gk: 14, guessed: 0, ft: 1 };
    for (let k = 0; k < 14; k++) {
      const guess = late ? k % 5 < 2 : k === 0 && di % 3 === 0;
      const right = guess ? (k % 2 === 0) : (late ? k % 3 !== 0 : k % 9 !== 0);
      const sound = GROUP1[k % 4];
      const r = { c: right && !guess ? 1 : 0, d, id: `r${di}-${k}`, t: t(d, k * 40 + 5), ses: ses.id, rt: late ? 2500 + (k % 4) * 700 : 8000 - di * 150 + (k % 4) * 900, nc: k % 3 ? 3 : 2 };
      if (!r.c) { r.wrong = [{ w: 'sun', s: 's' }]; }
      if (guess) { r.guesses = 1; r.rt = 1600; ses.guessed++; }
      if (r.c) ses.correct++;
      rounds.push({ sound, r });
    }
    sessions.push(ses);
  });
  const s1 = {};
  for (const { sound, r } of rounds) (s1[sound] ||= []).push(r);
  return { progress: { s1, s2: {} }, sessions };
}

for (const [name, tv] of [['iPad landscape', false], ['TV 1920x1080', true]]) {
  test(`listening-first screenshots, ${name}`, async () => {
    const n = (ipad, tvName) => (tv ? tvName : ipad);
    const { page, errors, context } = await newPage(env, tv
      ? { viewport: { width: 1920, height: 1080 }, touch: false, motion: 'no-preference' }
      : { viewport: IPAD_LANDSCAPE, scale: 2, motion: 'no-preference' });
    const href = url(env, { seed: 21, today: '2026-12-21', blockRounds: 10, ...(tv ? { tv: 1 } : {}) });
    await open(page, href);
    await seed(page, { recordings: GROUP1, settings: FIVE });
    await open(page, href);
    if (tv) await page.keyboard.press('Enter'); else await page.tap('[data-testid="play"]', { force: true });
    await guessRound(page, tv, [n('56-cool-down-after-a-wrong-tap', 'tv-36-cool-down-after-a-wrong-choice'), n('57-late-answer-quiet-check', 'tv-37-late-answer-quiet-check')]);
    await guessRound(page, tv);
    await guessRound(page, tv);
    await nextRound(page);
    await page.waitForSelector('[data-testid="listen-first"]');
    await page.waitForTimeout(400);
    await shot(page, n('58-listen-first-pause', 'tv-38-listen-first-pause'));
    // Layout: the big ear and the grown-up line fit on screen.
    const vp = page.viewportSize();
    const ear = await page.locator('.lf-ear').boundingBox();
    const line = await page.locator('[data-testid="listen-first-hint"]').boundingBox();
    assert.ok(ear.y >= 0 && ear.y + ear.height <= vp.height && line.y + line.height <= vp.height, 'the pause fits');
    await waitChoices(page);
    await context.close();

    // The Tracker: the sentence at the top, guessing per day and right first time against chance.
    const today = '2026-12-21';
    const t = await newPage(env, tv ? { viewport: { width: 1920, height: 1080 }, touch: false } : { viewport: IPAD_LANDSCAPE, scale: 2 });
    const th = url(env, { today, ...(tv ? { tv: 1 } : {}) });
    await open(t.page, th);
    await seed(t.page, { recordings: GROUP1, ...trackerState(today) });
    await open(t.page, th);
    await t.page.evaluate(() => globalThis.__fsApp.go('tracker'));
    await t.page.waitForSelector('[data-testid="guess-alert"]');
    await shot(t.page, n('59-tracker-guess-alert', 'tv-39-tracker-guess-alert'));
    await t.page.locator('[data-testid="tracker-chance"]').scrollIntoViewIfNeeded();
    await t.page.evaluate(() => document.querySelector('[data-testid="tracker-time"]').scrollIntoView({ block: 'start' }));
    await shot(t.page, n('60-tracker-guessing-and-chance', 'tv-40-tracker-guessing-and-chance'));
    // Layout: the two charts are side by side or stacked, never overflowing the page.
    const w = await t.page.evaluate(() => document.querySelector('[data-testid="tracker-guessing"]').getBoundingClientRect().right);
    assert.ok(w <= t.page.viewportSize().width, 'the guessing chart fits');
    assert.deepEqual([...errors, ...t.errors], []);
    await t.context.close();
  });
}
