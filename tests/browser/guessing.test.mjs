// Listening, not guessing (js/guess.js, js/listen.js): no answer is ever shown, the choices wait for
// the sound, a wrong tap brings a cool-down and a reshuffle, only a first try is celebrated, late
// answers come back later in the lesson, and quick guesses lead to a calm listen-first pause.
// On touch and on the TV with the keyboard only; and the Tracker's guessing and chance views.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, newPage, url, open, seed, log, waitChoices, GROUP1 } from './helpers.mjs';

let env;
before(async () => { env = await setup(); });
after(async () => { await env.close(); });

const FIVE = { speakWords: true, lessonMinutes: 5 };
const info = (page) => page.evaluate(() => {
  const el = document.querySelector('[data-screen="round"]');
  return el ? { ...el.dataset, resolved: el.classList.contains('resolved') } : null;
});
/** Waits for the next round (a round screen that is not resolved). */
const nextRound = (page) => page.waitForSelector('[data-screen="round"]:not(.resolved)', { timeout: 15000 });
const afterRound = (page) => page.waitForFunction(() => !document.querySelector('.round.resolved'), null, { timeout: 8000 });

/** A guessing round on touch: a quick wrong tap, then (after the cool-down) the right one. */
async function guessRound(page) {
  await nextRound(page);
  await waitChoices(page);
  const r = await info(page);
  await page.locator(`.choice:not([data-sound="${r.target}"])`).first().tap();
  assert.equal((await info(page)).guesses, '1', 'a wrong tap straight away is a quick guess');
  await waitChoices(page);
  await page.locator(`.choice[data-sound="${r.target}"]`).tap();
  await page.waitForSelector('.round.resolved .choice.quiet');
  await afterRound(page);
  return r;
}

async function rightRound(page) {
  await nextRound(page);
  await waitChoices(page);
  const r = await info(page);
  await page.locator(`.choice[data-sound="${r.target}"]`).tap();
  await page.waitForSelector('.round.resolved .choice.happy');
  await afterRound(page);
  return r;
}

const stored = (page) => page.evaluate(() => ({
  rounds: Object.entries(globalThis.__fsApp.progress.s1).flatMap(([sound, h]) => h.map((r) => ({ sound, ...r }))).sort((a, b) => a.t - b.t),
  lesson: globalThis.__fsApp.session && globalThis.__fsApp.session.record,
}));

