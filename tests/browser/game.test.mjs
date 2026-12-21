// Child-side flows: a full stage 1 session, stage 2 unlocking (2-day rule), the readiness check.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, newPage, url, open, seed, storedState, log, answerRound, hist, GROUP1 } from './helpers.mjs';

const data = JSON.parse(readFileSync(new URL('../fixtures/sounds.sample.json', import.meta.url), 'utf8'));
const WORDS = new Set(data.words.map((w) => w.word));
const byId = new Map(data.sounds.map((s) => [s.id, s]));

let env;
before(async () => { env = await setup(); });
after(async () => { await env.close(); });

// Records every speech synthesis call, so we can prove isolated sounds never use it.
const spySpeech = () => {
  window.__spoken = [];
  const orig = speechSynthesis.speak.bind(speechSynthesis);
  speechSynthesis.speak = (u) => { window.__spoken.push(u.text); return orig(u); };
};

const screen = (page) => page.getAttribute('[data-screen]', 'data-screen');
// A 5-minute lesson is one block; ?blockRounds=10 makes that block 10 rounds (instead of 5 minutes).
const LESSON = { blockRounds: 10 };
const FIVE = { speakWords: true, lessonMinutes: 5 };
const barPct = (page) => page.getAttribute('[data-testid="lesson-bar"]', 'aria-valuenow').then(Number);
const solidAll = (ids, days = ['2026-11-08', '2026-11-08', '2026-11-08', '2026-11-09', '2026-11-09', '2026-11-09']) =>
  Object.fromEntries(ids.map((id) => [id, hist(days)]));

