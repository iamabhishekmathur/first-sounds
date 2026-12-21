// The grown-up controls of a lesson: the Stop button and its dialog (TV keyboard and touch), the
// "For grown-ups" card, the persistent hint line and the "Marked: with help" confirmation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, newPage, url, open, seed, holdGate, answerRound, hist, waitChoices, GROUP1, FAMILY_CODE } from './helpers.mjs';

let env;
before(async () => { env = await setup(); });
after(async () => { await env.close(); });
beforeEach(() => { env.api.backend.blobs.clear(); env.api.familyCode = FAMILY_CODE; env.api.down = false; env.api.fail = null; });

const TODAY = '2026-11-10';
const TV_VP = { viewport: { width: 1920, height: 1080 }, touch: false };
const screen = (page) => page.getAttribute('#app > section', 'data-screen');
const focused = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return a ? (a.dataset.testid || [...a.classList].join('.')) : null;
});
const dialogOpen = (page) => page.evaluate(() => !!document.querySelector('[data-testid="stop-dialog"]'));
const fakeClock = (page) => page.evaluate(() => {
  let t = 1e6;
  globalThis.__fsApp.timeSource = () => t;
  window.__advance = (ms) => { t += ms; };
});
const answerOpen = (page) => page.waitForFunction(() => globalThis.__fsApp.session?.timer?.started === true);
const lastSession = (page) => page.evaluate(() => globalThis.__fsApp.sessions.at(-1));

async function device(params = {}, state = {}, ctx = {}) {
  const d = await newPage(env, ctx);
  const href = url(env, { seed: 3, today: TODAY, ...params });
  await open(d.page, href);
  await seed(d.page, { recordings: GROUP1, settings: { speakWords: true, lessonMinutes: 10 }, ...state });
  await open(d.page, href);
  return { ...d, href };
}

/** TV: Up from the game until Stop has focus (at most 3 presses). */
async function upToStop(page) {
  for (let i = 0; i < 3 && await focused(page) !== 'stop'; i++) await page.keyboard.press('ArrowUp');
  assert.equal(await focused(page), 'stop', 'Up from the top row of the game reaches Stop');
}

/** Touch: press and hold Stop for `ms`, then let go. */
async function holdStop(page, ms) {
  const stop = page.locator('[data-testid="stop"]');
  await stop.dispatchEvent('pointerdown', { pointerId: 5, pointerType: 'touch', isPrimary: true, button: 0 });
  await page.waitForTimeout(ms);
  await stop.dispatchEvent('pointerup', { pointerId: 5, pointerType: 'touch', isPrimary: true });
}

test('TV: Stop is in the top bar, reached only with Up (never Left/Right, never the first focus), with a clear focus ring', async () => {
  const { page, errors, context } = await device({ tv: 1, blockRounds: 3 }, {}, TV_VP);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  assert.equal(await page.locator('.topbar [data-testid="stop"]').count(), 1);
  assert.match(await page.textContent('[data-testid="stop"]'), /Stop/);
  assert.ok(await page.evaluate(() => document.activeElement.matches('.choice:first-of-type')), 'focus starts on the first choice');
  assert.equal(await page.isVisible('.stop-hint'), false, 'no "hold" hint on the TV');
  // Left and Right inside the game, from every choice and from the replay button: never Stop.
  const visited = new Set();
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'ArrowRight']) {
    await page.keyboard.press(key);
    visited.add(await focused(page));
  }
  assert.ok(!visited.has('stop') && !visited.has('gate'), [...visited].join(','));
  assert.ok(visited.has('replay'));
  // Down never lands on it either; Up from the replay button and from a choice does.
  await page.keyboard.press('ArrowDown');
  assert.notEqual(await focused(page), 'stop');
  await page.evaluate(() => document.querySelector('[data-testid="replay"]').focus());
  await upToStop(page);
  const ring = await page.evaluate(() => { const cs = getComputedStyle(document.activeElement); return { w: parseFloat(cs.outlineWidth), style: cs.outlineStyle }; });
  assert.ok(ring.w >= 10 && ring.style === 'solid', `focus ring ${JSON.stringify(ring)}`);
  await page.keyboard.press('ArrowDown');
  assert.notEqual(await focused(page), 'stop', 'Down goes back into the game');
  await page.evaluate(() => document.querySelector('.choice:last-of-type').focus());
  await upToStop(page);
  // Left from Stop: the gear (both are grown-up controls of the top bar).
  await page.keyboard.press('ArrowLeft');
  assert.equal(await focused(page), 'gate');
  await page.keyboard.press('ArrowRight');
  assert.equal(await focused(page), 'stop');
  assert.deepEqual(errors, []);
  await context.close();
});