test('touch: no glow, inert while the sound plays, cool-down and reshuffle, quiet late answers, items come back, listen-first after 3 guessing rounds and not again within 5', async () => {
  const { page, errors, context } = await newPage(env);
  const href = url(env, { seed: 21, today: '2026-12-21', blockRounds: 14 });
  await open(page, href);
  await seed(page, { recordings: GROUP1, settings: FIVE });
  await open(page, href);
  await page.tap('[data-testid="play"]');

  // Round 1. While the first play is on, a tap (even on the right answer) does nothing.
  await page.waitForSelector('[data-screen="round"][data-listen="play"]');
  const r1 = await info(page);
  await page.locator(`.choice[data-sound="${r1.target}"]`).tap({ force: true });
  await page.locator(`.choice:not([data-sound="${r1.target}"])`).first().tap({ force: true });
  let now = await info(page);
  assert.equal(now.resolved, false, 'a tap during the sound does not answer');
  assert.equal(now.wrongs, undefined, 'nor count as wrong');
  await waitChoices(page);
  // A quick wrong tap: a quick guess, a cool-down with the ear, the sound again, a reshuffle.
  await page.evaluate(() => { globalThis.__fsLog.length = 0; });
  const before = await page.$$eval('.choice', (els) => els.map((e) => e.dataset.sound).join(','));
  await page.locator(`.choice:not([data-sound="${r1.target}"])`).first().tap();
  now = await info(page);
  assert.deepEqual([now.wrongs, now.guesses, now.listen], ['1', '1', 'cool']);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="listen-ear"]')).opacity === '1', null, { timeout: 1000 });
  await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.choice')).opacity) < 1, null, { timeout: 1000 });
  await page.waitForFunction(() => document.querySelector('[data-screen="round"]').dataset.shuffles === '1');
  const shuffled = await page.$$eval('.choice', (els) => els.map((e) => e.dataset.sound).join(','));
  assert.equal(shuffled.split(',').sort().join(), before.split(',').sort().join(), 'the same choices, in new places');
  assert.ok((await log(page)).some((e) => e.type === 'shuffle'));
  await page.waitForFunction((t) => globalThis.__fsLog.some((e) => e.type === 'sound' && e.id === t), r1.target);
  // During the cool-down taps are ignored and not recorded.
  await page.locator(`.choice[data-sound="${r1.target}"]`).tap({ force: true });
  await page.locator(`.choice:not([data-sound="${r1.target}"])`).first().tap({ force: true });
  now = await info(page);
  assert.deepEqual([now.resolved, now.wrongs], [false, '1']);
  assert.equal(await page.locator('.glow').count(), 0, 'nothing glows');
  // The cool-down lasts about 1.5 s after the first wrong tap.
  const t0 = Date.now();
  await waitChoices(page);
  assert.ok(Date.now() - t0 > 600, 'the cool-down holds the choices for a while');
  // Right after a wrong tap: the quiet check, no tone, no dance.
  await page.evaluate(() => { globalThis.__fsLog.length = 0; });
  await page.locator(`.choice[data-sound="${r1.target}"]`).tap();
  await page.waitForSelector('.round.resolved .choice.quiet [data-testid="quiet-check"]');
  assert.equal(await page.locator('.choice.happy').count(), 0);
  assert.equal(await page.getAttribute('[data-screen="round"]', 'data-late'), '1');
  assert.ok(!(await log(page)).some((e) => e.type === 'tone'), 'no tone for a late answer');
  assert.equal(await page.locator('.glow').count(), 0);
  await afterRound(page);

  // Rounds 2 and 3: quick guesses too. Then round 4 opens with the listen-first pause.
  const targets = [r1.target];
  targets.push((await guessRound(page)).target);
  targets.push((await guessRound(page)).target);
  await nextRound(page);
  await page.waitForSelector('[data-testid="listen-first"]');
  const r4 = await info(page);
  assert.equal(r4.pause, '1');
  assert.match(await page.textContent('[data-testid="listen-first-hint"]'), /Looks like guessing: have your child say the sound out loud first\./);
  assert.equal(await page.$eval('.play-area .choices', (e) => getComputedStyle(e).opacity), '0', 'the choices wait');
  await page.locator(`.choice[data-sound="${r4.target}"]`).tap({ force: true });
  assert.equal((await info(page)).resolved, false, 'nothing to press during the pause');
  await waitChoices(page);
  const plays = (await log(page)).filter((e) => e.type === 'sound' && e.id === r4.target).length;
  assert.ok(plays >= 2, `the sound played twice (${plays})`);
  assert.equal(await page.locator('[data-testid="listen-first"]').count(), 0, 'the choices are back');
  // Right first time: the full happy response.
  await page.evaluate(() => { globalThis.__fsLog.length = 0; });
  await page.locator(`.choice[data-sound="${r4.target}"]`).tap();
  await page.waitForSelector('.round.resolved .choice.happy');
  assert.ok((await log(page)).some((e) => e.type === 'tone' && e.kind === 'happy'));
  await afterRound(page);

  // Rounds 5-8 guessing: no pause within 5 rounds of the last one (round 8 is the 4th since).
  const seen = [];
  for (let i = 5; i <= 8; i++) {
    await nextRound(page);
    seen.push(await info(page));
    assert.equal(await page.locator('[data-testid="listen-first"]').count(), 0, `no pause in round ${i}`);
    await guessRound(page);
  }
  // Round 9: 3+ guessing rounds in a row and 5 rounds since the last pause: the pause again.
  await nextRound(page);
  await page.waitForSelector('[data-testid="listen-first"]');
  await waitChoices(page);
  await rightRound(page);

  // The late items came back later in the lesson, at least 3 rounds after.
  const st = await stored(page);
  const rounds = st.rounds.filter((r) => r.ses);
  const again = rounds.map((r, i) => ({ ...r, i })).filter((r) => r.again);
  assert.ok(again.length >= 1, 'an item came back');
  for (const a of again) {
    const first = rounds.findIndex((r, i) => r.sound === a.sound && !r.c && i < a.i);
    assert.ok(first >= 0 && a.i - first >= 4, `came back after at least 3 other rounds (${first} -> ${a.i})`);
  }
  assert.ok(seen.some((x) => x.again === '1'), 'a returning round is marked on screen');
  const byTarget = new Map();
  for (const r of rounds) if (r.again) byTarget.set(r.sound, (byTarget.get(r.sound) || 0) + 1);
  for (const [id, n] of byTarget) assert.equal(n, 1, `${id} came back once in this lesson`);
  // What was recorded: the ignored taps are not wrong taps; guesses, choices and pauses are.
  const first = rounds[0];
  assert.deepEqual([first.c, first.wrong.length, first.guesses, first.nc], [0, 1, 1, 2]);
  assert.equal(rounds.filter((r) => r.lf).length, 2, 'two listen-first pauses');
  assert.equal(st.lesson.pauses, 2);
  assert.equal(st.lesson.gk, rounds.length);
  assert.equal(st.lesson.guessed, rounds.filter((r) => r.guesses).length);
  assert.equal(st.lesson.ft, 1);
  assert.ok(rounds.filter((r) => r.c && r.rt != null).every((r) => !r.guesses));
  assert.deepEqual(errors, []);
  await context.close();
});