test('a full stage 1 session, with a wrong-then-right round, ends calmly', async () => {
  const { page, errors, context } = await newPage(env, { init: spySpeech });
  await open(page, url(env, { seed: 7, today: '2026-11-10', ...LESSON }));
  await seed(page, { recordings: GROUP1, settings: FIVE });
  await open(page, url(env, { seed: 7, today: '2026-11-10', ...LESSON }));
  await page.tap('[data-testid="play"]');
  await page.waitForSelector('[data-screen="round"]');

  // Round 1: no letters anywhere, the target sound plays, two pictures.
  assert.equal(await page.getAttribute('[data-screen="round"]', 'data-mode'), 'hear');
  assert.equal(await page.locator('.letter').count(), 0, 'no letters on the Hear it screen');
  assert.equal(await page.locator('.choice').count(), 2);
  const target = await page.getAttribute('[data-screen="round"]', 'data-target');
  await page.waitForFunction((t) => globalThis.__fsLog.some((e) => e.type === 'sound' && e.id === t), target);

  // The choices wait for the first play of the sound: a tap meanwhile does nothing.
  await page.waitForSelector('[data-screen="round"][data-ready="1"]:not([data-listen])');

  // Wrong tap: wiggle + target replays, a cool-down with a small ear, the choices reshuffle. Never a glow.
  await page.evaluate(() => { globalThis.__fsLog.length = 0; });
  const wrong = page.locator(`.choice:not([data-sound="${target}"])`).first();
  await wrong.tap();
  assert.match(await wrong.getAttribute('class'), /wiggle/);
  assert.equal(await page.getAttribute('[data-screen="round"]', 'data-listen'), 'cool', 'a cool-down after a wrong tap');
  await page.waitForFunction((t) => globalThis.__fsLog.some((e) => e.type === 'sound' && e.id === t), target);
  await page.waitForFunction(() => document.querySelector('[data-screen="round"]').dataset.shuffles === '1');
  assert.equal(await page.locator('.glow').count(), 0, 'no glow after one wrong tap');
  assert.ok(!(await log(page)).some((e) => e.type === 'tone'), 'no buzz or tone for a wrong tap');
  // A tap during the cool-down is ignored and not recorded as wrong (force: the choices are
  // aria-disabled meanwhile, which Playwright would otherwise wait out).
  await page.locator(`.choice[data-sound="${target}"]`).tap({ force: true });
  await page.locator(`.choice:not([data-sound="${target}"])`).first().tap({ force: true });
  assert.equal(await page.getAttribute('[data-screen="round"]', 'data-wrongs'), '1');
  assert.equal(await screen(page), 'round');
  assert.equal(await page.locator('.round.resolved').count(), 0, 'the right answer during the cool-down does not answer');

  // Second wrong tap (once the choices are back): still no glow; the round waits for the answer.
  await page.waitForSelector('[data-screen="round"]:not([data-listen])');
  await page.locator(`.choice:not([data-sound="${target}"])`).first().tap();
  assert.equal(await page.getAttribute('[data-screen="round"]', 'data-wrongs'), '2');
  await page.waitForFunction(() => document.querySelector('[data-screen="round"]').dataset.shuffles === '2');
  assert.equal(await page.locator('.glow').count(), 0, 'nothing ever glows');
  assert.equal(await screen(page), 'round');

  // Big replay button replays the sound at any time.
  await page.waitForSelector('[data-screen="round"]:not([data-listen])');
  await page.evaluate(() => { globalThis.__fsLog.length = 0; });
  await page.tap('[data-testid="replay"]');
  await page.waitForFunction((t) => globalThis.__fsLog.some((e) => e.type === 'sound' && e.id === t), target);

  // Picture speaker says the whole word, without answering.
  await page.locator('[data-testid="say-word"]').first().tap();
  assert.equal(await screen(page), 'round');

  // Right after wrong taps: the quiet check, no happy tone and no dance.
  await page.waitForSelector('[data-screen="round"]:not([data-listen])');
  await page.evaluate(() => { globalThis.__fsLog.length = 0; });
  await page.tap(`.choice[data-sound="${target}"]`);
  await page.waitForSelector('.choice.quiet [data-testid="quiet-check"]');
  assert.equal(await page.locator('.choice.happy').count(), 0, 'no big celebration for a late answer');
  assert.ok(!(await log(page)).some((e) => e.type === 'tone'), 'no tone for a late answer');
  await page.waitForFunction(() => Number(document.querySelector('[data-testid="lesson-bar"]').getAttribute('aria-valuenow')) === 10, null, { timeout: 4000 });
  // After the round resolves, tapping a picture says its word.
  await page.locator('.choice:not(.quiet)').first().tap();
  await page.waitForFunction(() => !document.querySelector('.round.resolved'));

  // Rounds 2-10 answered first time (the lesson's one block is 10 rounds here).
  for (let i = 2; i <= 10; i++) {
    const info = await answerRound(page);
    assert.ok(info, `round ${i} shown`);
    if (i === 2) assert.ok((await log(page)).some((e) => e.type === 'tone' && e.kind === 'happy'), 'right first time: the happy tone');
    assert.equal(info.stage, '1');
    assert.ok(GROUP1.includes(info.target));
  }
  await page.waitForSelector('[data-screen="done"]');
  assert.equal(await page.locator('[data-testid="play-again"]').count(), 0, 'no play again button straight away');
  await page.waitForTimeout(2000);
  assert.equal(await page.locator('[data-testid="play-again"]').count(), 0, 'still none after 2 s');
  await page.waitForSelector('[data-testid="play-again"]', { timeout: 2500 });

  const st = await storedState(page);
  const all = Object.entries(st.progress.s1).flatMap(([id, h]) => h.map((r) => ({ id, ...r })));
  assert.equal(all.length, 10, 'ten rounds recorded');
  assert.ok(all.every((r) => typeof r.rt === 'number' && r.rt >= 0), 'every round has an answer time');
  const lesson = (await page.evaluate(() => globalThis.__fsApp.sessions)).at(-1);
  assert.equal(lesson.ended, 'completed');
  assert.equal(lesson.frac, 1);
  assert.equal(lesson.blocks.length, 1);
  assert.equal(st.progress.s1[target][0].c, 0, 'the wrong-then-right round does not count as correct');
  assert.equal(all.filter((r) => r.c === 1).length, 9);
  assert.ok(all.every((r) => r.d === '2026-11-10'), 'injected date used');
  assert.deepEqual(st.progress.s2, {});

  const spoken = (await page.evaluate(() => window.__spoken)).filter((t) => t.trim());
  assert.ok(spoken.length > 0, 'whole words were spoken');
  for (const t of spoken) assert.ok(WORDS.has(t), `speech used only for whole words, got "${t}"`);
  assert.deepEqual(errors, []);
  await context.close();
});