test('TV: OK on Stop opens the dialog on "Keep playing"; Back closes it and the round carries on; the clocks pause meanwhile', async () => {
  const { page, errors, context } = await device({ tv: 1, blockRounds: 3 }, {}, TV_VP);
  await fakeClock(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await answerOpen(page);
  await page.evaluate(() => window.__advance(1000));
  const target = await page.getAttribute('[data-screen="round"]', 'data-target');
  await upToStop(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-testid="stop-dialog"]');
  assert.equal(await focused(page), 'keep-playing', 'focus starts on "Keep playing"');
  assert.match(await page.textContent('[data-testid="end-why"]'), /Tired \/ lost interest.*Interrupted.*Keep playing/);
  // Focus stays inside the dialog.
  for (const k of ['ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowRight', 'ArrowRight']) {
    await page.keyboard.press(k);
    assert.ok(await page.evaluate(() => !!document.activeElement.closest('[data-testid="stop-dialog"]')), `focus in the dialog after ${k}`);
  }
  assert.equal(await focused(page), 'keep-playing');
  // A minute with the dialog open: neither the answer time nor the lesson clock moves.
  const before = await page.evaluate(() => globalThis.__fsApp.clock.now());
  await page.evaluate(() => window.__advance(60000));
  assert.equal(await page.evaluate(() => globalThis.__fsApp.clock.now()), before, 'the lesson clock is paused');
  assert.equal(await page.evaluate(() => globalThis.__fsApp.clock.isPaused('stop')), true);
  assert.equal(await page.evaluate(() => globalThis.FirstSoundsTV_onBack()), true, 'Back is handled');
  assert.equal(await dialogOpen(page), false, 'Back closed the dialog');
  assert.equal(await screen(page), 'round', 'still playing');
  assert.equal(await page.getAttribute('[data-screen="round"]', 'data-target'), target, 'the same round');
  assert.notEqual(await focused(page), 'stop', 'focus back in the game');
  await page.evaluate(() => window.__advance(500));
  await waitChoices(page);
  for (let i = 0; i < 4 && !(await page.evaluate((t) => document.activeElement.matches(`.choice[data-sound="${t}"]`), target)); i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.round.resolved');
  const r = await page.evaluate(() => Object.values(globalThis.__fsApp.progress.s1).flat().filter((x) => x.ses)[0]);
  assert.equal(r.rt, 1500, 'the minute with the dialog open is not in the answer time');
  assert.equal(r.interrupted, undefined);
  // "Keep playing" with OK does the same.
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await upToStop(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-testid="stop-dialog"]');
  await page.keyboard.press('Enter');
  assert.equal(await dialogOpen(page), false);
  assert.equal(await screen(page), 'round');
  assert.equal((await lastSession(page)).ended, undefined, 'the lesson goes on');
  assert.deepEqual(errors, []);
  await context.close();
});

test('TV: the next round waits while the dialog is open (opened just after an answer)', async () => {
  const { page, errors, context } = await device({ tv: 1, blockRounds: 3 }, {}, TV_VP);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  const target = await page.getAttribute('[data-screen="round"]', 'data-target');
  await waitChoices(page);
  for (let i = 0; i < 4 && !(await page.evaluate((t) => document.activeElement.matches(`.choice[data-sound="${t}"]`), target)); i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.round.resolved');
  await upToStop(page);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(3000); // longer than the 2.2 s before the next round
  assert.equal(await page.locator('.round.resolved').count(), 1, 'still the answered round');
  await page.keyboard.press('Escape'); // Back
  await page.waitForSelector('[data-screen="round"]:not(.resolved)', { timeout: 3000 });
  assert.equal(await dialogOpen(page), false);
  assert.deepEqual(errors, []);
  await context.close();
});

for (const [reason, testid] of [['tired', 'end-tired'], ['interrupted', 'end-interrupted']]) {
  test(`TV: "${reason}" in the Stop dialog ends the lesson (${reason}), saves it and shows all done`, async () => {
    const { page, errors, context } = await device({ tv: 1, blockRounds: 4 }, {}, TV_VP);
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-screen="round"]:not(.resolved)');
    const target = await page.getAttribute('[data-screen="round"]', 'data-target');
    await waitChoices(page);
    for (let i = 0; i < 4 && !(await page.evaluate((t) => document.activeElement.matches(`.choice[data-sound="${t}"]`), target)); i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-screen="round"]:not(.resolved)');
    await upToStop(page);
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="stop-dialog"]');
    for (let i = 0; i < 3 && await focused(page) !== testid; i++) await page.keyboard.press('ArrowLeft');
    assert.equal(await focused(page), testid);
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-screen="done"]');
    assert.equal(await dialogOpen(page), false);
    assert.equal(await page.locator('[data-testid="stop"]').count(), 0, 'no Stop once the lesson is over');
    const rec = await lastSession(page);
    assert.deepEqual([rec.rounds, rec.ended, rec.reason], [1, 'early', reason]);
    const stored = await page.evaluate(() => globalThis.__fsApp.store.getKV('sessions'));
    assert.equal(stored.at(-1).reason, reason, 'saved');
    assert.equal(await page.evaluate(() => globalThis.__fsApp.clock.paused), false, 'the clock runs again');
    const { countsForLength } = await page.evaluate(async () => import('./js/lesson.js').then((m) => ({ countsForLength: m.countsForLength(globalThis.__fsApp.sessions.at(-1)) })));
    assert.equal(countsForLength, reason === 'tired', 'Tired counts like an abandoned lesson; Interrupted does not');
    assert.deepEqual(errors, []);
    await context.close();
  });
}