/* ---------- TV: the remote only ---------- */

async function assertFocus(page, where = '') {
  const f = await page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body || !document.getElementById('app').contains(a)) return { ok: false, what: a ? a.tagName : 'none' };
    const r = a.getBoundingClientRect();
    return { ok: r.width > 4 && r.height > 4 && a.matches('button, [role="button"]'), what: a.className };
  });
  assert.ok(f.ok, `focus lost ${where}: ${f.what}`);
}

async function chooseByKeys(page, sound) {
  for (let i = 0; i < 6; i++) {
    const at = await page.evaluate(() => {
      const els = [...document.querySelectorAll('.choice')];
      return { i: els.indexOf(document.activeElement), sounds: els.map((e) => e.dataset.sound) };
    });
    const want = at.sounds.indexOf(sound);
    if (at.i === want) break;
    await page.keyboard.press(at.i < 0 || at.i < want ? 'ArrowRight' : 'ArrowLeft');
    await assertFocus(page, 'moving between choices');
  }
  await page.keyboard.press('Enter');
}

async function tvGuessRound(page) {
  await nextRound(page);
  await assertFocus(page, 'at the start of a round');
  await waitChoices(page);
  const r = await info(page);
  const wrong = await page.$$eval('.choice', (els, t) => els.find((e) => e.dataset.sound !== t).dataset.sound, r.target);
  await chooseByKeys(page, wrong);
  await page.waitForFunction(() => document.querySelector('[data-screen="round"]').dataset.shuffles === '1');
  assert.ok(await page.evaluate(() => document.activeElement.matches('.choice:first-of-type')), 'focus on the first choice after the shuffle');
  await assertFocus(page, 'during the cool-down');
  await waitChoices(page);
  await chooseByKeys(page, r.target);
  await page.waitForSelector('.round.resolved .choice.quiet');
  await assertFocus(page, 'after a late answer');
  await afterRound(page);
  return r;
}