test('stage 2 stays locked while good rounds are all on one day, and opens once they span two days', async () => {
  const { page, errors, context } = await newPage(env, { init: spySpeech });
  const day1 = '2026-11-09';
  await open(page, url(env, { seed: 11, today: day1, ...LESSON }));
  await seed(page, {
    recordings: GROUP1,
    progress: { s1: solidAll(GROUP1, Array(6).fill(day1)), s2: {} },
    settings: FIVE,
  });
  // Same day: 6 first-tap-correct rounds each, but one calendar day, so nothing is solid.
  await open(page, url(env, { seed: 11, today: day1, ...LESSON }));
  await page.tap('[data-testid="play"]');
  for (let i = 0; i < 10; i++) {
    await page.waitForSelector('[data-screen="round"]');
    const info = await answerRound(page);
    assert.equal(info.stage, '1', 'still stage 1: one day only');
  }
  await page.waitForSelector('[data-screen="done"]');

  // Next day: a sound answered correctly today spans two days and becomes solid, so "See it" opens
  // for it. Stage 2 rounds must only ever target sounds already answered first-time today.
  const day2 = '2026-11-10';
  const okToday = new Set();
  const modes = new Set();
  for (const sd of [12, 13, 14]) {
    await open(page, url(env, { seed: sd, today: day2, ...LESSON }));
    await page.tap('[data-testid="play"]');
    for (let i = 0; i < 10; i++) {
      await page.waitForSelector('[data-screen="round"]');
      const mode = await page.getAttribute('[data-screen="round"]', 'data-mode');
      const t = await page.getAttribute('[data-screen="round"]', 'data-target');
      if (mode === 'see-letter') {
        assert.equal(await page.textContent('.lead-letter'), byId.get(t).graphemes[0]);
        await page.tap('.lead-letter');
        await page.waitForFunction((id) => globalThis.__fsLog.some((e) => e.type === 'sound' && e.id === id), t);
      }
      const info = await answerRound(page);
      if (info.stage === '2') {
        assert.ok(okToday.has(info.target), `${info.target} reached stage 2 only once solid`);
        modes.add(info.mode);
        if (info.mode === 'pick-letter') {
          const letters = info.choices.map((c) => c.text);
          assert.equal(new Set(letters).size, letters.length, 'no two choices show the same grapheme');
          for (const l of letters) assert.equal(l, l.toLowerCase());
        }
      } else {
        okToday.add(info.target);
      }
    }
    await page.waitForSelector('[data-screen="done"]');
    if (modes.size === 2) break;
  }
  assert.deepEqual([...modes].sort(), ['pick-letter', 'see-letter']);
  const st = await storedState(page);
  assert.ok(Object.keys(st.progress.s2).length > 0, 'stage 2 results recorded');
  await page.evaluate(() => globalThis.__fsApp.go('progress'));
  assert.equal(await page.textContent(`[data-testid="s1-${[...okToday][0]}"]`), 'solid');
  assert.deepEqual(errors, []);
  await context.close();
});

async function playUntilReadiness(page) {
  for (let i = 0; i < 12; i++) {
    const s = await screen(page);
    if (s === 'readiness') return true;
    if (s === 'done') return false;
    await answerRound(page);
    await page.waitForSelector('[data-screen="round"], [data-screen="readiness"], [data-screen="done"]');
  }
  return false;
}