test('touch: a tap on Stop does nothing; a short press neither; a 1 s hold (with a filling ring) opens the dialog', async () => {
  const { page, errors, context } = await device({ blockRounds: 3 });
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  assert.equal(await page.isVisible('.stop-hint'), true, 'the "hold" hint shows on touch');
  assert.equal(await page.textContent('.stop-hint'), 'hold');
  await page.tap('[data-testid="stop"]');
  await page.waitForTimeout(1400);
  assert.equal(await dialogOpen(page), false, 'a tap does nothing');
  await holdStop(page, 450);
  await page.waitForTimeout(900);
  assert.equal(await dialogOpen(page), false, 'a short press does nothing');
  const stop = page.locator('[data-testid="stop"]');
  await stop.dispatchEvent('pointerdown', { pointerId: 5, pointerType: 'touch', isPrimary: true, button: 0 });
  assert.equal(await page.evaluate(() => document.querySelector('[data-testid="stop"]').classList.contains('holding')), true, 'the ring fills while held');
  await page.waitForSelector('[data-testid="stop-dialog"]', { timeout: 2000 });
  await stop.dispatchEvent('pointerup', { pointerId: 5, pointerType: 'touch', isPrimary: true }).catch(() => {});
  assert.equal(await page.locator('[data-testid="keep-playing"]').evaluate((el) => el === document.activeElement), true);
  await page.tap('[data-testid="keep-playing"]');
  assert.equal(await dialogOpen(page), false);
  assert.equal(await screen(page), 'round');
  // Tired, by touch (after a round: a lesson is saved from its first round on).
  await answerRound(page);
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  await holdStop(page, 1200);
  await page.waitForSelector('[data-testid="stop-dialog"]');
  await page.tap('[data-testid="end-tired"]');
  await page.waitForSelector('[data-screen="done"]');
  const rec = await lastSession(page);
  assert.deepEqual([rec.ended, rec.reason], ['early', 'tired']);
  assert.deepEqual(errors, []);
  await context.close();
});