test('TV: OK during the sound and the cool-down does nothing; focus follows the shuffle and is never lost; listen-first on the TV', async () => {
  const { page, errors, context } = await newPage(env, { viewport: { width: 1920, height: 1080 }, touch: false });
  const href = url(env, { tv: 1, seed: 8, today: '2026-12-21', blockRounds: 8 });
  await open(page, href);
  await seed(page, { recordings: GROUP1, settings: FIVE });
  await open(page, href);
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-screen="round"][data-listen="play"]');
  await assertFocus(page, 'while the sound plays');
  // OK on whatever is focused while the sound plays: nothing happens.
  await page.keyboard.press('Enter');
  let now = await info(page);
  assert.deepEqual([now.resolved, now.wrongs], [false, undefined]);
  await waitChoices(page);
  // A wrong choice: the shuffle moves focus to the first choice; OK in the cool-down is ignored.
  const r1 = await info(page);
  const wrong = await page.$$eval('.choice', (els, t) => els.find((e) => e.dataset.sound !== t).dataset.sound, r1.target);
  await chooseByKeys(page, wrong);
  now = await info(page);
  assert.deepEqual([now.wrongs, now.guesses, now.listen], ['1', '1', 'cool']);
  await page.waitForFunction(() => document.querySelector('[data-screen="round"]').dataset.shuffles === '1');
  assert.ok(await page.evaluate(() => document.activeElement.matches('.choice:first-of-type')));
  for (const key of ['ArrowRight', 'Enter', 'ArrowLeft', 'Enter']) {
    await page.keyboard.press(key);
    await assertFocus(page, `pressing ${key} in the cool-down`);
  }
  assert.equal((await info(page)).wrongs, '1', 'OK in the cool-down is not a wrong choice');
  assert.equal(await page.locator('.glow').count(), 0);
  await waitChoices(page);
  await chooseByKeys(page, r1.target);
  await page.waitForSelector('.round.resolved .choice.quiet');
  await afterRound(page);
  await tvGuessRound(page);
  await tvGuessRound(page);
  // Round 4: the listen-first pause; focus stays on a choice meanwhile and after.
  await nextRound(page);
  await page.waitForSelector('[data-testid="listen-first"]');
  await assertFocus(page, 'during the listen-first pause');
  await page.keyboard.press('Enter');
  assert.equal((await info(page)).resolved, false, 'OK during the pause does nothing');
  await waitChoices(page);
  await assertFocus(page, 'after the listen-first pause');
  assert.ok(await page.evaluate(() => document.activeElement.matches('.choice:first-of-type')));
  const r4 = await info(page);
  await chooseByKeys(page, r4.target);
  await page.waitForSelector('.round.resolved .choice.happy');
  await assertFocus(page, 'after a right first try');
  assert.equal(await page.locator('.glow').count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

/* ---------- the Read it picture check ---------- */

test('Read it: the pictures wait for the stretched word, a wrong pick reshuffles them with a cool-down, a late pick is quiet', async () => {
  const { page, errors, context } = await newPage(env);
  const today = '2026-11-10';
  const href = url(env, { seed: 3, today, blockRounds: 6 });
  await open(page, href);
  const days = ['2026-11-08', '2026-11-08', '2026-11-08', '2026-11-09', '2026-11-09', '2026-11-09'];
  const sounds = ['m', 's', 'a', 't', 'n', 'u'];
  const solid = Object.fromEntries(sounds.map((id) => [id, days.map((d) => ({ c: 1, d }))]));
  await seed(page, {
    recordings: [...sounds, 'w:man', 'w:sun'], settings: FIVE, blend: { on: true, at: 5 },
    progress: { s1: solid, s2: solid, s3: {} },
    readiness: [{ id: 'rq', d: today, pair: 'dog+fish', asked: 'dogfish', chose: 'dogfish', correct: true, at: 1 }],
  });
  await open(page, href);
  await page.tap('[data-testid="play"]');
  let reading = false;
  for (let i = 0; i < 12 && !reading; i++) {
    await nextRound(page);
    if (await page.getAttribute('[data-screen="round"]', 'data-stage') === '3') reading = true;
    else await rightRound(page);
  }
  assert.ok(reading, 'a reading round');
  assert.equal(await page.getAttribute('[data-screen="round"]', 'data-check'), '1', 'with a picture check');
  await page.tap('[data-testid="go"]');
  await page.waitForSelector('[data-testid="say-fast"]:not([hidden])', { timeout: 6000 });
  await page.locator('[data-testid="say-fast"]').click();
  await page.waitForSelector('.read-choices:not([hidden]) .choice');
  await waitChoices(page);
  await page.locator('.read-choices .choice[data-correct="0"]').click();
  let now = await info(page);
  assert.deepEqual([now.wrongs, now.listen], ['1', 'cool']);
  await page.waitForFunction(() => document.querySelector('[data-screen="round"]').dataset.shuffles === '1');
  // While the word plays again and during the cool-down, picks do nothing.
  await page.locator('.read-choices .choice[data-correct="1"]').click({ force: true });
  now = await info(page);
  assert.deepEqual([now.resolved, now.wrongs], [false, '1']);
  assert.equal(await page.locator('.glow').count(), 0);
  await waitChoices(page);
  await page.waitForSelector('[data-screen="round"][data-phase="check"]');
  await page.locator('.read-choices .choice[data-correct="1"]').click();
  await page.waitForSelector('.round.resolved .choice.quiet');
  assert.equal(await page.locator('.read-choices .choice.happy').count(), 0);
  const word = await page.getAttribute('[data-screen="round"]', 'data-target');
  const rec = await page.evaluate((w) => globalThis.__fsApp.progress.s3[w].at(-1), word);
  assert.deepEqual([rec.c, rec.nc, rec.wrong.length], [0, 2, 1]);
  assert.deepEqual(errors, []);
  await context.close();
});

/* ---------- the Tracker ---------- */

test('Tracker: guessing rate per day and per lesson, first tries against chance, and the sentence at the top', async () => {
  const { page, errors, context } = await newPage(env);
  const today = '2026-12-21';
  const href = url(env, { seed: 1, today });
  await open(page, href);
  const t = (d, k) => Date.parse(`${d}T09:00:00Z`) + k * 1000;
  const rounds = [];
  const sessions = [];
  ['2026-12-19', '2026-12-20', '2026-12-21'].forEach((d, di) => {
    const ses = { id: `L${di}`, d, start: t(d, 0), end: t(d, 600), stages: [1], rounds: 10, correct: 0, minutes: 5, ended: 'completed', frac: 1, actual: 5, gk: 10, guessed: 0, ft: 1 };
    for (let k = 0; k < 10; k++) {
      const guess = k < 4 + di; // 40%, 50%, 60%
      const r = { c: guess ? 0 : 1, d, id: `r${di}${k}`, t: t(d, k + 1), ses: ses.id, rt: guess ? 1800 : 3000, nc: k % 2 ? 3 : 2 };
      if (guess) { r.wrong = [{ w: 'sun', s: 's' }]; r.guesses = 1; ses.guessed++; } else ses.correct++;
      rounds.push(r);
    }
    sessions.push(ses);
  });
  await seed(page, { recordings: GROUP1, progress: { s1: { m: rounds }, s2: {} }, sessions });
  await open(page, href);
  await page.evaluate(() => globalThis.__fsApp.go('tracker'));
  await page.waitForSelector('[data-testid="tracker-guessing"]');
  assert.match(await page.textContent('[data-testid="guess-alert"]'), /Lots of quick guesses: 50% of rounds in the last 7 days/);
  assert.match(await page.textContent('[data-testid="guess-alert"]'), /your child say the sound out loud first/);
  assert.match(await page.textContent('[data-testid="stat-guessing"]'), /50%/);
  assert.match(await page.textContent('[data-testid="stat-accuracy"]'), /Chance is 42%/);
  assert.equal(await page.locator('[data-testid="chart-guessing"] .tk-guess-bar').count(), 3);
  assert.equal(await page.locator('[data-testid="chart-accuracy"] .tk-chance').count(), 1, 'the chance line');
  assert.match(await page.textContent('[data-testid="chance-note"]'), /At chance means tapping without listening/);
  assert.match(await page.textContent('[data-testid="speed-caption"]'), /only rounds answered right on the first try/);
  assert.deepEqual(await page.$$eval('[data-testid="lesson-guessing"]', (els) => els.map((e) => e.textContent)), ['60%', '50%', '40%']);
  await page.locator('[data-testid="tracker-time"] details summary').click();
  assert.equal(await page.textContent('tr[data-day="2026-12-20"] [data-testid="day-guessing"]'), '50%');
  // Speed: the guessing rounds (faster, 1.8 s) never count; only first tries (3 s).
  assert.match(await page.textContent('[data-testid="stat-speed-1"]'), /3\.0 s/);
  assert.deepEqual(errors, []);
  await context.close();
});