test('readiness check: bonus round once group 1 is solid in stage 2, at most once a day, never a failure', async () => {
  const { page, errors, context } = await newPage(env);
  const today = '2026-11-10';
  await open(page, url(env, { seed: 5, today, ...LESSON }));
  await seed(page, {
    recordings: GROUP1,
    settings: FIVE,
    progress: { s1: solidAll(GROUP1), s2: solidAll(GROUP1) },
    readiness: [
      { d: '2026-11-07', pair: 'dog+fish', asked: 'fishdog', chose: 'fishdog', correct: true },
      { d: '2026-11-08', pair: 'dog+fish', asked: 'dogfish', chose: 'fishdog', correct: false },
      { d: '2026-11-09', pair: 'cup+cake', asked: 'cupcake', chose: 'cupcake', correct: true },
    ],
  });
  await open(page, url(env, { seed: 5, today, ...LESSON }));
  await page.tap('[data-testid="play"]');
  assert.ok(await playUntilReadiness(page), 'readiness round appeared');
  assert.equal(await barPct(page), 50, 'it comes half way through the lesson');

  // Phase 1: pair side by side, parent prompt.
  const prompt1 = await page.textContent('.prompt');
  const m = prompt1.match(/Slide a finger left to right and say: this is (\w+)\./);
  assert.ok(m, prompt1);
  const pics = await page.$$eval('.ready-track .ready-pic', (els) => els.map((e) => e.getAttribute('aria-label')));
  assert.equal(pics.join(''), m[1], 'prompt matches the left-to-right order shown');
  const box = await page.locator('[data-testid="ready-track"]').boundingBox();
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  for (let x = 20; x < box.width - 20; x += 40) await page.mouse.move(box.x + x, box.y + box.height / 2);
  await page.mouse.up();

  // Phase 2: both orders stacked, "Which one is ...?"
  await page.waitForSelector('[data-screen="readiness"][data-phase="2"]');
  assert.equal(await page.locator('.ready-row').count(), 2);
  const ask = await page.getAttribute('[data-screen="readiness"]', 'data-ask');
  const askedWord = (await page.textContent('.prompt')).match(/Which one is (\w+)\?/)[1];
  assert.equal(await page.getAttribute(`.ready-row[data-order="${ask}"]`, 'aria-label'), askedWord);
  // The child picks the WRONG order: a quiet check, no happy tone and no failure state.
  const other = ask === 'ab' ? 'ba' : 'ab';
  await page.evaluate(() => { globalThis.__fsLog.length = 0; });
  await page.tap(`.ready-row[data-order="${other}"]`);
  await page.waitForSelector('.ready-row.quiet [data-testid="quiet-check"]');
  assert.equal(await page.locator('.ready-row.happy').count(), 0);
  assert.ok(!(await log(page)).some((e) => e.type === 'tone'), 'no tone for a wrong pick');
  await page.waitForSelector('[data-screen="round"], [data-screen="done"]');
  let st = await storedState(page);
  assert.equal(st.readiness.length, 4);
  assert.deepEqual([st.readiness[3].d, st.readiness[3].correct, st.readiness[3].asked], [today, false, askedWord]);
  assert.equal(await barPct(page), 50, 'the bonus round does not use up a round of the block');
  assert.equal(typeof st.readiness[3].rt, 'number', 'the readiness answer time is recorded');

  // Same day again: no second readiness round.
  await open(page, url(env, { seed: 5, today, ...LESSON }));
  await page.tap('[data-testid="play"]');
  assert.equal(await playUntilReadiness(page), false, 'at most once per day');

  // Next day: pass it. That makes 3 separate passing days, so the parent sees the blending note.
  await open(page, url(env, { seed: 5, today: '2026-11-11', ...LESSON }));
  await page.tap('[data-testid="play"]');
  assert.ok(await playUntilReadiness(page));
  await page.tap('.prompt-link'); // the parent's small "next" link also advances
  await page.waitForSelector('[data-screen="readiness"][data-phase="2"]');
  const ask2 = await page.getAttribute('[data-screen="readiness"]', 'data-ask');
  await page.tap(`.ready-row[data-order="${ask2}"]`);
  await page.waitForSelector('[data-screen="round"], [data-screen="done"]');
  st = await storedState(page);
  assert.equal(st.readiness.at(-1).correct, true);

  await page.evaluate(() => globalThis.__fsApp.go('parentMenu'));
  assert.match(await page.textContent('.notice-good'), /3 different days.*Reading starts once a word is ready/);
  await page.tap('[data-testid="open-progress"]');
  const table = await page.textContent('[data-testid="readiness-table"]');
  for (const d of ['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11']) assert.ok(table.includes(d), d);
  assert.equal(await page.textContent('[data-testid="s1-m"]'), 'solid');
  assert.deepEqual(errors, []);
  await context.close();
});

test('readiness is not offered before group 1 is solid in stage 2', async () => {
  const { page, context } = await newPage(env);
  await open(page, url(env, { seed: 5, today: '2026-11-10', ...LESSON }));
  await seed(page, { recordings: GROUP1, settings: FIVE, progress: { s1: solidAll(GROUP1), s2: solidAll(['m', 's', 'a']) } });
  await open(page, url(env, { seed: 5, today: '2026-11-10', ...LESSON }));
  await page.tap('[data-testid="play"]');
  assert.equal(await playUntilReadiness(page), false);
  await context.close();
});