test('touch: Stop is on the wiggle break and the readiness check too, and it does not carry on the break', async () => {
  const solid = Object.fromEntries(GROUP1.map((id) => [id, hist(['2026-11-08', '2026-11-08', '2026-11-08', '2026-11-09', '2026-11-09', '2026-11-09'])]));
  const { page, errors, context } = await device({ blockRounds: 1, breakMs: 60000 }, { progress: { s1: solid, s2: solid } });
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"], [data-screen="readiness"]');
  if (await screen(page) === 'round') await answerRound(page);
  for (let i = 0; i < 6; i++) {
    await page.waitForSelector('[data-screen="round"]:not(.resolved), [data-screen="break"], [data-screen="readiness"], [data-screen="done"]');
    const s = await screen(page);
    if (s === 'readiness') {
      assert.equal(await page.locator('.topbar [data-testid="stop"]').count(), 1, 'Stop on the readiness check');
      await page.evaluate(() => document.querySelector('.prompt-link')?.click());
      await page.waitForSelector('[data-screen="readiness"][data-phase="2"]');
      assert.equal(await page.locator('.topbar [data-testid="stop"]').count(), 1);
      await page.locator('.ready-row').first().click();
      continue;
    }
    if (s === 'break') {
      assert.equal(await page.locator('.topbar [data-testid="stop"]').count(), 1, 'Stop on the wiggle break');
      await page.tap('[data-testid="stop"]');
      await page.waitForTimeout(300);
      assert.equal(await screen(page), 'break', 'a tap on Stop does not carry on the break');
      await holdStop(page, 1200);
      await page.waitForSelector('[data-testid="stop-dialog"]');
      await page.tap('[data-testid="end-interrupted"]');
      await page.waitForSelector('[data-screen="done"]');
      break;
    }
    if (s === 'round') await answerRound(page);
  }
  assert.equal(await screen(page), 'done');
  assert.equal((await lastSession(page)).reason, 'interrupted');
  assert.deepEqual(errors, []);
  await context.close();
});

test('the parent area\'s "End lesson now" opens the same dialog; "Keep playing" goes back into the lesson', async () => {
  const { page, errors, context } = await device({ blockRounds: 4 });
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]');
  await answerRound(page);
  await holdGate(page);
  await page.waitForSelector('[data-testid="lesson-card"]');
  await page.tap('[data-testid="end-lesson"]');
  await page.waitForSelector('[data-testid="stop-dialog"]');
  assert.equal(await focused(page), 'keep-playing');
  await page.tap('[data-testid="keep-playing"]');
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  assert.equal(await dialogOpen(page), false);
  assert.equal(await page.evaluate(() => globalThis.__fsApp.clock.paused), false);
  assert.equal((await lastSession(page)).ended, undefined);
  assert.deepEqual(errors, []);
  await context.close();
});

test('TV: Back in the parent area\'s Stop dialog goes back into the lesson', async () => {
  const { page, errors, context } = await device({ tv: 1, blockRounds: 4 }, {}, TV_VP);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="round"]');
  await upToStop(page);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.down('Enter'); await page.waitForTimeout(3200); await page.keyboard.up('Enter');
  await page.waitForSelector('[data-testid="lesson-card"]');
  await page.evaluate(() => document.querySelector('[data-testid="end-lesson"]').click());
  await page.waitForSelector('[data-testid="stop-dialog"]');
  assert.equal(await focused(page), 'keep-playing');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-screen="round"]');
  assert.equal(await dialogOpen(page), false);
  assert.deepEqual(errors, []);
  await context.close();
});

/* ---------- the "For grown-ups" card ---------- */

test('touch: the grown-up card comes before the first lessons, then stops (after 5 lessons, or "don\'t show again")', async () => {
  const { page, errors, context, href } = await device({ blockRounds: 1 }, { settings: { speakWords: true, lessonMinutes: 5 } }, { card: true });
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="grownup-card"]');
  const text = await page.textContent('[data-screen="grownup-card"]');
  assert.match(text, /For grown-ups/);
  assert.match(text, /Let your child answer out loud/);
  assert.match(text, /PRESS AND HOLD the picture for 1 second/);
  assert.match(text, /press and hold Stop/);
  assert.doesNotMatch(text, /Mantra/);
  assert.equal(await page.locator('.card-pic').count(), 1, 'the touch illustration (hold the picture)');
  assert.equal(await page.getAttribute('[data-screen="grownup-card"]', 'data-shown'), '1');
  await page.tap('[data-testid="card-start"]');
  await page.waitForSelector('[data-screen="round"]');
  await answerRound(page);
  await page.waitForSelector('[data-testid="play-again"]', { timeout: 6000 });
  // The 5th lesson on this device still shows it, the 6th does not.
  await page.evaluate(() => localStorage.setItem('first-sounds-grownup', JSON.stringify({ ...JSON.parse(localStorage.getItem('first-sounds-grownup')), shown: 4 })));
  await page.tap('[data-testid="play-again"]');
  await page.waitForSelector('[data-screen="grownup-card"][data-shown="5"]');
  await page.tap('[data-testid="card-start"]');
  await page.waitForSelector('[data-screen="round"]');
  await answerRound(page);
  await page.waitForSelector('[data-testid="play-again"]', { timeout: 6000 });
  await page.tap('[data-testid="play-again"]');
  await page.waitForSelector('[data-screen="round"]');
  assert.equal(await page.locator('[data-screen="grownup-card"]').count(), 0, 'not after 5 lessons');
  await context.close();

  // "Don't show again".
  const d = await device({ blockRounds: 1 }, { settings: { speakWords: true, lessonMinutes: 5 } }, { card: true });
  await d.page.tap('[data-testid="play"]');
  await d.page.waitForSelector('[data-screen="grownup-card"]');
  await d.page.tap('[data-testid="card-never"]');
  assert.equal(await d.page.getAttribute('[data-testid="card-never"]', 'aria-checked'), 'true');
  await d.page.tap('[data-testid="card-start"]');
  await d.page.waitForSelector('[data-screen="round"]');
  await open(d.page, d.href);
  await d.page.tap('[data-testid="play"]');
  await d.page.waitForSelector('[data-screen="round"]');
  assert.equal(await d.page.locator('[data-screen="grownup-card"]').count(), 0);
  assert.deepEqual([...errors, ...d.errors], []);
  await d.context.close();
  assert.ok(href);
});

test('the grown-up card stops once "helped" has been used 3 times (counted from the rounds)', async () => {
  const helped = GROUP1.slice(0, 3).map((id) => [id, [{ c: 1, d: '2026-11-09', rt: 3000, helped: 1 }]]);
  const { page, errors, context } = await device({ blockRounds: 1 }, { progress: { s1: Object.fromEntries(helped), s2: {} } }, { card: true });
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]');
  assert.equal(await page.locator('[data-screen="grownup-card"]').count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test('TV: the grown-up card has the remote texts, focus on "Start lesson", and Back goes home', async () => {
  const { page, errors, context } = await device({ tv: 1, blockRounds: 1 }, {}, { ...TV_VP, card: true });
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="grownup-card"]');
  assert.equal(await focused(page), 'card-start');
  const text = await page.textContent('[data-screen="grownup-card"]');
  assert.match(text, /Let your child answer out loud, then press OK on the right picture\./);
  assert.match(text, /HOLD OK for 1 second instead of tapping\. A small hand appears\./);
  assert.match(text, /To finish early, press Up to Stop and choose Tired or Interrupted\./);
  assert.equal(await page.locator('.card-ok').count(), 1, 'the remote illustration (a held OK button)');
  assert.equal(await page.evaluate(() => globalThis.FirstSoundsTV_onBack()), true);
  assert.equal(await screen(page), 'home');
  await page.keyboard.press('Enter'); // Play: the card again (the second lesson start)
  await page.waitForSelector('[data-screen="grownup-card"]');
  await page.keyboard.press('Enter'); // Start lesson
  await page.waitForSelector('[data-screen="round"]');
  assert.deepEqual(errors, []);
  await context.close();
});

/* ---------- the persistent hint and the help mark ---------- */

test('the grown-up hint shows on round screens (touch and TV texts) and the Settings switch hides it', async () => {
  const { page, errors, context } = await device({ blockRounds: 3 });
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]');
  assert.match(await page.textContent('[data-testid="grownup-hint"]'), /Helped\? Press and hold the answer\./);
  assert.equal(await page.isVisible('[data-testid="grownup-hint"]'), true);
  await holdGate(page);
  await page.waitForSelector('[data-testid="lesson-card"]');
  await page.evaluate(() => globalThis.__fsApp.go('settings'));
  const box = page.locator('[data-testid="grownup-hints"]');
  assert.equal(await box.isChecked(), true);
  await box.uncheck();
  await page.evaluate(() => globalThis.__fsApp.go('home')); // back into the lesson
  await page.waitForSelector('[data-screen="round"]');
  await answerRound(page);
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  assert.equal(await page.locator('[data-testid="grownup-hint"]').count(), 0, 'hidden by the setting');
  await context.close();

  const tv = await device({ tv: 1, blockRounds: 3 }, {}, TV_VP);
  await tv.page.keyboard.press('Enter');
  await tv.page.waitForSelector('[data-screen="round"]');
  assert.match(await tv.page.textContent('[data-testid="grownup-hint"]'), /Helped\? Hold OK on the answer/);
  const size = await tv.page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.grownup-hint')).fontSize));
  assert.ok(size >= 24, `readable at TV distance (${size}px at 1080p)`);
  assert.deepEqual([...errors, ...tv.errors], []);
  await tv.context.close();
});

test('the help mark says "Marked: with help" (TV hold OK, and touch press and hold)', async () => {
  const { page, errors, context } = await device({ tv: 1, blockRounds: 3 }, {}, TV_VP);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="round"]:not(.resolved)');
  const target = await page.getAttribute('[data-screen="round"]', 'data-target');
  await waitChoices(page);
  for (let i = 0; i < 4 && !(await page.evaluate((t) => document.activeElement.matches(`.choice[data-sound="${t}"]`), target)); i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.down('Enter');
  await page.waitForSelector('[data-testid="helped-label"]', { timeout: 3000 });
  await page.keyboard.up('Enter');
  assert.equal(await page.textContent('[data-testid="helped-mark"]'), '🤝Marked: with help');
  assert.equal(await page.isVisible('[data-testid="helped-label"]'), true);
  await context.close();

  const t = await device({ blockRounds: 3 });
  await t.page.tap('[data-testid="play"]');
  await t.page.waitForSelector('[data-screen="round"]:not(.resolved)');
  const target2 = await t.page.getAttribute('[data-screen="round"]', 'data-target');
  const el = t.page.locator(`.choice[data-sound="${target2}"]`);
  await el.dispatchEvent('pointerdown', { pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0 });
  await t.page.waitForSelector('[data-testid="helped-label"]', { timeout: 3000 });
  await el.dispatchEvent('pointerup', { pointerId: 3, pointerType: 'touch', isPrimary: true });
  assert.match(await t.page.textContent('[data-testid="helped-label"]'), /Marked: with help/);
  assert.deepEqual([...errors, ...t.errors], []);
  await t.context.close();
});
